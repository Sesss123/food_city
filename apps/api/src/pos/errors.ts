import { HttpException } from "@nestjs/common";
import { posErrorMessages } from "@retail/validation";
export class PosFault extends HttpException {
  constructor(readonly code: keyof typeof posErrorMessages) {
    super(posErrorMessages[code], 409);
  }
}
