import { describe, it, expect } from "vitest";
import { campaignDiscounts, type Campaign } from "./campaigns.js";
import { calculate, type ResolvedLine } from "../pos/engine.js";
const line = (
  productId: string,
  quantity = "1",
  price = "100",
): ResolvedLine => ({
  productId,
  quantity,
  price,
  sku: productId,
  name: productId,
  unit: "each",
  taxBps: 0,
  taxInclusive: true,
  discountBps: 0,
  promotionBps: 0,
});
const campaign = (
  id: string,
  definition: Campaign["definition"],
  priority = 1,
  stackable = false,
): Campaign => ({ id, priority, stack_group: "offers", stackable, definition });
describe("deterministic campaign and tax rounding", () => {
  it("applies percentage and fixed offers with exact minor-unit allocations", () => {
    const result = calculate(
      campaignDiscounts(
        [
          line("00000000-0000-4000-8000-000000000001"),
          line("00000000-0000-4000-8000-000000000002"),
        ],
        [
          campaign("one", {
            kind: "fixed",
            products: [
              "00000000-0000-4000-8000-000000000001",
              "00000000-0000-4000-8000-000000000002",
            ],
            amount: "25.01",
          }),
        ],
      ),
    );
    expect(result.total).toBe("174.9900");
    expect(result.discount).toBe("25.0100");
  });
  it("uses distinct buy/free groups and whole quantities", () => {
    const result = calculate(
      campaignDiscounts(
        [line("00000000-0000-4000-8000-000000000001", "5")],
        [
          campaign("one", {
            kind: "bogo",
            products: ["00000000-0000-4000-8000-000000000001"],
            buy: 1,
            free: 1,
          }),
        ],
      ),
    );
    expect(result.total).toBe("300.0000");
  });
  it("supports mix-and-match and fixed bundle totals", () => {
    expect(
      calculate(
        campaignDiscounts(
          [
            line("00000000-0000-4000-8000-000000000001"),
            line("00000000-0000-4000-8000-000000000002"),
          ],
          [
            campaign("one", {
              kind: "mix",
              products: [
                "00000000-0000-4000-8000-000000000001",
                "00000000-0000-4000-8000-000000000002",
              ],
              quantity: 2,
              bundlePrice: "150",
            }),
          ],
        ),
      ).total,
    ).toBe("150.0000");
    expect(
      calculate(
        campaignDiscounts(
          [
            line("00000000-0000-4000-8000-000000000001", "2"),
            line("00000000-0000-4000-8000-000000000002"),
          ],
          [
            campaign("one", {
              kind: "bundle",
              items: [
                {
                  productId: "00000000-0000-4000-8000-000000000001",
                  quantity: 2,
                },
                {
                  productId: "00000000-0000-4000-8000-000000000002",
                  quantity: 1,
                },
              ],
              bundlePrice: "250",
            }),
          ],
        ),
      ).total,
    ).toBe("250.0000");
  });
  it("resolves priority and forbids later exclusive offers in a previously used group", () => {
    const c = [
      campaign(
        "z",
        {
          kind: "percent",
          products: ["00000000-0000-4000-8000-000000000001"],
          bps: 5000,
        },
        1,
      ),
      campaign(
        "00000000-0000-4000-8000-000000000001",
        {
          kind: "percent",
          products: ["00000000-0000-4000-8000-000000000001"],
          bps: 1000,
        },
        2,
      ),
    ];
    expect(
      calculate(
        campaignDiscounts([line("00000000-0000-4000-8000-000000000001")], c),
      ).total,
    ).toBe("90.0000");
    c[1]!.stackable = true;
    expect(
      calculate(
        campaignDiscounts([line("00000000-0000-4000-8000-000000000001")], c),
      ).total,
    ).toBe("90.0000");
  });
  it("stacks eligible quantity offers only under explicit stacking flags", () => {
    expect(
      calculate(
        campaignDiscounts(
          [line("00000000-0000-4000-8000-000000000001", "3")],
          [
            campaign(
              "one",
              {
                kind: "quantity",
                products: ["00000000-0000-4000-8000-000000000001"],
                minimum: "3",
                bps: 1000,
              },
              2,
              true,
            ),
            campaign(
              "two",
              {
                kind: "fixed",
                products: ["00000000-0000-4000-8000-000000000001"],
                amount: "20",
              },
              1,
              true,
            ),
          ],
        ),
      ).total,
    ).toBe("250.0000");
  });
});
