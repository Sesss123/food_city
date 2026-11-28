import { Injectable } from "@nestjs/common";
export type PaymentState =
  "unavailable" | "pending" | "settled" | "failed" | "timed_out";
const paymentTransitions: Record<PaymentState, readonly PaymentState[]> = {
  unavailable: ["unavailable"], pending: ["pending", "settled", "failed", "timed_out"],
  settled: ["settled"], failed: ["failed", "pending"], timed_out: ["timed_out", "pending"],
};
export function canTransitionPayment(from: PaymentState, to: PaymentState) {
  return paymentTransitions[from].includes(to);
}
export function transitionPayment(from: PaymentState, to: PaymentState): PaymentState {
  if (!canTransitionPayment(from, to)) throw new Error(`Invalid payment transition ${from} -> ${to}`);
  return to;
}
export type RefundState = "pending" | "succeeded" | "failed";
const refundTransitions: Record<RefundState, readonly RefundState[]> = {
  pending: ["pending", "succeeded", "failed"], succeeded: ["succeeded"], failed: ["failed", "pending"],
};
export function canTransitionRefund(from: RefundState, to: RefundState) {
  return refundTransitions[from].includes(to);
}
export function transitionRefund(from: RefundState, to: RefundState): RefundState {
  if (!canTransitionRefund(from, to)) throw new Error(`Invalid refund transition ${from} -> ${to}`);
  return to;
}
export function validateExternalPayment(amount: string, currency: string, expectedAmount: string) {
  if (currency !== "LKR") throw new Error("Only LKR settlement is configured");
  if (!/^\d{1,12}(\.\d{1,4})?$/.test(amount) || amount !== expectedAmount)
    throw new Error("Provider amount does not match the payment attempt");
}
export interface PaymentRequest {
  attemptId: string;
  amount: string;
  currency: "LKR";
  terminalId: string;
  idempotencyKey: string;
}
export interface PaymentResult {
  status: PaymentState;
  providerReference?: string;
  message: string;
}
export interface PaymentGateway {
  readonly method: "card" | "qr";
  available(): boolean;
  start(request: PaymentRequest): Promise<PaymentResult>;
  status(attemptId: string): Promise<PaymentResult>;
  refund(
    reference: string,
    amount: string,
    idempotencyKey: string,
  ): Promise<PaymentResult>;
}
// No configured provider: never authorize, capture or imply settlement.
@Injectable()
export class PaymentRegistry {
  capabilities() {
    return {
      cash: { available: true },
      card: {
        available: false,
        reason: "No certified payment-terminal/provider adapter is configured",
      },
      qr: {
        available: false,
        reason: "No QR acquiring provider is configured",
      },
    };
  }
  unavailable(method: "card" | "qr"): PaymentResult {
    return {
      status: "unavailable",
      message: this.capabilities()[method].reason,
    };
  }
}
export function paymentStatus(
  status: PaymentState,
  expiresAt: Date,
  now = Date.now(),
): PaymentState {
  return status === "pending" && expiresAt.getTime() <= now
    ? "timed_out"
    : status;
}
