import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { PosController } from "./controller.js";
describe("POS backend authorization policy", () => {
  it("declares server permissions on every exposed operation", () => {
    for (const name of Object.getOwnPropertyNames(PosController.prototype)) {
      if (name === "constructor") continue;
      const handler = Object.getOwnPropertyDescriptor(
        PosController.prototype,
        name,
      )?.value;
      if (typeof handler === "function") {
        expect(Reflect.getMetadata("public", handler), name).not.toBe(true);
        expect(
          Reflect.getMetadata("permissions", handler)?.length,
          name,
        ).toBeGreaterThan(0);
      }
    }
  });
  it("requires step-up for refunds, cash movements and business configuration", () => {
    for (const name of [
      "cash",
      "refundQuote",
      "refund",
      "branch",
      "product",
      "price",
      "stock",
      "customer",
      "coupon",
      "promotion",
      "loyaltyPolicy",
    ]) {
      const handler = Object.getOwnPropertyDescriptor(
        PosController.prototype,
        name,
      )?.value;
      expect(Reflect.getMetadata("stepUp", handler), name).toBe(true);
    }
  });
});
