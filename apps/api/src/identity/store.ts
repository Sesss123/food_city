import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { readEnvironment } from "../config.js";
import { logger } from "../logger.js";
export interface Sql {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}
export class Transaction implements Sql {
  constructor(private readonly client: PoolClient) {}
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ) {
    return (await this.client.query<T>(text, values)).rows;
  }
}
@Injectable()
export class IdentityStore implements Sql, OnModuleDestroy {
  constructor() {
    this.pool.on("error", () =>
      logger.error(
        { code: "IDENTITY_DATABASE_CONNECTION_ERROR" },
        "Identity database connection failed",
      ),
    );
  }
  private readonly pool = new Pool({
    connectionString: readEnvironment().DATABASE_URL,
    max: process.env.NODE_ENV === "test" ? 25 : 10,
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
  });
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ) {
    return (await this.pool.query<T>(text, values)).rows;
  }
  async transaction<T>(
    scope: string,
    work: (tx: Sql) => Promise<T>,
  ): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      // Aggregate pool counters contain no credentials or query data and make
      // bounded pool-acquisition failures diagnosable in production logs.
      const failure = error && typeof error === "object" ? error as { code?: unknown; name?: unknown } : undefined;
      logger.error({
        code: "IDENTITY_POOL_ACQUIRE_FAILED",
        failureCode: typeof failure?.code === "string" ? failure.code : "UNKNOWN",
        failureName: typeof failure?.name === "string" ? failure.name : "Error",
        total: this.pool.totalCount,
        idle: this.pool.idleCount,
        waiting: this.pool.waitingCount,
      }, "Identity database pool could not provide a connection");
      throw error;
    }
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [scope],
      );
      const result = await work(new Transaction(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async onModuleDestroy() {
    await this.pool.end();
  }
}
