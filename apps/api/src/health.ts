import {
  Controller,
  Inject,
  Get,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  ApiOkResponse,
  ApiProperty,
  ApiServiceUnavailableResponse,
  ApiTags,
} from "@nestjs/swagger";
import { Database, Jobs } from "./platform.js";
import { Public } from "./security.js";
export class DependenciesDto {
  @ApiProperty({ type: Boolean })
  postgres!: boolean;
  @ApiProperty({ type: Boolean })
  redis!: boolean;
}
export class ReadinessDto {
  @ApiProperty({ type: String, enum: ["ok", "unavailable"] })
  status!: "ok" | "unavailable";
  @ApiProperty({ type: DependenciesDto })
  dependencies!: DependenciesDto;
}
@Public()
@ApiTags("Health")
@Controller({ path: "health", version: "1" })
export class HealthController {
  constructor(
    @Inject(Database)
    private readonly db: Database,
    @Inject(Jobs)
    private readonly jobs: Jobs,
  ) {}
  @Get("live")
  live() {
    return { status: "ok" };
  }
  @Get("ready")
  @ApiOkResponse({ type: ReadinessDto })
  @ApiServiceUnavailableResponse({ type: ReadinessDto })
  async ready(): Promise<ReadinessDto> {
    const checks = await Promise.allSettled([
      this.db.$queryRaw`SELECT 1`,
      this.jobs.redis.ping(),
    ]);
    const dependencies = {
      postgres: checks[0]?.status === "fulfilled",
      redis: checks[1]?.status === "fulfilled",
    };
    const result: ReadinessDto = {
      status:
        dependencies.postgres && dependencies.redis ? "ok" : "unavailable",
      dependencies,
    };
    if (result.status === "unavailable")
      throw new ServiceUnavailableException(result);
    return result;
  }
}
