import { describe, it, expect } from "vitest";
import { tenderInput } from "../../apps/pos-web/src/money.js";
describe("server quote to tender conversion", () => {
  it("retains exact cents for default cash and provider amounts", () => {
    expect(tenderInput("123.4500")).toBe("123.45");
    expect(tenderInput("0")).toBe("0.00");
    expect(tenderInput("90071992547409.9900")).toBe("90071992547409.99");
  });
  it("rejects fractional-cent and malformed totals", () => {
    expect(() => tenderInput("1.0010")).toThrow();
    expect(() => tenderInput("NaN")).toThrow();
  });
});
