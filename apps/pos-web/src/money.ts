// Convert a server-rounded 4-place monetary snapshot to a 2-place tender string without Number.
export function tenderInput(value: string) {
  if (!/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/.test(value))
    throw new Error("Invalid server monetary value");
  const [whole = "0", fraction = ""] = value.split(".");
  if (/[1-9]/.test(fraction.slice(2)))
    throw new Error("Server total is not rounded to currency minor units");
  return whole + "." + fraction.padEnd(2, "0").slice(0, 2);
}
