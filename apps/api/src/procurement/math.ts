import { fixed, decimal, rounded } from "../common/decimal.js";
export { fixed, decimal };
export function lineAmount(quantity: string, cost: string, taxBps: number) {
  const net = rounded(fixed(quantity, 3) * fixed(cost), 1000n);
  return decimal(net + rounded(net * BigInt(taxBps), 10000n));
}
export function withinTolerance(
  allocated: string,
  ordered: string,
  bps: number,
) {
  return (
    fixed(allocated, 3) * 10000n <= fixed(ordered, 3) * BigInt(10000 + bps)
  );
}
