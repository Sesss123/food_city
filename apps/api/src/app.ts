import { FinanceModule } from "./finance/controller.js";
import { SyncModule } from "./sync/controller.js";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ProcurementModule } from "./procurement/controller.js";
import { InventoryModule } from "./inventory/controller.js";
import { HealthGateway } from "./gateway.js";
import "reflect-metadata";
import {
  Controller,
  Get,
  Header,
  Module,
  ValidationPipe,
  VersioningType,
  type INestApplication,
} from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ApiCookieAuth, ApiTags } from "@nestjs/swagger";
import { IdentityModule } from "./identity/controller.js";
import { PosModule } from "./pos/controller.js";
import helmet from "helmet";
import type { AuthenticatedRequest } from "./security.js";
import { Req } from "@nestjs/common";
import { EventJournal } from "./events.js";
import { PlatformModule } from "./platform.js";
import { HealthController } from "./health.js";
import {
  AuthorizationGuard,
  Permissions,
  SessionAccess,
  EnrollmentAccess,
} from "./security.js";
import { correlation, Errors, HttpMetrics, registry } from "./http.js";
import type { Environment } from "@retail/validation";
@ApiTags("Identity")
@ApiCookieAuth()
@Controller({ path: "identity", version: "1" })
class IdentityController {
  @Get("me")
  @SessionAccess()
  @EnrollmentAccess()
  me(
    @Req()
    req: AuthenticatedRequest,
  ) {
    return req.principal;
  }
}
@ApiTags("Operations")
@ApiCookieAuth()
@Controller({ path: "operations", version: "1" })
class OperationsController {
  @Permissions("operations.metrics.read")
  @Get("metrics")
  @Header("Content-Type", registry.contentType)
  async metrics() {
    return registry.metrics();
  }
}
@Module({
  imports: [
    PlatformModule,
    IdentityModule,
    PosModule,
    InventoryModule,
    ProcurementModule,
    FinanceModule,
    SyncModule,
  ],
  controllers: [HealthController, IdentityController, OperationsController],
  providers: [
    EventJournal,
    HealthGateway,
    { provide: APP_GUARD, useClass: AuthorizationGuard },
  ],
})
export class AppModule {}
export function configure(app: INestApplication, env: Environment) {
  // Only trust the local reverse proxy when explicitly enabled. The remote
  // demo proxy binds loopback and overwrites forwarding headers before here.
  (app as NestExpressApplication).getHttpAdapter().getInstance().set(
    "trust proxy",
    env.TRUST_PROXY ? "loopback" : false,
  );
  (app as NestExpressApplication).useBodyParser("json", {
    limit: "3mb",
    strict: true,
    verify: (req: { rawBody?: Buffer }, _res: unknown, body: Buffer) => {
      req.rawBody = Buffer.from(body);
    },
  } as never);
  app.use(helmet());
  app.use(correlation);
  app.enableCors({ origin: env.CORS_ORIGINS, credentials: true });
  app.setGlobalPrefix("api");
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new Errors());
  app.useGlobalInterceptors(new HttpMetrics());
  app.enableShutdownHooks();
}
