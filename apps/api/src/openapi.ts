import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import { writeFile, mkdir } from "node:fs/promises";
import { AppModule, configure } from "./app.js";
import { readEnvironment } from "./config.js";
export const documentOptions = new DocumentBuilder()
  .setTitle("Retail Platform")
  .setVersion("1.0.0")
  .addCookieAuth("retail_session")
  .build();
if (process.argv[1]?.endsWith("openapi.ts")) {
  const app = await NestFactory.create(AppModule, { logger: false });
  configure(app, readEnvironment());
  await mkdir("../../docs", { recursive: true });
  await writeFile(
    "../../docs/openapi.json",
    JSON.stringify(SwaggerModule.createDocument(app, documentOptions), null, 2),
  );
  await app.close();
}
