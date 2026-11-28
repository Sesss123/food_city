// Money is 1/10,000 LKR; quantity is 1/1,000 unit. No binary floating-point arithmetic.
export function fixed(value: string, scale = 4): bigint {
  if (!new RegExp(`^(0|[1-9]\\d{0,14})(\\.\\d{1,${scale}})?$`).test(value))
    throw new Error("Invalid nonnegative decimal");
  const [whole = "0", fraction = ""] = value.split(".");
  return (
    BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, "0"))
  );
}
export function decimal(value: bigint, scale = 4): string {
  const negative = value < 0n;
  const n = negative ? -value : value,
    factor = 10n ** BigInt(scale);
  return (
    (negative ? "-" : "") +
    (n / factor).toString() +
    "." +
    (n % factor).toString().padStart(scale, "0")
  );
}
export function rounded(n: bigint, denominator: bigint) {
  if (n < 0n || denominator <= 0n) throw new Error("Invalid rounding input");
  return (n + denominator / 2n) / denominator;
}
export const cents = (value: bigint) => rounded(value, 100n) * 100n;
export function settlement(value: string) {
  const n = fixed(value);
  if (n % 100n !== 0n) throw new Error("Tender must use currency minor units");
  return n;
}
