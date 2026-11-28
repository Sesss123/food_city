import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
export const opaque = () => randomBytes(32).toString("base64url");
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object")
    return (
      "{" +
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) +
            ":" +
            canonical((value as Record<string, unknown>)[key]),
        )
        .join(",") +
      "}"
    );
  throw new Error("Unsupported canonical value");
}
export const mac = (key: string, value: string) =>
  createHmac("sha256", Buffer.from(key, "hex")).update(value).digest("hex");
export function seal(key: string, accountId: string, plaintext: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
  cipher.setAAD(Buffer.from("totp:v1:" + accountId));
  const data = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    data.toString("base64url"),
  ].join(".");
}
export function unseal(key: string, accountId: string, value: string) {
  const [version, iv, tag, data] = value.split(".");
  if (version !== "v1" || !iv || !tag || !data)
    throw new Error("Invalid encrypted credential");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(key, "hex"),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAAD(Buffer.from("totp:v1:" + accountId));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export type VersionedKeyring = {
  activeKeyId: string;
  keys: Readonly<Record<string, string>>;
  legacyKey: string;
};

const validKeyId = (id: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(id);

/** New MFA ciphertext binds both the key identifier and account to AES-GCM AAD. */
export function sealWithKeyring(keyring: VersionedKeyring, accountId: string, plaintext: string) {
  const { activeKeyId } = keyring;
  if (!validKeyId(activeKeyId)) throw new Error("Invalid active encryption key ID");
  const key = keyring.keys[activeKeyId];
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new Error("Active encryption key unavailable");
  // Preserve byte-format compatibility until an explicit versioned rotation is activated.
  if (activeKeyId === "legacy" && key === keyring.legacyKey) return seal(key, accountId, plaintext);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
  cipher.setAAD(Buffer.from(`mfa:v2:${activeKeyId}:${accountId}`));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v2", activeKeyId, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

/** Reads legacy v1 values with the retained legacy key and v2 values by immutable key ID. */
export function unsealWithKeyring(keyring: VersionedKeyring, accountId: string, value: string) {
  const parts = value.split(".");
  if (parts[0] === "v1") return unseal(keyring.legacyKey, accountId, value);
  const [version, keyId, iv, tag, data] = parts;
  if (version !== "v2" || !keyId || !validKeyId(keyId) || !iv || !tag || data === undefined)
    throw new Error("Invalid encrypted credential");
  const key = keyring.keys[keyId];
  if (!key) throw new Error("Encrypted credential references an unknown key ID");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(`mfa:v2:${keyId}:${accountId}`));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

export function reencryptWithKeyring(keyring: VersionedKeyring, accountId: string, value: string) {
  if (value.startsWith(`v2.${keyring.activeKeyId}.`)) {
    // Authenticate before treating an already-active value as migrated.
    unsealWithKeyring(keyring, accountId, value);
    return value;
  }
  return sealWithKeyring(keyring, accountId, unsealWithKeyring(keyring, accountId, value));
}
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(bytes: Buffer) {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
export function decode32(text: string) {
  let bits = 0,
    value = 0;
  const output: number[] = [];
  for (const char of text.toUpperCase().replace(/=+$/, "")) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("Invalid base32");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}
export function totp(secret: string, counter: number, digits = 6) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", decode32(secret)).update(message).digest();
  const offset = (hmac.at(-1) ?? 0) & 15;
  return String(
    (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits,
  ).padStart(digits, "0");
}
export function acceptedCounter(
  secret: string,
  code: string,
  lastCounter: number,
  now = Date.now(),
) {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 30000);
  for (const counter of [current, current - 1, current + 1])
    if (counter > lastCounter && equal(totp(secret, counter), code))
      return counter;
  return null;
}
export const totpSecret = () => base32(randomBytes(20));
export function money(value: string): bigint {
  if (!/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/.test(value))
    throw new Error("Invalid decimal amount");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole ?? "0") * 10000n + BigInt(fraction.padEnd(4, "0"));
}
export function signedCsrf(key: string, seconds: number, now = Date.now()) {
  const body = opaque() + "." + String(Math.floor(now / 1000) + seconds);
  return body + "." + mac(key, "csrf:" + body);
}
export function validCsrf(key: string, value: string, now = Date.now()) {
  const parts = value.split(".");
  if (parts.length !== 3 || !/^\d{10,11}$/.test(parts[1] ?? "")) return false;
  return (
    Number(parts[1]) > Math.floor(now / 1000) &&
    equal(parts[2] ?? "", mac(key, "csrf:" + parts[0] + "." + parts[1]))
  );
}
export function signedCsrfWithKeyring(keyring: VersionedKeyring, seconds: number, now = Date.now()) {
  const active = keyring.keys[keyring.activeKeyId];
  if (!active) throw new Error("Active CSRF key unavailable");
  return signedCsrf(active, seconds, now);
}
export function activeKey(keyring: VersionedKeyring) {
  const key = keyring.keys[keyring.activeKeyId];
  if (!key) throw new Error("Active key unavailable");
  return key;
}
export function validCsrfWithKeyring(keyring: VersionedKeyring, value: string, now = Date.now()) {
  return Object.values(keyring.keys).some((key) => validCsrf(key, value, now));
}
