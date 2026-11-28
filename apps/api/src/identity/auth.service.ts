import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  ConflictException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { ResetMail } from "./mail.js";
import type { LoginInput, ResetInput, StepUpInput } from "@retail/validation";
import { Audit } from "./audit.js";
import { IdentityStore, type Sql } from "./store.js";
import { Passwords } from "./passwords.js";
import { identityConfig } from "./config.js";
import { csrfKeyring, mfaKeyring } from "./keyrings.js";
import {
  acceptedCounter,
  digest,
  mac,
  opaque,
  sealWithKeyring,
  signedCsrfWithKeyring,
  totpSecret,
  unsealWithKeyring,
  equal,
} from "./crypto.js";
import {
  clearCookies,
  cookie,
  csrf,
  setCookie,
  Throttle,
} from "./http-security.js";
import {
  contextOf,
  effectiveGrants,
  type AuditContext,
  type Grant,
  type IdentityContext,
} from "./types.js";
import { privileged } from "./catalog.js";
interface User extends Record<string, unknown> {
  id: string;
  organization_id: string;
  email: string;
  display_name: string;
  active: boolean;
  password_hash: string;
  password_changed_at: Date;
  failed_attempts: number;
  locked_until: Date | null;
}
interface Device extends Record<string, unknown> {
  id: string;
  organization_id: string;
  owner_id: string;
  branch_id: string | null;
  terminal_id: string | null;
  kind: string;
  token_hash: string;
  revoked_at: Date | null;
}
interface Session extends Record<string, unknown> {
  id: string;
  organization_id: string;
  user_id: string;
  device_id: string;
  branch_id: string | null;
  terminal_id: string | null;
  csrf_hash: string;
  expires_at: Date;
  access_expires_at: Date;
  last_seen_at: Date;
  revoked_at: Date | null;
  mfa_verified: boolean;
  step_up_at: Date | null;
}
interface Factor extends Record<string, unknown> {
  encrypted_secret: string;
  enabled_at: Date | null;
  last_counter: string;
}
interface Challenge extends Record<string, unknown> {
  id: string;
  organization_id: string;
  user_id: string;
  branch_id: string | null;
  device_id: string | null;
  device_name: string;
  password_version: Date;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
}
const userSelect =
  'SELECT u.id,u."organizationId" AS organization_id,u.email,u."displayName" AS display_name,u.active,c.password_hash,c.password_changed_at,c.failed_attempts,c.locked_until FROM public."User" u JOIN identity.user_credentials c ON c.user_id=u.id';
const anonymous = (
  organizationId: string | null,
  requestId: string,
): AuditContext => ({
  organizationId,
  actorId: null,
  branchId: null,
  terminalId: null,
  requestId,
});
@Injectable()
export class AuthService {
  constructor(
    @Inject(IdentityStore) readonly store: IdentityStore,
    @Inject(Passwords) private readonly passwords: Passwords,
    @Inject(Audit) readonly audit: Audit,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(ResetMail) private readonly mail: ResetMail,
  ) {}
  async grants(tx: Sql, userId: string, organizationId: string) {
    return tx.query<Grant & { requireMfa: boolean }>(
      `SELECT p.code AS permission,a.branch_id AS "branchId",COALESCE(m.require_mfa,true) AS "requireMfa" FROM identity.user_role_assignments a JOIN public."RolePermission" rp ON rp."roleId"=a.role_id JOIN public."Permission" p ON p.id=rp."permissionId" LEFT JOIN identity.role_metadata m ON m.role_id=a.role_id WHERE a.user_id=$1 AND a.organization_id=$2 AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>now())`,
      [userId, organizationId],
    );
  }
  async validateBranch(
    tx: Sql,
    organizationId: string,
    branchId: string | null,
  ) {
    if (branchId) {
      const [branch] = await tx.query(
        'SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true',
        [branchId, organizationId],
      );
      if (!branch) throw new ForbiddenException();
    }
  }
  async activeDevice(
    tx: Sql,
    id: string,
    organizationId: string,
    branchId: string | null,
    allowUnpaired = false,
  ) {
    const [device] = await tx.query<Device>(
      'SELECT d.* FROM identity.trusted_devices d LEFT JOIN public."Terminal" t ON t.id=d.terminal_id LEFT JOIN public."Branch" b ON b.id=d.branch_id WHERE d.id=$1 AND d.organization_id=$2 AND d.revoked_at IS NULL AND (d.terminal_id IS NULL OR t.active=true) AND (d.branch_id IS NULL OR b.active=true) AND (d.kind=$4 OR d.paired_at IS NOT NULL OR $3::boolean)',
      [id, organizationId, allowUnpaired, "browser"],
    );
    return device && (!device.terminal_id || device.branch_id === branchId)
      ? device
      : undefined;
  }
  async resolve(req: Request): Promise<IdentityContext> {
    const token = cookie(req, "session");
    const deviceToken = cookie(req, "device");
    if (!token || !deviceToken) throw new UnauthorizedException();
    const [session] = await this.store.query<Session>(
      "SELECT * FROM identity.user_sessions WHERE access_hash=$1",
      [digest(token)],
    );
    if (
      !session ||
      !this.alive(session) ||
      session.access_expires_at <= new Date()
    )
      throw new UnauthorizedException();
    const [user] = await this.store.query<User>(
      userSelect + ' WHERE u.id=$1 AND u."organizationId"=$2',
      [session.user_id, session.organization_id],
    );
    const device = await this.activeDevice(
      this.store,
      session.device_id,
      session.organization_id,
      session.branch_id,
    );
    if (
      !user?.active ||
      !device ||
      (device.kind === "browser" && device.owner_id !== session.user_id) ||
      !equal(device.token_hash, digest(deviceToken))
    )
      throw new UnauthorizedException();
    await this.validateBranch(
      this.store,
      session.organization_id,
      session.branch_id,
    );
    const grants = await this.grants(this.store, user.id, user.organization_id);
    const permissions = effectiveGrants(grants, session.branch_id);
    const [factor] = await this.store.query<Factor>(
      "SELECT * FROM identity.mfa_credentials WHERE user_id=$1",
      [user.id],
    );
    await this.store.query(
      "UPDATE identity.user_sessions SET last_seen_at=now() WHERE id=$1 AND revoked_at IS NULL",
      [session.id],
    );
    return {
      userId: user.id,
      organizationId: user.organization_id,
      permissions,
      globalPermissions: effectiveGrants(grants, null),
      sessionId: session.id,
      deviceId: device.id,
      branchId: session.branch_id,
      terminalId: session.terminal_id,
      mfaVerified:
        !identityConfig().MFA_ENABLED ||
        (session.mfa_verified && !!factor?.enabled_at),
      mfaRequired:
        identityConfig().MFA_ENABLED &&
        (privileged(permissions) ||
          grants.some(
            (g) =>
              (g.branchId === null || g.branchId === session.branch_id) &&
              g.requireMfa,
          )),
      stepUpAt: session.step_up_at?.toISOString() ?? null,
      expiresAt: session.expires_at.toISOString(),
      displayName: user.display_name,
    };
  }
  alive(session: Session) {
    const now = Date.now();
    return (
      !session.revoked_at &&
      session.expires_at.getTime() > now &&
      session.last_seen_at.getTime() +
        identityConfig().SESSION_IDLE_SECONDS * 1000 >
        now
    );
  }
  async assertLiveSession(tx: Sql, principal: IdentityContext) {
    const [session] = await tx.query<Session>(
      'SELECT s.* FROM identity.user_sessions s JOIN public."User" u ON u.id=s.user_id AND u."organizationId"=s.organization_id WHERE s.id=$1 AND s.user_id=$2 AND s.organization_id=$3 AND u.active=true FOR UPDATE OF s',
      [principal.sessionId, principal.userId, principal.organizationId],
    );
    if (!session || !this.alive(session)) throw new UnauthorizedException();
    const device = await this.activeDevice(
      tx,
      session.device_id,
      session.organization_id,
      session.branch_id,
    );
    if (
      !device ||
      session.device_id !== principal.deviceId ||
      session.branch_id !== principal.branchId ||
      session.terminal_id !== principal.terminalId
    )
      throw new UnauthorizedException();
    await this.validateBranch(tx, session.organization_id, session.branch_id);
    return session;
  }
  async login(
    input: LoginInput,
    req: Request,
    res: Response,
    requestId: string,
  ) {
    await this.throttle.check(
      "account",
      input.organization.toLowerCase() + ":" + input.email,
      30,
      900,
      res,
    );
    const [organization] = await this.store.query<{ id: string }>(
      'SELECT id FROM public."Organization" WHERE code=$1',
      [input.organization],
    );
    const [user] = organization
      ? await this.store.query<User>(
          userSelect + ' WHERE u."organizationId"=$1 AND lower(u.email)=$2',
          [organization.id, input.email],
        )
      : [];
    const verified = await this.passwords.verify(
      user?.password_hash,
      input.password,
    );
    if (!organization || !user) {
      await this.store.transaction("system", (tx) =>
        this.audit.append(
          tx,
          anonymous(organization?.id ?? null, requestId),
          "auth.login.denied",
          "account",
          "unknown",
          { reason: "invalid_credentials" },
        ),
      );
      throw new UnauthorizedException();
    }
    const result = await this.store.transaction(
      "org:" + organization.id,
      async (tx) => {
        const [current] = await tx.query<User>(
          userSelect + " WHERE u.id=$1 FOR UPDATE OF c,u",
          [user.id],
        );
        if (!current) return { denied: true as const };
        if (
          !current.active ||
          (current.locked_until && current.locked_until > new Date())
        ) {
          await this.audit.append(
            tx,
            anonymous(organization.id, requestId),
            "auth.login.denied",
            "user",
            user.id,
            { reason: "locked_or_disabled" },
          );
          return { denied: true as const };
        }
        if (!verified || current.password_hash !== user.password_hash) {
          const config = identityConfig();
          await tx.query(
            "UPDATE identity.user_credentials SET failed_attempts=failed_attempts+1,locked_until=CASE WHEN failed_attempts+1 >= $2 THEN now()+$3*interval '1 second' ELSE locked_until END WHERE user_id=$1",
            [user.id, config.LOGIN_MAX_FAILURES, config.LOGIN_LOCK_SECONDS],
          );
          await this.audit.append(
            tx,
            anonymous(organization.id, requestId),
            "auth.login.denied",
            "user",
            user.id,
            { reason: "invalid_credentials" },
          );
          return { denied: true as const };
        }
        let branchId = input.branchId;
        let device: Device | undefined;
        const deviceToken = cookie(req, "device");
        if (deviceToken) {
          const [found] = await tx.query<Device>(
            "SELECT * FROM identity.trusted_devices WHERE token_hash=$1 AND organization_id=$2 AND revoked_at IS NULL",
            [digest(deviceToken), organization.id],
          );
          if (found?.kind === "terminal") {
            branchId = found.branch_id;
            device = await this.activeDevice(
              tx,
              found.id,
              organization.id,
              branchId,
            );
            if (!device) throw new UnauthorizedException();
          } else if (found?.owner_id === user.id) device = found;
        }
        await this.validateBranch(tx, organization.id, branchId);
        const grants = await this.grants(tx, user.id, organization.id);
        if (!effectiveGrants(grants, branchId).length) {
          const branches = await tx.query<{ id: string; name: string }>(
            'SELECT DISTINCT b.id,b.name FROM public."Branch" b JOIN identity.user_role_assignments a ON a.branch_id=b.id WHERE a.user_id=$1 AND a.organization_id=$2 AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>now()) AND b.active=true',
            [user.id, organization.id],
          );
          return branches.length
            ? { branchSelectionRequired: true as const, branches }
            : { denied: true as const };
        }
        const [factor] = await tx.query<Factor>(
          "SELECT * FROM identity.mfa_credentials WHERE user_id=$1",
          [user.id],
        );
        if (identityConfig().MFA_ENABLED && factor?.enabled_at) {
          const token = opaque();
          await tx.query(
            "INSERT INTO identity.login_challenges(id,organization_id,user_id,token_hash,branch_id,device_id,device_name,password_version,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '5 minutes')",
            [
              randomUUID(),
              organization.id,
              user.id,
              digest(token),
              branchId,
              device?.id ?? null,
              input.deviceName,
              current.password_changed_at,
            ],
          );
          setCookie(res, "challenge", token, 300);
          return { mfaRequired: true as const };
        }
        const mfaEnabled = identityConfig().MFA_ENABLED;
        await this.establish(
          tx,
          current,
          branchId,
          device,
          input.deviceName,
          !mfaEnabled,
          false,
          req,
          res,
          requestId,
        );
        return { authenticated: true as const };
      },
    );
    if ("denied" in result) throw new UnauthorizedException();
    return result;
  }
  private async establish(
    tx: Sql,
    user: User,
    branchId: string | null,
    device: Device | undefined,
    deviceName: string,
    mfaVerified: boolean,
    stepUpVerified: boolean,
    req: Request,
    res: Response,
    requestId: string,
  ) {
    if (!device) {
      const secret = opaque();
      const id = randomUUID();
      await tx.query(
        "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,name,kind,token_hash) VALUES ($1,$2,$3,$4,'browser',$5)",
        [id, user.organization_id, user.id, deviceName, digest(secret)],
      );
      device = {
        id,
        organization_id: user.organization_id,
        owner_id: user.id,
        name: deviceName,
        kind: "browser",
        token_hash: digest(secret),
        branch_id: null,
        terminal_id: null,
        revoked_at: null,
      };
      setCookie(res, "device", secret, identityConfig().SESSION_SECONDS);
    }
    const oldRefresh = cookie(req, "refresh");
    if (oldRefresh)
      await tx.query(
        "UPDATE identity.user_sessions SET revoked_at=now() WHERE refresh_hash=$1 AND revoked_at IS NULL",
        [digest(oldRefresh)],
      );
    const id = randomUUID();
    const access = opaque(),
      refresh = opaque(),
      csrfToken = signedCsrfWithKeyring(
        csrfKeyring(identityConfig()),
        identityConfig().SESSION_SECONDS,
      );
    const expires = new Date(
      Date.now() + identityConfig().SESSION_SECONDS * 1000,
    );
    await tx.query(
      "INSERT INTO identity.user_sessions(id,organization_id,user_id,device_id,branch_id,terminal_id,access_hash,refresh_hash,csrf_hash,expires_at,access_expires_at,mfa_verified,step_up_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,least($10,now()+$11*interval '1 second'),$12,CASE WHEN $13 THEN now() ELSE NULL END)",
      [
        id,
        user.organization_id,
        user.id,
        device.id,
        branchId,
        device.terminal_id,
        digest(access),
        digest(refresh),
        digest(csrfToken),
        expires,
        identityConfig().ACCESS_SECONDS,
        mfaVerified,
        stepUpVerified,
      ],
    );
    await tx.query(
      "UPDATE identity.user_credentials SET failed_attempts=0,locked_until=NULL WHERE user_id=$1",
      [user.id],
    );
    await this.audit.append(
      tx,
      {
        organizationId: user.organization_id,
        actorId: user.id,
        branchId,
        terminalId: device.terminal_id,
        requestId,
      },
      "auth.login.succeeded",
      "session",
      id,
      {
        mfaMethod:
          identityConfig().MFA_ENABLED && mfaVerified
            ? "totp_or_recovery"
            : "password",
      },
    );
    this.sessionCookies(
      res,
      access,
      refresh,
      csrfToken,
      identityConfig().SESSION_SECONDS,
    );
  }
  private sessionCookies(
    res: Response,
    access: string,
    refresh: string,
    csrfToken: string,
    seconds: number,
  ) {
    setCookie(
      res,
      "session",
      access,
      Math.min(seconds, identityConfig().ACCESS_SECONDS),
    );
    setCookie(res, "refresh", refresh, seconds);
    setCookie(res, "csrf", csrfToken, seconds);
    res.clearCookie(cookieNameForChallenge(), {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: identityConfig().NODE_ENV === "production",
    });
  }
  private async factor(tx: Sql, userId: string, code: string | undefined) {
    const [factor] = await tx.query<Factor>(
      "SELECT * FROM identity.mfa_credentials WHERE user_id=$1 FOR UPDATE",
      [userId],
    );
    if (!factor?.enabled_at || !code) return false;
    if (/^\d{6}$/.test(code)) {
      const counter = acceptedCounter(
        unsealWithKeyring(
          mfaKeyring(identityConfig()),
          userId,
          factor.encrypted_secret,
        ),
        code,
        Number(factor.last_counter),
      );
      if (counter === null) return false;
      await tx.query(
        "UPDATE identity.mfa_credentials SET last_counter=$2 WHERE user_id=$1",
        [userId, counter],
      );
      return true;
    }
    const ring = mfaKeyring(identityConfig());
    // Existing recovery codes are deliberately checked against the legacy key
    // until users replace them; the retained key cannot be retired earlier.
    const hash = mac(ring.legacyKey, "recovery:" + userId + ":" + code);
    const rows = await tx.query(
      "UPDATE identity.recovery_codes SET consumed_at=now() WHERE user_id=$1 AND code_hash=$2 AND key_id IS NULL AND consumed_at IS NULL RETURNING id",
      [userId, hash],
    );
    if (rows.length === 1) return true;
    for (const [keyId, recoveryKey] of Object.entries(ring.keys)) {
      const nextHash = mac(recoveryKey, `recovery:v2:${keyId}:${userId}:${code}`);
      const used = await tx.query(
        "UPDATE identity.recovery_codes SET consumed_at=now() WHERE user_id=$1 AND code_hash=$2 AND key_id=$3 AND consumed_at IS NULL RETURNING id",
        [userId, nextHash, keyId],
      );
      if (used.length === 1) return true;
    }
    return false;
  }
  async challenge(
    code: string,
    req: Request,
    res: Response,
    requestId: string,
  ) {
    if (!identityConfig().MFA_ENABLED) throw new NotFoundException();
    const value = cookie(req, "challenge");
    if (!value) throw new UnauthorizedException();
    const [candidate] = await this.store.query<Challenge>(
      "SELECT * FROM identity.login_challenges WHERE token_hash=$1",
      [digest(value)],
    );
    if (!candidate) throw new UnauthorizedException();
    await this.throttle.check("mfa-account", candidate.user_id, 10, 300, res);
    const result = await this.store.transaction(
      "org:" + candidate.organization_id,
      async (tx) => {
        const [challenge] = await tx.query<Challenge>(
          "SELECT * FROM identity.login_challenges WHERE id=$1 FOR UPDATE",
          [candidate.id],
        );
        const [user] = await tx.query<User>(userSelect + " WHERE u.id=$1", [
          candidate.user_id,
        ]);
        if (
          !challenge ||
          !user?.active ||
          challenge.consumed_at ||
          challenge.expires_at <= new Date() ||
          challenge.attempts >= 5 ||
          (user.locked_until && user.locked_until > new Date()) ||
          challenge.password_version.getTime() !==
            user.password_changed_at.getTime()
        )
          return false;
        await tx.query(
          "UPDATE identity.login_challenges SET attempts=attempts+1 WHERE id=$1",
          [challenge.id],
        );
        if (!(await this.factor(tx, user.id, code))) {
          await tx.query(
            "UPDATE identity.user_credentials SET failed_attempts=failed_attempts+1,locked_until=CASE WHEN failed_attempts+1 >= $2 THEN now()+$3*interval '1 second' ELSE locked_until END WHERE user_id=$1",
            [
              user.id,
              identityConfig().LOGIN_MAX_FAILURES,
              identityConfig().LOGIN_LOCK_SECONDS,
            ],
          );
          await this.audit.append(
            tx,
            anonymous(user.organization_id, requestId),
            "auth.mfa.denied",
            "user",
            user.id,
            { reason: "invalid_factor" },
          );
          return false;
        }
        const device = challenge.device_id
          ? await this.activeDevice(
              tx,
              challenge.device_id,
              user.organization_id,
              challenge.branch_id,
            )
          : undefined;
        if (
          challenge.device_id &&
          (!device ||
            !equal(device.token_hash, digest(cookie(req, "device") ?? "")))
        )
          return false;
        await this.validateBranch(
          tx,
          user.organization_id,
          challenge.branch_id,
        );
        if (
          !effectiveGrants(
            await this.grants(tx, user.id, user.organization_id),
            challenge.branch_id,
          ).length
        )
          return false;
        await tx.query(
          "UPDATE identity.login_challenges SET consumed_at=now() WHERE id=$1",
          [challenge.id],
        );
        await this.establish(
          tx,
          user,
          challenge.branch_id,
          device,
          challenge.device_name,
          true,
          true,
          req,
          res,
          requestId,
        );
        return true;
      },
    );
    if (!result) throw new UnauthorizedException();
    return { authenticated: true };
  }
  async refresh(req: Request, res: Response, requestId: string) {
    const token = cookie(req, "refresh");
    if (!token) throw new UnauthorizedException();
    const hash = digest(token);
    const [candidate] = await this.store.query<Session>(
      "SELECT s.* FROM identity.user_sessions s WHERE s.refresh_hash=$1 UNION ALL SELECT s.* FROM identity.refresh_uses r JOIN identity.user_sessions s ON s.id=r.session_id WHERE r.token_hash=$1 LIMIT 1",
      [hash],
    );
    if (!candidate) throw new UnauthorizedException();
    const ok = await this.store.transaction(
      "org:" + candidate.organization_id,
      async (tx) => {
        const [session] = await tx.query<Session & { refresh_hash: string }>(
          "SELECT * FROM identity.user_sessions WHERE id=$1 FOR UPDATE",
          [candidate.id],
        );
        if (!session) return false;
        const [used] = await tx.query(
          "SELECT token_hash FROM identity.refresh_uses WHERE token_hash=$1",
          [hash],
        );
        if (used) {
          await tx.query(
            "UPDATE identity.user_sessions SET revoked_at=now() WHERE id=$1",
            [session.id],
          );
          await this.audit.append(
            tx,
            {
              ...anonymous(session.organization_id, requestId),
              actorId: session.user_id,
            },
            "auth.refresh.replay",
            "session",
            session.id,
            { reason: "refresh_reuse" },
          );
          return false;
        }
        if (!equal(session.csrf_hash, digest(csrf(req)))) return false;
        const [user] = await tx.query<User>(userSelect + " WHERE u.id=$1", [
          session.user_id,
        ]);
        const device = await this.activeDevice(
          tx,
          session.device_id,
          session.organization_id,
          session.branch_id,
        );
        if (
          !this.alive(session) ||
          !equal(session.refresh_hash, hash) ||
          !user?.active ||
          !device ||
          !equal(device.token_hash, digest(cookie(req, "device") ?? ""))
        )
          return false;
        const access = opaque(),
          refresh = opaque(),
          csrfToken = signedCsrfWithKeyring(
            csrfKeyring(identityConfig()),
            Math.ceil((session.expires_at.getTime() - Date.now()) / 1000),
          );
        await tx.query(
          "INSERT INTO identity.refresh_uses(token_hash,session_id) VALUES ($1,$2)",
          [hash, session.id],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET access_hash=$2,refresh_hash=$3,csrf_hash=$4,access_expires_at=least(expires_at,now()+$5*interval '1 second'),last_seen_at=now() WHERE id=$1",
          [
            session.id,
            digest(access),
            digest(refresh),
            digest(csrfToken),
            identityConfig().ACCESS_SECONDS,
          ],
        );
        await this.audit.append(
          tx,
          {
            ...anonymous(session.organization_id, requestId),
            actorId: session.user_id,
            branchId: session.branch_id,
            terminalId: session.terminal_id,
          },
          "auth.session.rotated",
          "session",
          session.id,
        );
        this.sessionCookies(
          res,
          access,
          refresh,
          csrfToken,
          Math.ceil((session.expires_at.getTime() - Date.now()) / 1000),
        );
        return true;
      },
    );
    if (!ok) {
      clearCookies(res);
      throw new UnauthorizedException();
    }
    return { authenticated: true };
  }
  async logout(req: Request, res: Response, requestId: string) {
    const hash = digest(cookie(req, "refresh") ?? "");
    const [session] = await this.store.query<Session>(
      "SELECT * FROM identity.user_sessions WHERE refresh_hash=$1",
      [hash],
    );
    if (session)
      await this.store.transaction(
        "org:" + session.organization_id,
        async (tx) => {
          if (!equal(session.csrf_hash, digest(csrf(req))))
            throw new ForbiddenException();
          await tx.query(
            "UPDATE identity.user_sessions SET revoked_at=now() WHERE id=$1",
            [session.id],
          );
          await this.audit.append(
            tx,
            {
              ...anonymous(session.organization_id, requestId),
              actorId: session.user_id,
            },
            "auth.logout",
            "session",
            session.id,
          );
        },
      );
    clearCookies(res);
    return { loggedOut: true };
  }
  async stepUp(
    input: StepUpInput,
    principal: IdentityContext,
    req: Request,
    res: Response,
    requestId: string,
  ) {
    await this.throttle.check("step-up", principal.userId, 5, 300, res);
    const [user] = await this.store.query<User>(
      userSelect + ' WHERE u.id=$1 AND u."organizationId"=$2',
      [principal.userId, principal.organizationId],
    );
    const verified = await this.passwords.verify(
      user?.password_hash,
      input.password,
    );
    const ok = await this.store.transaction(
      "org:" + principal.organizationId,
      async (tx) => {
        await this.assertLiveSession(tx, principal);
        const [current] = await tx.query<User>(
          userSelect + " WHERE u.id=$1 FOR UPDATE OF c",
          [principal.userId],
        );
        if (
          !verified ||
          !current?.active ||
          current.password_hash !== user?.password_hash ||
          (identityConfig().MFA_ENABLED &&
            !(await this.factor(tx, principal.userId, input.code)))
        ) {
          await this.audit.append(
            tx,
            contextOf(principal, requestId),
            "auth.step_up.denied",
            "session",
            principal.sessionId,
            { reason: "invalid_credentials" },
          );
          return false;
        }
        await tx.query(
          "UPDATE identity.user_sessions SET step_up_at=now(),mfa_verified=true WHERE id=$1 AND revoked_at IS NULL",
          [principal.sessionId],
        );
        await this.audit.append(
          tx,
          contextOf(principal, requestId),
          "auth.step_up.succeeded",
          "session",
          principal.sessionId,
        );
        return true;
      },
    );
    if (!ok) throw new UnauthorizedException();
    return this.refresh(req, res, requestId);
  }
  async startMfa(
    password: string,
    principal: IdentityContext,
    requestId: string,
  ) {
    if (!identityConfig().MFA_ENABLED) throw new NotFoundException();
    await this.throttle.check("mfa-enrollment", principal.userId, 5, 300);
    const [user] = await this.store.query<User>(userSelect + " WHERE u.id=$1", [
      principal.userId,
    ]);
    if (!(await this.passwords.verify(user?.password_hash, password)))
      throw new UnauthorizedException();
    return this.store.transaction(
      "org:" + principal.organizationId,
      async (tx) => {
        await this.assertLiveSession(tx, principal);
        const [current] = await tx.query<User>(
          userSelect +
            ' WHERE u.id=$1 AND u."organizationId"=$2 FOR UPDATE OF c',
          [principal.userId, principal.organizationId],
        );
        if (!current?.active || current.password_hash !== user?.password_hash)
          throw new UnauthorizedException();
        const [factor] = await tx.query<Factor>(
          "SELECT * FROM identity.mfa_credentials WHERE user_id=$1 FOR UPDATE",
          [principal.userId],
        );
        if (factor?.enabled_at)
          throw new ConflictException("MFA already enrolled");
        const secret = totpSecret();
        await tx.query(
          "INSERT INTO identity.mfa_credentials(user_id,organization_id,encrypted_secret) VALUES ($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET encrypted_secret=excluded.encrypted_secret,created_at=now(),last_counter=-1",
          [
            principal.userId,
            principal.organizationId,
            sealWithKeyring(mfaKeyring(identityConfig()), principal.userId, secret),
          ],
        );
        await this.audit.append(
          tx,
          contextOf(principal, requestId),
          "auth.mfa.enrollment_started",
          "user",
          principal.userId,
        );
        return {
          secret,
          expiresAt: new Date(
            Date.now() + identityConfig().MFA_ENROLLMENT_SECONDS * 1000,
          ).toISOString(),
          uri:
            "otpauth://totp/" +
            encodeURIComponent("Food City:" + user?.email) +
            "?issuer=Food%20City&algorithm=SHA1&digits=6&period=30&secret=" +
            secret,
        };
      },
    );
  }
  async confirmMfa(
    code: string,
    principal: IdentityContext,
    requestId: string,
  ) {
    if (!identityConfig().MFA_ENABLED) throw new NotFoundException();
    await this.throttle.check("mfa-confirm", principal.userId, 5, 300);
    return this.store.transaction(
      "org:" + principal.organizationId,
      async (tx) => {
        await this.assertLiveSession(tx, principal);
        const [factor] = await tx.query<Factor & { created_at: Date }>(
          "SELECT * FROM identity.mfa_credentials WHERE user_id=$1 FOR UPDATE",
          [principal.userId],
        );
        if (!factor || factor.enabled_at) throw new ConflictException();
        if (
          factor.created_at.getTime() +
            identityConfig().MFA_ENROLLMENT_SECONDS * 1000 <=
          Date.now()
        )
          throw new UnauthorizedException(
            "MFA enrollment expired; start enrollment again",
          );
        const counter = acceptedCounter(
          unsealWithKeyring(
            mfaKeyring(identityConfig()),
            principal.userId,
            factor.encrypted_secret,
          ),
          code,
          -1,
        );
        if (counter === null) throw new UnauthorizedException();
        await tx.query(
          "UPDATE identity.mfa_credentials SET enabled_at=now(),last_counter=$2 WHERE user_id=$1",
          [principal.userId, counter],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL",
          [principal.userId, principal.sessionId],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET mfa_verified=true,step_up_at=now() WHERE id=$1",
          [principal.sessionId],
        );
        const codes = await this.recovery(tx, principal.userId);
        await this.audit.append(
          tx,
          contextOf(principal, requestId),
          "auth.mfa.enrolled",
          "user",
          principal.userId,
          { count: codes.length },
        );
        return { recoveryCodes: codes };
      },
    );
  }
  private async recovery(tx: Sql, userId: string) {
    await tx.query("DELETE FROM identity.recovery_codes WHERE user_id=$1", [
      userId,
    ]);
    const codes = Array.from({ length: 10 }, () =>
      randomBytes(16).toString("base64url"),
    );
    for (const code of codes)
      await tx.query(
        "INSERT INTO identity.recovery_codes(id,user_id,code_hash,key_id) VALUES ($1,$2,$3,$4)",
        [
          randomUUID(),
          userId,
          mac(mfaKeyring(identityConfig()).keys[mfaKeyring(identityConfig()).activeKeyId]!, `recovery:v2:${mfaKeyring(identityConfig()).activeKeyId}:${userId}:${code}`),
          mfaKeyring(identityConfig()).activeKeyId,
        ],
      );
    return codes;
  }
  async regenerateRecovery(principal: IdentityContext, requestId: string) {
    if (!identityConfig().MFA_ENABLED) throw new NotFoundException();
    return this.store.transaction(
      "org:" + principal.organizationId,
      async (tx) => {
        const session = await this.assertLiveSession(tx, principal);
        if (
          !session.mfa_verified ||
          !session.step_up_at ||
          session.step_up_at.getTime() +
            identityConfig().STEP_UP_SECONDS * 1000 <=
            Date.now()
        )
          throw new ForbiddenException("Recent MFA step-up required");
        const codes = await this.recovery(tx, principal.userId);
        await this.audit.append(
          tx,
          contextOf(principal, requestId),
          "auth.recovery.regenerated",
          "user",
          principal.userId,
          { count: codes.length },
        );
        return { recoveryCodes: codes };
      },
    );
  }
  async sessions(principal: IdentityContext) {
    return this.store.query(
      'SELECT s.id,s.created_at AS "createdAt",s.last_seen_at AS "lastSeenAt",s.expires_at AS "expiresAt",s.revoked_at AS "revokedAt",d.name AS "deviceName",s.branch_id AS "branchId" FROM identity.user_sessions s JOIN identity.trusted_devices d ON d.id=s.device_id WHERE s.user_id=$1 AND s.organization_id=$2 ORDER BY s.created_at DESC LIMIT 100',
      [principal.userId, principal.organizationId],
    );
  }
  async revokeSession(
    id: string,
    principal: IdentityContext,
    requestId: string,
  ) {
    return this.store.transaction(
      "org:" + principal.organizationId,
      async (tx) => {
        const rows = await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND user_id=$2 AND organization_id=$3 RETURNING id",
          [id, principal.userId, principal.organizationId],
        );
        if (!rows.length) throw new NotFoundException();
        await this.audit.append(
          tx,
          contextOf(principal, requestId),
          "auth.session.revoked",
          "session",
          id,
        );
        return { revoked: true };
      },
    );
  }
  async pair(credential: string, req: Request, res: Response) {
    await this.throttle.check("pair", req.ip ?? "unknown", 10, 300, res);
    const [candidate] = await this.store.query<Device>(
      "SELECT * FROM identity.trusted_devices WHERE token_hash=$1 AND kind='terminal' AND revoked_at IS NULL",
      [digest(credential)],
    );
    if (!candidate) throw new UnauthorizedException();
    return this.store.transaction(
      "org:" + candidate.organization_id,
      async (tx) => {
        const [device] = await tx.query<Device & { paired_at: Date | null }>(
          "SELECT * FROM identity.trusted_devices WHERE id=$1 FOR UPDATE",
          [candidate.id],
        );
        if (
          !device ||
          device.paired_at ||
          device.revoked_at ||
          !(device.created_at instanceof Date) ||
          device.created_at.getTime() + 900000 < Date.now() ||
          !equal(device.token_hash, digest(credential)) ||
          !(await this.activeDevice(
            tx,
            device.id,
            device.organization_id,
            device.branch_id,
            true,
          ))
        )
          throw new UnauthorizedException();
        const secret = opaque();
        await tx.query(
          "UPDATE identity.trusted_devices SET token_hash=$2,paired_at=now() WHERE id=$1",
          [device.id, digest(secret)],
        );
        const old = cookie(req, "refresh");
        if (old)
          await tx.query(
            "UPDATE identity.user_sessions SET revoked_at=now() WHERE refresh_hash=$1",
            [digest(old)],
          );
        await this.audit.append(
          tx,
          {
            ...anonymous(
              device.organization_id,
              (req as Request & { correlationId?: string }).correlationId ??
                randomUUID(),
            ),
            branchId: device.branch_id,
            terminalId: device.terminal_id,
          },
          "security.device.paired",
          "device",
          device.id,
        );
        clearCookies(res);
        setCookie(res, "device", secret, 2592000);
        return { paired: true, branchId: device.branch_id };
      },
    );
  }
  async forgot(
    organization: string,
    email: string,
    _req: Request,
    res: Response,
    requestId: string,
  ) {
    if (!this.mail.configured())
      throw new ServiceUnavailableException("Reset delivery unavailable");
    await this.throttle.check(
      "forgot-account",
      organization + ":" + email,
      3,
      3600,
      res,
    );
    try {
      await this.mail.enqueueRequest(organization, email, requestId);
    } catch {
      throw new ServiceUnavailableException("Reset delivery unavailable");
    }
    return {
      message:
        "Recovery request accepted. If eligible, email delivery will be attempted.",
    };
  }
  async reset(input: ResetInput, requestId: string) {
    const [candidate] = await this.store.query<{
      id: string;
      organization_id: string;
      user_id: string;
    }>(
      "SELECT id,organization_id,user_id FROM identity.password_resets WHERE token_hash=$1",
      [digest(input.token)],
    );
    if (!candidate) throw new UnauthorizedException();
    const hash = await this.passwords.hash(input.password);
    const ok = await this.store.transaction(
      "org:" + candidate.organization_id,
      async (tx) => {
        const [reset] = await tx.query<{
          expires_at: Date;
          consumed_at: Date | null;
          attempts: number;
        }>(
          "SELECT expires_at,consumed_at,attempts FROM identity.password_resets WHERE id=$1 FOR UPDATE",
          [candidate.id],
        );
        if (
          !reset ||
          reset.consumed_at ||
          reset.expires_at <= new Date() ||
          reset.attempts >= 5
        )
          return false;
        await tx.query(
          "UPDATE identity.password_resets SET attempts=attempts+1 WHERE id=$1",
          [candidate.id],
        );
        const [factor] = await tx.query<Factor>(
          "SELECT * FROM identity.mfa_credentials WHERE user_id=$1",
          [candidate.user_id],
        );
        if (
          identityConfig().MFA_ENABLED &&
          factor?.enabled_at &&
          !(await this.factor(tx, candidate.user_id, input.code))
        )
          return false;
        await tx.query(
          "UPDATE identity.user_credentials SET password_hash=$2,password_changed_at=now(),failed_attempts=0,locked_until=NULL WHERE user_id=$1",
          [candidate.user_id, hash],
        );
        await tx.query(
          "UPDATE identity.password_resets SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL",
          [candidate.user_id],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",
          [candidate.user_id],
        );
        await tx.query(
          "UPDATE identity.trusted_devices SET revoked_at=now() WHERE owner_id=$1 AND kind='browser' AND revoked_at IS NULL",
          [candidate.user_id],
        );
        await tx.query(
          "UPDATE identity.login_challenges SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL",
          [candidate.user_id],
        );
        await this.audit.append(
          tx,
          {
            ...anonymous(candidate.organization_id, requestId),
            actorId: candidate.user_id,
          },
          "auth.password_reset.completed",
          "user",
          candidate.user_id,
        );
        return true;
      },
    );
    if (!ok) throw new UnauthorizedException();
    return { reset: true };
  }
}
function cookieNameForChallenge() {
  return (
    (identityConfig().NODE_ENV === "production" ? "__Host-" : "") +
    "retail_challenge"
  );
}
