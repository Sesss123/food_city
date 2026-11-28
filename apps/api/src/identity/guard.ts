import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Response } from "express";
import { AuthService } from "./auth.service.js";
import { csrf, Throttle } from "./http-security.js";
import { digest, equal } from "./crypto.js";
import { identityConfig } from "./config.js";
import { readEnvironment } from "../config.js";
import type { IdentityRequest } from "./types.js";
export const Public = () => SetMetadata("public", true);
export const Permissions = (...permissions: string[]) =>
  SetMetadata("permissions", permissions);
export const SessionAccess = () => SetMetadata("sessionAccess", true);
export const EnrollmentAccess = () => SetMetadata("enrollmentAccess", true);
export const StepUp = () => SetMetadata("stepUp", true);
export const ExternalWebhook = () => SetMetadata("externalWebhook", true);
@Injectable()
export class AuthorizationGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {}
  async canActivate(context: ExecutionContext) {
    if (context.getType() !== "http") return false;
    const req = context.switchToHttp().getRequest<IdentityRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    const targets = [context.getHandler(), context.getClass()];
    const read = <T>(key: string) =>
      this.reflector.getAllAndOverride<T>(key, targets);
    const unsafe = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    const externalWebhook = read<boolean>("externalWebhook");
    if (unsafe) {
      if (externalWebhook) return true;
      const origin = req.header("origin");
      if (
        !origin ||
        !readEnvironment().CORS_ORIGINS.includes(origin) ||
        req.header("sec-fetch-site") === "cross-site"
      )
        throw new ForbiddenException("Origin rejected");
      csrf(req);
    }
    const isAuth = req.path.startsWith("/api/v1/auth/");
    if (isAuth)
      await this.throttle.check("auth-ip", req.ip ?? "unknown", 120, 60, res);
    if (read<boolean>("public")) return true;
    const principal = await this.auth.resolve(req);
    req.principal = principal;
    if (unsafe) {
      const [session] = await this.auth.store.query<{ csrf_hash: string }>(
        "SELECT csrf_hash FROM identity.user_sessions WHERE id=$1",
        [principal.sessionId],
      );
      if (!session || !equal(session.csrf_hash, digest(csrf(req))))
        throw new ForbiddenException("CSRF binding failed");
    }
    if (
      identityConfig().MFA_ENABLED &&
      principal.mfaRequired &&
      !principal.mfaVerified &&
      !read<boolean>("enrollmentAccess")
    )
      throw new ForbiddenException("MFA enrollment required");
    const required = read<string[]>("permissions") ?? [];
    if (!required.length && !read<boolean>("sessionAccess"))
      throw new ForbiddenException("Authorization policy missing");
    if (
      required.some((permission) => !principal.permissions.includes(permission))
    )
      throw new ForbiddenException();
    if (read<boolean>("stepUp")) {
      const config = identityConfig();
      if (
        !principal.stepUpAt ||
        Date.now() - Date.parse(principal.stepUpAt) >
          config.STEP_UP_SECONDS * 1000 ||
        (config.MFA_ENABLED && !principal.mfaVerified)
      )
        throw new ForbiddenException("Recent step-up required");
    }
    return true;
  }
}
