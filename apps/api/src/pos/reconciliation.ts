import { fixed } from "./engine.js";

export type ReconciliationStatus = "matched" | "amount_mismatch" | "missing_local" | "missing_provider";
export function reconcileProviderSettlement(input: {
  providerGross: string; providerFee: string; localGross?: string; localRefunds?: string;
}): { net: string; status: ReconciliationStatus } {
  const gross = fixed(input.providerGross), fee = fixed(input.providerFee);
  const net = gross - fee;
  if (net < 0n) throw new Error("Provider fee cannot exceed gross settlement");
  if (input.localGross === undefined) return { net: (net / 10000n).toString() + "." + (net % 10000n).toString().padStart(4, "0"), status: "missing_local" };
  const local = fixed(input.localGross) - fixed(input.localRefunds ?? "0");
  return { net: (net / 10000n).toString() + "." + (net % 10000n).toString().padStart(4, "0"), status: local === gross ? "matched" : "amount_mismatch" };
}
