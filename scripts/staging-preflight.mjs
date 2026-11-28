import { readFileSync, statSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isIP } from "node:net";

const fail = (message) => { throw new Error(message); };
function isPrivateBindAddress(value) {
  if (isIP(value) === 4) {
    const octets = value.split(".").map(Number);
    return octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168);
  }
  if (isIP(value) === 6) return /^(fc|fd)/i.test(value);
  return false;
}
function secret(name, fileName = `${name}_FILE`, env = process.env) {
  if (env[name] !== undefined) fail(`${name} must be supplied through mounted file ${fileName}`);
  const path = env[fileName];
  if (!path) fail(`Missing mounted secret file ${fileName}`);
  try {
    if (!statSync(path).isFile()) fail(`Secret source for ${name} must be a file`);
    return readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
  } catch {
    fail(`Secret source unavailable for ${name}`);
  }
}
function secretFile(path, name) {
  try {
    if (!path || !statSync(path).isFile()) fail(`Missing ${name} file`);
    return readFileSync(path, "utf8");
  } catch {
    fail(`Unable to read ${name} file`);
  }
}
function validateKeyPair(privatePem, publicPem, label) {
  try {
    const privateKey = createPrivateKey(privatePem);
    const publicKey = createPublicKey(publicPem);
    if (privateKey.asymmetricKeyType !== "ed25519" || publicKey.asymmetricKeyType !== "ed25519") fail(`${label} must be an Ed25519 key pair`);
    const challenge = Buffer.from("retailnex-staging-preflight");
    if (!verify(null, challenge, publicKey, sign(null, challenge, privateKey))) fail(`${label} does not match`);
  } catch (error) {
    if (error instanceof Error && /must be an Ed25519|does not match/.test(error.message)) throw error;
    fail(`${label} is not parseable`);
  }
}
function validateCertificatePair(certPem, keyPem, hosts, label) {
  try {
    const certificate = new X509Certificate(certPem);
    const privateKey = createPrivateKey(keyPem);
    const now = Date.now();
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) < now + 7 * 24 * 60 * 60 * 1000)
      fail(`${label} certificate must be valid now and have at least seven days remaining`);
    if (certificate.publicKey.asymmetricKeyType !== privateKey.asymmetricKeyType ||
        !certificate.publicKey.export({ type: "spki", format: "der" }).equals(createPublicKey(privateKey).export({ type: "spki", format: "der" })))
      fail(`${label} certificate and private key do not match`);
    if (hosts?.length) {
      const names = certificate.subjectAltName ?? "";
      for (const host of hosts) if (!names.includes(`DNS:${host}`)) fail(`${label} certificate SAN does not include configured staging host`);
    }
    return certificate;
  } catch (error) {
    if (error instanceof Error && /do not match|SAN does not include|at least seven days/.test(error.message)) throw error;
    fail(`${label} certificate or key is invalid`);
  }
}

export function validateStagingEnvironment(env = process.env) {
  if (env.NODE_ENV !== "production") fail("NODE_ENV must be production");
  if (env.MFA_ENABLED !== "true") fail("MFA_ENABLED must be true");
  if (env.ENABLE_PAYMENTS !== "false" || env.ENABLE_HARDWARE !== "false") fail("Payments and hardware must remain disabled until separately accepted");

  const hosts = ["STAGING_ADMIN_HOST", "STAGING_POS_HOST", "STAGING_WAREHOUSE_HOST"].map((key) => {
    const value = env[key];
    if (!value || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))+$/.test(value) || value === "localhost") fail(`Invalid ${key}`);
    return value;
  });
  const syncHost = env.STAGING_EDGE_SYNC_HOST;
  if (!syncHost || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))+$/.test(syncHost) || syncHost === "localhost") fail("Invalid STAGING_EDGE_SYNC_HOST");
  const appUrl = new URL(env.PUBLIC_APP_URL ?? "");
  if (appUrl.protocol !== "https:" || appUrl.hostname !== hosts[0] || appUrl.pathname !== "/" || appUrl.username || appUrl.password) fail("PUBLIC_APP_URL must be the configured HTTPS Admin origin");
  const cors = (env.CORS_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean).sort();
  const expected = hosts.map((host) => `https://${host}`).sort();
  if (JSON.stringify(cors) !== JSON.stringify(expected)) fail("CORS_ORIGINS must exactly match the three HTTPS app origins");

  for (const name of ["STAGING_API_IMAGE", "STAGING_ADMIN_IMAGE", "STAGING_POS_IMAGE", "STAGING_WAREHOUSE_IMAGE", "STAGING_INGRESS_IMAGE"]) {
    if (!/^\S+@sha256:[a-f0-9]{64}$/i.test(env[name] ?? "")) fail(`${name} must be an immutable OCI digest reference`);
  }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(env.STAGING_OFFLINE_SIGNING_KEY_ID ?? "")) fail("STAGING_OFFLINE_SIGNING_KEY_ID must be an explicit stable key identifier");
  if (!isPrivateBindAddress(env.STAGING_BIND_ADDRESS ?? "")) fail("STAGING_BIND_ADDRESS must be a private staging-interface IP");
  if (!isPrivateBindAddress(env.STAGING_SYNC_BIND_ADDRESS ?? "")) fail("STAGING_SYNC_BIND_ADDRESS must be a private staging-interface IP, never a wildcard");

  const db = new URL(secret("DATABASE_URL", "STAGING_DATABASE_URL_FILE", env));
  if (db.protocol !== "postgresql:" || !db.hostname || ["localhost", "127.0.0.1"].includes(db.hostname)) fail("DATABASE_URL must target the isolated staging PostgreSQL service");
  if (db.searchParams.get("sslmode") !== "verify-full") fail("DATABASE_URL must require sslmode=verify-full");
  const dbCa = db.searchParams.get("sslrootcert");
  if (dbCa !== "/run/secrets/database_ca_certificate" || !env.STAGING_DATABASE_CA_FILE) fail("DATABASE_URL sslrootcert must reference the mounted PostgreSQL CA certificate");

  const redis = new URL(secret("REDIS_URL", "STAGING_REDIS_URL_FILE", env));
  if (redis.protocol !== "rediss:" || !redis.hostname || !redis.password || ["localhost", "127.0.0.1"].includes(redis.hostname)) fail("REDIS_URL must use authenticated TLS to the isolated staging Redis service");
  for (const key of ["IDENTITY_CSRF_KEY", "IDENTITY_MFA_KEY", "IDENTITY_AUDIT_KEY"]) {
    if (!/^[a-f0-9]{64}$/i.test(secret(key, `STAGING_${key}_FILE`, env))) fail(`${key} must be a 32-byte hex secret`);
  }
  for (const family of ["CSRF", "MFA", "AUDIT"]) {
    const activeId = env[`STAGING_IDENTITY_${family}_ACTIVE_KEY_ID`];
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(activeId ?? "")) fail(`STAGING_IDENTITY_${family}_ACTIVE_KEY_ID must be a stable key identifier`);
    const ringText = secret(`IDENTITY_${family}_KEYRING`, `STAGING_IDENTITY_${family}_KEYRING_FILE`, env);
    let ring;
    try { ring = JSON.parse(ringText); } catch { fail(`IDENTITY_${family}_KEYRING must be a JSON key map`); }
    if (!ring || typeof ring !== "object" || !/^[a-f0-9]{64}$/i.test(ring[activeId] ?? "")) fail(`IDENTITY_${family}_KEYRING must contain the configured active key`);
    for (const [id, value] of Object.entries(ring)) if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id) || !/^[a-f0-9]{64}$/i.test(value)) fail(`IDENTITY_${family}_KEYRING contains an invalid key entry`);
  }
  validateKeyPair(secret("OFFLINE_SIGNING_PRIVATE_KEY", "STAGING_OFFLINE_SIGNING_PRIVATE_KEY_FILE", env), secret("OFFLINE_SIGNING_PUBLIC_KEY", "STAGING_OFFLINE_SIGNING_PUBLIC_KEY_FILE", env), "Offline signing key");

  const tlsHosts = hosts;
  new X509Certificate(secretFile(env.STAGING_DATABASE_CA_FILE, "PostgreSQL CA"));
  validateCertificatePair(secretFile(env.STAGING_TLS_CERTIFICATE_FILE, "staging TLS certificate"), secretFile(env.STAGING_TLS_PRIVATE_KEY_FILE, "staging TLS private key"), tlsHosts, "Staging TLS");
  const mtlsCertificate = new X509Certificate(secretFile(env.STAGING_BRANCH_SYNC_MTLS_CERT_FILE, "branch sync mTLS certificate"));
  validateCertificatePair(mtlsCertificate.toString(), secretFile(env.STAGING_BRANCH_SYNC_MTLS_KEY_FILE, "branch sync mTLS key"), [syncHost], "Branch sync mTLS");
  if (!new X509Certificate(secretFile(env.STAGING_BRANCH_SYNC_CLIENT_CA_FILE, "branch sync client CA")).ca) fail("Branch sync client CA must be a CA certificate");

  return { status: "ready-for-staging-deployment-review" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = validateStagingEnvironment();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`STAGING_PREFLIGHT_BLOCKED: ${error instanceof Error ? error.message : "Invalid staging configuration"}\n`);
    process.exitCode = 1;
  }
}
