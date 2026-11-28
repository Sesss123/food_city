import { Inject } from "@nestjs/common";
import {
  ConnectedSocket,
  SubscribeMessage,
  WebSocketGateway,
} from "@nestjs/websockets";
import type { Socket } from "socket.io";
import type { IncomingMessage } from "node:http";
import { Database, Jobs } from "./platform.js";
import { readEnvironment } from "./config.js";
// Deliberately shares only the public REST readiness contract, never business events.
@WebSocketGateway({
  namespace: "/health",
  transports: ["websocket"],
  maxHttpBufferSize: 1024,
  allowRequest: (
    request: IncomingMessage,
    allow: (reason: string | null, accepted: boolean) => void,
  ) => {
    const origin = request.headers.origin;
    allow(
      null,
      typeof origin === "string" &&
        readEnvironment().CORS_ORIGINS.includes(origin),
    );
  },
})
export class HealthGateway {
  private readonly lastRequest = new WeakMap<Socket, number>();
  constructor(
    @Inject(Database)
    private readonly db: Database,
    @Inject(Jobs)
    private readonly jobs: Jobs,
  ) {}
  @SubscribeMessage("readiness")
  async readiness(
    @ConnectedSocket()
    client: Socket,
  ) {
    const now = Date.now();
    if (now - (this.lastRequest.get(client) ?? 0) < 1000)
      return { event: "error", data: { code: "RATE_LIMITED" } };
    this.lastRequest.set(client, now);
    const result = await Promise.allSettled([
      this.db.$queryRaw`SELECT 1`,
      this.jobs.redis.ping(),
    ]);
    const dependencies = {
      postgres: result[0]?.status === "fulfilled",
      redis: result[1]?.status === "fulfilled",
    };
    return {
      event: "readiness",
      data: {
        status:
          dependencies.postgres && dependencies.redis ? "ok" : "unavailable",
        dependencies,
      },
    };
  }
}
