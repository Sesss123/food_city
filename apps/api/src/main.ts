import "dotenv/config";
import { identityConfig } from "./identity/config.js";
import "reflect-metadata";
import { telemetry } from "./telemetry.js";
import { NestFactory } from "@nestjs/core";
import { SwaggerModule } from "@nestjs/swagger";
import { AppModule, configure } from "./app.js";
import { readEnvironment } from "./config.js";
import { documentOptions } from "./openapi.js";
import { logger } from "./platform.js";
import { createServer as createHttpsServer } from "node:https";
async function bootstrap() {
  const env = readEnvironment();
  identityConfig();
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
    bodyParser: true,
  });
  configure(app, env);
  if (env.NODE_ENV !== "production")
    SwaggerModule.setup(
      "api/docs",
      app,
      SwaggerModule.createDocument(app, documentOptions),
    );
  await app.listen(env.PORT, env.HOST);
  logger.info({ port: env.PORT }, "API listening");
  if (env.BRANCH_SYNC_MTLS_PORT && env.BRANCH_SYNC_MTLS_KEY && env.BRANCH_SYNC_MTLS_CERT && env.BRANCH_SYNC_CLIENT_CA) {
    const mtlsServer = createHttpsServer({
      key: env.BRANCH_SYNC_MTLS_KEY,
      cert: env.BRANCH_SYNC_MTLS_CERT,
      ca: env.BRANCH_SYNC_CLIENT_CA,
      requestCert: true,
      // Reject unknown, expired, or otherwise untrusted peers during the TLS
      // handshake. Revocation is checked against the live device registry by the
      // sync controller after a trusted chain is established.
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    }, (app as import("@nestjs/platform-express").NestExpressApplication).getHttpAdapter().getInstance());
    await new Promise<void>((resolve, reject) => {
      mtlsServer.once("error", reject);
      mtlsServer.listen(env.BRANCH_SYNC_MTLS_PORT, "0.0.0.0", () => { mtlsServer.removeListener("error", reject); resolve(); });
    });
    app.getHttpServer().once("close", () => mtlsServer.close());
    logger.info({ port: env.BRANCH_SYNC_MTLS_PORT }, "Branch sync mTLS listener ready");
  }
}
bootstrap().catch(async (error: unknown) => {
  logger.fatal(
    {
      code: "BOOTSTRAP_FAILED",
      errorType: error instanceof Error ? error.name : "Unknown",
      dependencyCode:
        typeof error === "object" &&
        error &&
        "code" in error &&
        typeof error.code === "string" &&
        /^[A-Z0-9_]{1,64}$/.test(error.code)
          ? error.code
          : undefined,
      reason:
        error instanceof Error && /Redis version/.test(error.message)
          ? "REDIS_VERSION_UNSUPPORTED"
          : undefined,
    },
    "Startup failed; check environment and dependency connectivity",
  );
  await telemetry?.shutdown();
  process.exit(1);
});
