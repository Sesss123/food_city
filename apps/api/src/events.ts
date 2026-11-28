import { Injectable } from "@nestjs/common";
import type { Prisma } from "./generated/prisma/client.js";
import type { DomainEvent } from "@retail/shared-types";
@Injectable()
export class EventJournal {
  async append(tx: Prisma.TransactionClient, event: DomainEvent) {
    return tx.outboxEvent.create({
      data: {
        id: event.id,
        organizationId: event.organizationId,
        type: event.type,
        version: event.version,
        occurredAt: new Date(event.occurredAt),
        payload: event.payload as Prisma.InputJsonObject,
      },
    });
  }
  async consumeOnce(
    tx: Prisma.TransactionClient,
    organizationId: string,
    eventId: string,
    consumer: string,
    work: () => Promise<void>,
  ) {
    // Unique insertion and handler changes commit together; callers retry only P2002 duplicates.
    await tx.inboxEvent.create({ data: { organizationId, eventId, consumer } });
    await work();
  }
}
