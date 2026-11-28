import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import { createHmac, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import { z } from "@retail/validation";
import { readEnvironment } from "../config.js";
import { logger } from "../logger.js";
import { identityConfig } from "./config.js";
import { mfaKeyring } from "./keyrings.js";
import { digest, sealWithKeyring, unsealWithKeyring } from "./crypto.js";
import { IdentityStore } from "./store.js";
import { Audit } from "./audit.js";
const requestSchema = z.object({
  organization: z.string().max(32),
  email: z.email(),
  requestId: z.string().max(64),
  requestedAt: z.number(),
});
@Injectable()
export class ResetMail implements OnModuleInit, OnModuleDestroy {
  private queue: Queue | undefined;
  private worker: Worker | undefined;
  constructor(
    @Inject(IdentityStore) private readonly store: IdentityStore,
    @Inject(Audit) private readonly audit: Audit,
  ) {}
  configured() {
    const config = identityConfig();
    return (
      config.ENABLE_PASSWORD_RESET_EMAIL === "true" &&
      !!config.SMTP_HOST &&
      !!config.MAIL_FROM
    );
  }
  async onModuleInit() {
    if (!this.configured()) return;
    const url = new URL(readEnvironment().REDIS_URL);
    const connection = {
      host: url.hostname,
      port: Number(url.port || 6379),
      username: decodeURIComponent(url.username || "default"),
      password: decodeURIComponent(url.password),
      db: Number(url.pathname.slice(1) || 0),
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      ...(url.protocol === "rediss:" ? { tls: {} } : {}),
    };
    const prefix = identityConfig().IDENTITY_QUEUE_PREFIX;
    this.queue = new Queue("identity-email", {
      connection,
      prefix,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    });
    this.queue.on("error", () =>
      logger.warn(
        { code: "RESET_QUEUE_UNAVAILABLE" },
        "Reset queue unavailable",
      ),
    );
    this.worker = new Worker(
      "identity-email",
      async (job) => {
        try {
          if (job.name !== "password-reset" || !job.id)
            throw new Error("Unsupported mail job");
          const envelope = z.object({ ciphertext: z.string() }).parse(job.data);
          const request = requestSchema.parse(
            JSON.parse(
              unsealWithKeyring(
                mfaKeyring(identityConfig()),
                "reset-mail:" + job.id,
                envelope.ciphertext,
              ),
            ),
          );
          const expiresAt = request.requestedAt + 900000;
          if (expiresAt < Date.now()) return;
          const [user] = await this.store.query<{
            id: string;
            organization_id: string;
            email: string;
          }>(
            'SELECT u.id,u."organizationId" AS organization_id,u.email FROM public."User" u JOIN identity.user_credentials c ON c.user_id=u.id JOIN public."Organization" o ON o.id=u."organizationId" WHERE o.code=$1 AND lower(u.email)=$2 AND u.active=true',
            [request.organization, request.email],
          );
          if (!user) return;
          const token = createHmac(
            "sha256",
            Buffer.from(identityConfig().IDENTITY_MFA_KEY, "hex"),
          )
            .update("reset-token:" + job.id)
            .digest("base64url");
          const usable = await this.store.transaction(
            "org:" + user.organization_id,
            async (tx) => {
              const [newer] = await tx.query(
                "SELECT id FROM identity.password_resets WHERE user_id=$1 AND created_at>$2 AND consumed_at IS NULL",
                [user.id, new Date(request.requestedAt)],
              );
              if (newer) return false;
              const inserted = await tx.query(
                "INSERT INTO identity.password_resets(id,organization_id,user_id,token_hash,expires_at,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING id",
                [
                  job.id,
                  user.organization_id,
                  user.id,
                  digest(token),
                  new Date(expiresAt),
                  new Date(request.requestedAt),
                ],
              );
              const [current] = await tx.query<{ consumed_at: Date | null }>(
                "SELECT consumed_at FROM identity.password_resets WHERE id=$1",
                [job.id],
              );
              if (!current || current.consumed_at) return false;
              if (inserted.length) {
                await tx.query(
                  "UPDATE identity.password_resets SET consumed_at=now() WHERE user_id=$1 AND id<>$2 AND consumed_at IS NULL AND created_at<=$3",
                  [user.id, job.id, new Date(request.requestedAt)],
                );
                await this.audit.append(
                  tx,
                  {
                    organizationId: user.organization_id,
                    actorId: null,
                    branchId: null,
                    terminalId: null,
                    requestId: request.requestId,
                  },
                  "auth.password_reset.requested",
                  "user",
                  user.id,
                );
              }
              return true;
            },
          );
          if (!usable) return;
          const config = identityConfig();
          const transport = nodemailer.createTransport({
            host: config.SMTP_HOST,
            port: config.SMTP_PORT,
            secure: config.SMTP_SECURE === "true",
            requireTLS: config.NODE_ENV === "production",
            ...(config.SMTP_USER
              ? {
                  auth: {
                    user: config.SMTP_USER,
                    pass: config.SMTP_PASSWORD ?? "",
                  },
                }
              : {}),
            tls: { minVersion: "TLSv1.2" },
            connectionTimeout: 5000,
            greetingTimeout: 5000,
            socketTimeout: 10000,
            logger: false,
            debug: false,
            disableFileAccess: true,
            disableUrlAccess: true,
          });
          try {
            await transport.sendMail({
              from: config.MAIL_FROM,
              to: user.email,
              subject: "Food City password recovery",
              text:
                "Open this link within 15 minutes. Your MFA factor is still required if enrolled.\n" +
                config.PUBLIC_APP_URL.replace(/\/$/, "") +
                "/reset-password#token=" +
                token,
            });
          } finally {
            transport.close();
          }
        } catch {
          throw new Error("RESET_DELIVERY_FAILED");
        }
      },
      {
        connection: { ...connection, maxRetriesPerRequest: null },
        prefix,
        concurrency: 2,
      },
    );
    this.worker.on("failed", () =>
      logger.warn(
        { code: "RESET_DELIVERY_FAILED" },
        "Reset email delivery failed; inspect queue status",
      ),
    );
    this.worker.on("error", () =>
      logger.warn(
        { code: "RESET_WORKER_UNAVAILABLE" },
        "Reset mail worker unavailable",
      ),
    );
  }
  async enqueueRequest(organization: string, email: string, requestId: string) {
    if (!this.queue)
      throw new ServiceUnavailableException("Reset delivery unavailable");
    const id = randomUUID();
    await this.queue.add(
      "password-reset",
      {
        ciphertext: sealWithKeyring(
          mfaKeyring(identityConfig()),
          "reset-mail:" + id,
          JSON.stringify({
            organization,
            email,
            requestId,
            requestedAt: Date.now(),
          }),
        ),
      },
      { jobId: id },
    );
  }
  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }
}
