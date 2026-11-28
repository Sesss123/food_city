import { describe, it, expect } from "vitest";
import {
  convertQuantity,
  signedQuantity,
  transferNext,
  pickOrder,
} from "./math.js";
describe("inventory quantities and workflow invariants", () => {
  it("converts explicitly configured case and gram units without floating point", () => {
    expect(convertQuantity("2", "12", "each")).toBe("24.000");
    expect(convertQuantity("125", "0.001", "kg")).toBe("0.125");
  });
  it("rejects fractional units, precision loss and zero receipts", () => {
    expect(() => convertQuantity("0.5", "1", "each")).toThrow();
    expect(() => convertQuantity("0.001", "0.001", "kg")).toThrow();
    expect(() => convertQuantity("0", "1", "kg")).toThrow();
  });
  it("keeps signed stock adjustments exact", () =>
    expect(signedQuantity("-0.125")).toBe(-125n));
  it("does not skip transfer approval, picking or transit", () => {
    expect(transferNext("requested", "approve")).toBe("approved");
    expect(transferNext("approved", "pick")).toBe("picked");
    expect(transferNext("picked", "dispatch")).toBe("in_transit");
    expect(() => transferNext("requested", "dispatch")).toThrow();
    expect(() => transferNext("completed", "receive")).toThrow();
  });
  it("keeps discrepancies open and makes loss resolution explicit", () => {
    expect(transferNext("in_transit", "receive", 1n)).toBe("discrepancy");
    expect(transferNext("discrepancy", "receive", 0n)).toBe("completed");
    expect(transferNext("discrepancy", "loss", 0n)).toBe("completed_with_loss");
    expect(() => transferNext("in_transit", "loss", 0n)).toThrow();
  });
  it("selects deterministic FIFO and FEFO ordering with unknown expiry last", () => {
    expect(pickOrder("FEFO")).toContain("expires_on ASC NULLS LAST");
    expect(pickOrder("FIFO")).toMatch(/^p.first_received_at/);
  });
});
