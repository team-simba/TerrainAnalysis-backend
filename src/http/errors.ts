/** API errors: every failure answers `{error: {code, message, details}}` (the contract the frontend reads). */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { isWriteConflict } from "../db/mongo.js";
import { log } from "../log.js";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: unknown = null,
  ) {
    super(message);
  }
}

/** Wraps an async route handler so a thrown error reaches the error middleware. */
export function h(fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (out !== undefined && !res.headersSent) res.json(out);
      })
      .catch(next);
  };
}

/** Request body / query validation (zod) – a failure is a 422 "validation_error" as before. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value ?? {});
  if (!r.success) {
    throw new ApiError(
      422,
      "validation_error",
      "בקשה לא תקינה",
      r.error.issues.map((i) => ({ loc: i.path, msg: i.message, type: i.code })),
    );
  }
  return r.data;
}

export function errorMiddleware(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details ?? null } });
    return;
  }
  const e = err as { type?: string; status?: number; message?: string };
  if (e?.type === "entity.parse.failed") {
    res.status(422).json({ error: { code: "validation_error", message: "בקשה לא תקינה", details: e.message ?? null } });
    return;
  }
  if (e?.type === "entity.too.large") {
    res.status(413).json({ error: { code: "too_large", message: "הבקשה גדולה מהמותר", details: null } });
    return;
  }
  // two requests changed the same document at once (transaction write conflict): nothing was saved by this one
  if (isWriteConflict(err)) {
    log.warn("write conflict", { msg: String(err) });
    res.status(409).json({
      error: { code: "write_conflict", message: "השינוי התנגש בשינוי מקביל ולא נשמר – נסו שוב", details: null },
    });
    return;
  }
  log.error("unhandled error", { exc: err instanceof Error ? err.stack : String(err) });
  res.status(500).json({ error: { code: "internal_error", message: "שגיאה פנימית בשרת", details: null } });
}
