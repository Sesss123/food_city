import { ConflictException, Injectable, UnauthorizedException } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "@retail/validation";
import { Database } from "../platform.js";
import { readEnvironment } from "../config.js";
import { canTransitionPayment } from "./payments.js";

const eventSchema = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(100),
  organizationId: z.uuid(),
  attemptId: z.uuid().optional(),
  providerReference: z.string().trim().max(200).optional(),
  status: z.enum(["pending", "settled", "failed", "timed_out"]),
  currency: z.literal("LKR").optional(),
  amount: z.string().regex(/^\d{1,12}(\.\d{1,4})?$/).optional(),
}).strict();

export function verifyWebhookSignature(secret: string, rawBody: string, signature: string, timestamp: string, now = Date.now(), maxAgeSeconds = 300) {
  if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > maxAgeSeconds * 1000) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const supplied = signature.replace(/^sha256=/, "");
  return /^[a-f0-9]{64}$/i.test(supplied) && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

@Injectable()
export class PaymentWebhookService {
  constructor(private readonly db: Database) {}
  async receive(provider: string, rawBody: string, signature: string | undefined, timestamp: string | undefined, body: unknown) {
    const env = readEnvironment();
    if (!env.PAYMENT_WEBHOOK_SECRET) throw new ConflictException("Payment webhook provider is not configured");
    if (!signature || !timestamp) throw new UnauthorizedException("Missing webhook signature");
    if (!verifyWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, rawBody, signature, timestamp, Date.now(), env.PAYMENT_WEBHOOK_MAX_AGE_SECONDS)) throw new UnauthorizedException("Invalid or expired webhook");
    const event = eventSchema.parse(body);
    if (event.attemptId) {
      const prior = await this.db.$queryRaw<{ status: string }[]>`
        SELECT payload->>'status' AS status FROM retail.payment_webhook_events
        WHERE provider=${provider} AND payload->>'attemptId'=${event.attemptId}
        ORDER BY received_at DESC LIMIT 1`;
      if (prior[0] && !canTransitionPayment(prior[0].status as never, event.status))
        throw new ConflictException("Webhook would regress payment state");
    }
    const inserted = await this.db.$queryRaw<{ id: string }[]>`
      INSERT INTO retail.payment_webhook_events(provider,event_id,organization_id,payload,signature,received_at)
      VALUES (${provider},${event.id},${event.organizationId},${JSON.stringify(event)}::jsonb,${signature},now())
      ON CONFLICT (provider,event_id) DO NOTHING RETURNING id`;
    return inserted.length ? { accepted: true, duplicate: false, eventId: event.id } : { accepted: true, duplicate: true, eventId: event.id };
  }
}
