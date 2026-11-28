import { fixed, decimal, rounded } from "../common/decimal.js";
export { fixed, decimal, rounded };
export function signedQuantity(value: string) {
  return value.startsWith("-") ? -fixed(value.slice(1), 3) : fixed(value, 3);
}
export function convertQuantity(
  quantity: string,
  factor: string,
  unit: "each" | "kg",
) {
  const numerator = fixed(quantity, 3) * fixed(factor, 6);
  if (numerator % 1000000n !== 0n)
    throw new Error("Conversion loses base-unit precision");
  const result = numerator / 1000000n;
  if (result <= 0n || (unit === "each" && result % 1000n !== 0n))
    throw new Error("Invalid base-unit quantity");
  return decimal(result, 3);
}
export function transferNext(
  state: string,
  action: "approve" | "pick" | "dispatch" | "receive" | "loss",
  remaining = 0n,
) {
  if (action === "approve" && state === "requested") return "approved";
  if (action === "pick" && state === "approved") return "picked";
  if (action === "dispatch" && state === "picked") return "in_transit";
  if (action === "receive" && ["in_transit", "discrepancy"].includes(state))
    return remaining === 0n ? "completed" : "discrepancy";
  if (action === "loss" && state === "discrepancy" && remaining === 0n)
    return "completed_with_loss";
  throw new Error("Invalid transfer state transition");
}
export function pickOrder(policy: "FIFO" | "FEFO") {
  return policy === "FEFO"
    ? "l.expires_on ASC NULLS LAST,p.first_received_at ASC,l.id ASC,p.bin_id ASC"
    : "p.first_received_at ASC,l.id ASC,p.bin_id ASC";
}
