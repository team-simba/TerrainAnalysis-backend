/** Express application: the versioned REST API (`/api/v1`) and, optionally, the built frontend. */
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { getSettings } from "./config.js";
import { ApiError, errorMiddleware } from "./http/errors.js";
import { log } from "./log.js";
import { router as adminRouter } from "./api/admin.js";
import { router as examVideoRouter } from "./api/examVideo.js";
import { router as exercisesRouter } from "./api/exercises.js";
import { router as featuresRouter } from "./api/features.js";
import { router as helpRouter } from "./api/help.js";
import { router as instructorRouter } from "./api/instructor.js";
import { router as layersRouter } from "./api/layers.js";
import { router as importsRouter } from "./api/imports.js";
import { router as mainRouter } from "./api/routes.js";

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

function cors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin && (LOCAL_ORIGIN.test(origin) || getSettings().corsOrigins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "X-Surround-Bounds");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] ?? "*");
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(200).end();
      return;
    }
  }
  next();
}

function accessLog(req: Request, res: Response, next: NextFunction): void {
  const start = performance.now();
  res.on("finish", () => {
    if (!req.path.startsWith("/api/v1/datasets/") || res.statusCode >= 400) {
      log.info(`${req.method} ${req.path}`, { status: res.statusCode, ms: Math.round((performance.now() - start) * 10) / 10 });
    }
  });
  next();
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.set("etag", false);
  app.use(cors);
  app.use(accessLog);
  app.use(express.json({ limit: "64mb" }));

  for (const r of [mainRouter, importsRouter, featuresRouter, exercisesRouter, adminRouter, instructorRouter, layersRouter,
    examVideoRouter, helpRouter]) {
    app.use("/api/v1", r);
  }
  // unknown API paths fail loudly – never come back as the web page
  app.use(/^\/api(\/.*)?$/, (req, _res, next) => next(new ApiError(404, "not_found", `נתיב API לא קיים: ${req.path}`)));

  // optional: the built frontend from the same origin (closed network: one address for everything)
  const dist = getSettings().webDistDir;
  if (dist && fs.existsSync(path.join(dist, "index.html"))) {
    // Vite assets carry a content hash in their name: cache forever; everything else revalidates
    app.use("/assets", express.static(path.join(dist, "assets"), { immutable: true, maxAge: "365d", index: false }));
    app.use(express.static(dist, { index: false, setHeaders: (res) => res.setHeader("Cache-Control", "no-cache") }));
    app.get(/.*/, (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(dist, "index.html"));
    });
  }
  app.use(errorMiddleware);
  return app;
}
