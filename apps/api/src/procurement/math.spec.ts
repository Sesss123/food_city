import { describe, it, expect } from "vitest";
import { lineAmount, withinTolerance } from "./math.js";
import { purchaseOrderPdf } from "./storage.js";
describe("procurement exact calculations and documents", () => {
  it("calculates tax and weighted acquisition amounts without binary money", () => {
    expect(lineAmount("1.125", "100.0000", 1800)).toBe("132.7500");
    expect(lineAmount("3", "0.3333", 0)).toBe("0.9999");
  });
  it("enforces exact approved quantity tolerance boundary", () => {
    expect(withinTolerance("10.500", "10", 500)).toBe(true);
    expect(withinTolerance("10.501", "10", 500)).toBe(false);
  });
  it("creates bounded paginated PDFs with valid xref offsets and escapes literals", () => {
    const pdf = purchaseOrderPdf(
      Array.from({ length: 100 }, (_, i) => "Line (" + i + ") \\ item"),
    );
    const s = pdf.toString();
    expect(s.startsWith("%PDF-1.4")).toBe(true);
    expect(s).toContain("/Count 3");
    const start = Number(s.match(/startxref\n(\d+)/)?.[1]);
    expect(s.slice(start, start + 4)).toBe("xref");
    expect(s).toContain("Line \\(0\\) \\\\ item");
  });
});
