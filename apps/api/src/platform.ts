import {
  Injectable,
  Global,
  Module,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { PrismaClient, Prisma } from "./generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { logger } from "./logger.js";
export { logger } from "./logger.js";
import { readEnvironment } from "./config.js";
@Injectable()
export class Database
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({
      adapter: new PrismaPg({
        connectionString: readEnvironment().DATABASE_URL,
        // Browser workflows issue bursts of authenticated requests across the
        // POS/Admin/Warehouse apps. Allow a bounded wait for the local pool
        // rather than turning brief pool pressure into a 500 response.
        connectionTimeoutMillis: 10000,
        // Keep the production query budget strict. Disposable authenticated
        // acceptance runs deliberately load multiple real UI modules and can
        // execute more slowly on Windows CI hosts, so give their API queries
        // a bounded 10s budget instead of returning partial screen data.
        statement_timeout: process.env.NODE_ENV === "test" ? 10000 : 3000,
        query_timeout: process.env.NODE_ENV === "test" ? 10000 : 3000,
        // Authenticated browser acceptance drives POS, Admin, and Warehouse
        // pages together. Give that isolated test API enough connections for
        // their overlapping reads; keep production's default conservative.
        max: process.env.NODE_ENV === "test" ? 25 : 10,
      }),
    });
  }
  async onModuleInit() {
    await this.$connect();
    await this.$queryRaw`SELECT 1`;
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
  async atomic<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.$transaction(work, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 5000,
      timeout: 10000,
    });
  }
}
@Injectable()
export class Jobs implements OnModuleInit, OnModuleDestroy {
  readonly redis = new Redis(readEnvironment().REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    lazyConnect: true,
    enableOfflineQueue: false,
  });
  private queueInstance: Queue | undefined;
  get queue(): Queue {
    if (!this.queueInstance) throw new Error("Job queue not initialized");
    return this.queueInstance;
  }
  constructor() {
    this.redis.on("error", () =>
      logger.warn(
        { code: "REDIS_CONNECTION_ERROR" },
        "Redis connection unavailable",
      ),
    );
  }
  async onModuleInit() {
    await this.redis.connect();
    await this.redis.ping();
    this.queueInstance = new Queue("retail-events", {
      connection: redisConnection(readEnvironment().REDIS_URL),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    });
    this.queue.on("error", () =>
      logger.warn(
        { code: "QUEUE_CONNECTION_ERROR" },
        "Queue connection unavailable",
      ),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.queue.waitUntilReady(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Queue startup timeout")),
            5000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async onModuleDestroy() {
    await this.queueInstance?.close();
    this.redis.disconnect();
  }
}
@Global()
@Module({ providers: [Database, Jobs], exports: [Database, Jobs] })
export class PlatformModule {}

function redisConnection(value: string) {
  const url = new URL(value);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: decodeURIComponent(url.username || "default"),
    password: decodeURIComponent(url.password),
    db: Number(url.pathname.slice(1) || 0),
    maxRetriesPerRequest: 1,
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
  };
}
