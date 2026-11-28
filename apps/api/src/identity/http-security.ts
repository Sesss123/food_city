import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  HttpException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type { ZodType } from "@retail/validation";
import { Jobs } from "../platform.js";
import { identityConfig } from "./config.js";
import { equal, mac, signedCsrfWithKeyring, validCsrfWithKeyring } from "./crypto.js";
import { csrfKeyring } from "./keyrings.js";
export class SchemaPipe<T> {
  constructor(private readonly schema: ZodType<T>) {}
  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) throw new BadRequestException("Invalid request");
    return result.data;
  }
}
export const cookieName = (name: string) =>
  (identityConfig().NODE_ENV === "production" ? "__Host-" : "") +
  "retail_" +
  name;
export function cookie(req: Request, name: string): string | undefined {
  const pairs = (req.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim());
  const matches = pairs.filter((part) =>
    part.startsWith(cookieName(name) + "="),
  );
  if (matches.length > 1) throw new ForbiddenException();
  const value = matches[0]?.slice(cookieName(name).length + 1);
  return value && value.length < 512 ? value : undefined;
}
export function setCookie(
  res: Response,
  name: string,
  value: string,
  seconds: number,
) {
  res.cookie(cookieName(name), value, {
    httpOnly: true,
    secure: identityConfig().NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: Math.max(0, seconds) * 1000,
  });
}
export function clearCookies(res: Response) {
  for (const name of ["session", "refresh", "csrf", "challenge"])
    res.clearCookie(cookieName(name), {
      httpOnly: true,
      secure: identityConfig().NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
    });
}
export function csrf(req: Request) {
  const value = cookie(req, "csrf");
  const header = req.header("x-csrf-token");
  if (
    !value ||
    !header ||
    !equal(value, header) ||
    !validCsrfWithKeyring(csrfKeyring(identityConfig()), value)
  )
    throw new ForbiddenException("CSRF validation failed");
  return value;
}
export function issueCsrf(req: Request, res: Response) {
  const current = cookie(req, "csrf");
  const keyring = csrfKeyring(identityConfig());
  if (current && validCsrfWithKeyring(keyring, current)) return { csrfToken: current };
  const next = signedCsrfWithKeyring(keyring, identityConfig().SESSION_SECONDS);
  setCookie(res, "csrf", next, identityConfig().SESSION_SECONDS);
  return { csrfToken: next };
}
const script =
  "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]); end; return {n,redis.call('PTTL',KEYS[1])}";
@Injectable()
export class Throttle {
  constructor(@Inject(Jobs) private readonly jobs: Jobs) {}
  async check(
    label: string,
    subject: string,
    limit: number,
    seconds: number,
    res?: Response,
  ) {
    let result: unknown;
    try {
      result = await this.jobs.redis.eval(
        script,
        1,
        "identity:limit:" +
          label +
          ":" +
          mac(csrfKeyring(identityConfig()).legacyKey, subject),
        seconds * 1000,
      );
    } catch {
      throw new ServiceUnavailableException();
    }
    if (!Array.isArray(result) || result.length !== 2)
      throw new ServiceUnavailableException();
    if (Number(result[0]) > limit) {
      res?.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil(Number(result[1]) / 1000))),
      );
      throw new HttpException("Rate limit exceeded", 429);
    }
  }
}
