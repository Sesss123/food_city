import { Injectable } from "@nestjs/common";
import * as argon2 from "argon2";
import { identityConfig } from "./config.js";
import { opaque } from "./crypto.js";
@Injectable()
export class Passwords {
  private dummy: Promise<string> | undefined;
  options(): argon2.HashOptions {
    const config = identityConfig();
    return {
      type: argon2.argon2id,
      memoryCost: config.ARGON_MEMORY_KIB,
      timeCost: config.ARGON_ITERATIONS,
      parallelism: config.ARGON_PARALLELISM,
    };
  }
  hash(value: string) {
    return argon2.hash(value, this.options());
  }
  async verify(hash: string | undefined, value: string) {
    this.dummy ??= this.hash(opaque());
    return argon2.verify(hash ?? (await this.dummy), value).catch(() => false);
  }
}
