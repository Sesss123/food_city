import { InventoryFault } from "./inventory/errors.js";
import {
  Catch,
  HttpException,
  Injectable,
  type ArgumentsHost,
  type ExceptionFilter,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from "@nestjs/common";
import type { Response, Request } from "express";
import { randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import { finalize, tap } from "rxjs";
import { Counter, Histogram, Registry } from "prom-client";
import { logger } from "./logger.js";
import { PosFault } from "./pos/errors.js";
export const registry = new Registry();
const requests = new Counter({
  name: "retail_http_requests_total",
  help: "HTTP requests",
  labelNames: ["method", "route", "status"],
  registers: [registry],
});
const duration = new Histogram({
  name: "retail_http_request_seconds",
  help: "Request duration",
  labelNames: ["method", "route"],
  registers: [registry],
});
export function correlation(req: Request, res: Response, next: () => void) {
  const supplied = req.header("x-correlation-id");
  const id =
    supplied && /^[a-zA-Z0-9-]{1,64}$/.test(supplied) ? supplied : randomUUID();
  res.locals.correlationId = id;
  (req as Request & { correlationId: string }).correlationId = id;
  res.setHeader("x-correlation-id", id);
  res.setHeader("Cache-Control", "no-store");
  next();
}
@Catch()
export class Errors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const status = error instanceof HttpException ? error.getStatus() : 500;
    if (error instanceof HttpException && status === 503) {
      res.status(status).json(error.getResponse());
      return;
    }
    const correlationId = res.locals.correlationId as string;
    if (error instanceof PosFault || error instanceof InventoryFault) {
      logger.warn(
        { code: error.code, correlationId },
        "Checkout operation denied",
      );
      res.status(status).json({
        statusCode: status,
        code: error.code,
        message: error.message,
        correlationId,
      });
      return;
    }
    if ([401, 403, 404, 429].includes(status))
      logger.warn(
        { code: "SECURITY_REQUEST_DENIED", statusCode: status, correlationId },
        "Security request denied",
      );
    if (status >= 500)
      logger.error(
        {
          code: "REQUEST_FAILED",
          correlationId,
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage:
            error instanceof Error
              ? error.message.replaceAll(/[A-Za-z0-9_./:@-]{20,}/g, "[redacted]")
              : "unknown",
        },
        "Request failed",
      );
    res.status(status).json({
      statusCode: status,
      code: status === 500 ? "INTERNAL_ERROR" : "HTTP_" + status,
      message:
        status >= 500
          ? "Service unavailable"
          : status === 400
            ? "Invalid request"
            : status === 401
              ? "Authentication required"
              : status === 403
                ? "Access denied"
                : "Request rejected",
      correlationId,
    });
  }
}
@Injectable()
export class HttpMetrics implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    const route =
      (req.route as { path?: string } | undefined)?.path ?? "unmatched";
    const stop = duration.startTimer();
    const span = trace.getTracer("retail-api").startSpan("http.request");
    let failureStatus: number | undefined;
    return next.handle().pipe(
      tap({
        error: (error: unknown) => {
          failureStatus =
            error instanceof HttpException ? error.getStatus() : 500;
        },
      }),
      finalize(() => {
        const statusCode = failureStatus ?? res.statusCode;
        stop({ method: req.method, route });
        requests.inc({ method: req.method, route, status: String(statusCode) });
        span.setAttributes({
          "http.request.method": req.method,
          "http.route": route,
          "http.response.status_code": statusCode,
        });
        span.end();
        logger.info(
          {
            method: req.method,
            route,
            statusCode,
            correlationId: res.locals.correlationId,
          },
          "HTTP request",
        );
      }),
    );
  }
}
