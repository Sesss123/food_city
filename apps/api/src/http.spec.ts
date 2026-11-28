import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Controller, Get, Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import request from "supertest";
import { correlation, Errors } from "./http.js";
@Controller("probe")
class ProbeController {
  @Get("failure")
  failure() {
    throw new Error("PRIVATE_DATABASE_PASSWORD");
  }
}
@Module({ controllers: [ProbeController] })
class TestModule {}
describe("HTTP failure boundary", () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    app.use(correlation);
    app.useGlobalFilters(new Errors());
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });
  it("sanitizes unexpected exceptions and returns a correlation ID", async () => {
    const result = await request(app.getHttpServer())
      .get("/probe/failure")
      .set("x-correlation-id", "failure-test");
    expect(result.status).toBe(500);
    expect(result.body).toEqual({
      statusCode: 500,
      code: "INTERNAL_ERROR",
      message: "Service unavailable",
      correlationId: "failure-test",
    });
    expect(result.text).not.toContain("PRIVATE_DATABASE_PASSWORD");
    expect(result.headers["x-correlation-id"]).toBe("failure-test");
  });
  it("replaces untrusted correlation identifiers", async () => {
    const result = await request(app.getHttpServer())
      .get("/probe/failure")
      .set("x-correlation-id", "bad identifier");
    expect(result.headers["x-correlation-id"]).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.headers["cache-control"]).toBe("no-store");
  });
});
