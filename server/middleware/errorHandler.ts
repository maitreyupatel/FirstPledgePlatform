/**
 * Final error handler (2026-12 hardening). Client errors (4xx from
 * body-parser, Express param decoding, http-errors) keep their status and get
 * a short JSON body; everything else is a 500 whose message is never sent
 * outside development.
 */
import type { ErrorRequestHandler } from "express";
import { STATUS_CODES } from "node:http";

const BODY_ERROR_MESSAGES: Record<string, string> = {
  "entity.parse.failed": "Malformed JSON body",
  "entity.too.large": "Request body too large",
  "encoding.unsupported": "Unsupported Content-Encoding",
  "charset.unsupported": "Unsupported charset",
  "request.aborted": "Request aborted",
  "request.size.invalid": "Request size did not match Content-Length",
};

export function clientErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: unknown; statusCode?: unknown };
  const status = Number(e.status !== undefined ? e.status : e.statusCode);
  return Number.isInteger(status) && status >= 400 && status < 500 ? status : undefined;
}

export const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = clientErrorStatus(err);
  if (status !== undefined) {
    const type = typeof err.type === "string" ? (err.type as string) : undefined;
    // The caller's fault: one short line, no stack, never the body.
    console.warn(`client error ${status}${type ? " " + type : ""} on ${req.method} ${req.path}`);
    res.status(status).json({
      error: (type && BODY_ERROR_MESSAGES[type]) || STATUS_CODES[status] || "Bad Request",
      ...(type ? { code: type } : {}),
    });
    return;
  }
  console.error("Unhandled error:", err);
  const dev = process.env.NODE_ENV === "development";
  res.status(500).json({
    error: "Internal server error",
    ...(dev && err instanceof Error ? { message: err.message, stack: err.stack } : {}),
  });
};
