import "reflect-metadata";
import { describe, it, expect } from "vitest";
import { InventoryController } from "./controller.js";
describe("inventory authorization surface", () => {
  it("protects every route with authenticated or permission metadata", () => {
    for (const name of Object.getOwnPropertyNames(
      InventoryController.prototype,
    )) {
      if (name === "constructor") continue;
      const handler = Object.getOwnPropertyDescriptor(
        InventoryController.prototype,
        name,
      )?.value;
      if (typeof handler !== "function") continue;
      expect(Reflect.getMetadata("public", handler), name).not.toBe(true);
      expect(
        Reflect.getMetadata("sessionAccess", handler) ||
          Reflect.getMetadata("permissions", handler)?.length,
        name,
      ).toBeTruthy();
    }
  });
  it("requires a fresh step-up for approvals and inventory policy mutations", () => {
    for (const name of [
      "grnCreate",
      "grnApprove",
      "transferApprove",
      "adjustmentCreate",
      "found",
      "site",
      "binCreate",
      "unit",
      "reorder",
    ]) {
      const handler = Object.getOwnPropertyDescriptor(
        InventoryController.prototype,
        name,
      )?.value;
      expect(handler, name).toBeTypeOf("function");
      expect(Reflect.getMetadata("stepUp", handler), name).toBe(true);
    }
  });
});
