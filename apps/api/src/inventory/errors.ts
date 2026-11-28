import { HttpException } from "@nestjs/common";
import { inventoryErrorMessages } from "@retail/validation";
export class InventoryFault extends HttpException {
  constructor(readonly code: keyof typeof inventoryErrorMessages) {
    super(
      inventoryErrorMessages[code],
      code === "INVENTORY_GRN_REQUIRED" ? 410 : 409,
    );
  }
}
