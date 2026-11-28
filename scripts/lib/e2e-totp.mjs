import { createHmac } from "node:crypto";
import { Buffer } from "node:buffer";

/** RFC 6238 code for disposable identities; never log the input or output. */
export function totp(secret, counter = Math.floor(Date.now() / 30000)) {
  let bits = 0, value = 0;
  const output = [];
  for (const char of secret) {
    if (char === "=") continue;
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += 5;
    if (bits >= 8) { output.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", Buffer.from(output)).update(message).digest();
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}
