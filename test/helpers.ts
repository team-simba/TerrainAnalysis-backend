/** Test helpers: a fresh database + data folder per test, and an HTTP client acting as the instructor. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import type { Express } from "express";
import { resetSettings } from "../src/config.js";
import { connect, db } from "../src/db/mongo.js";

/**
 * Empty database and a new data folder (like the Python `data_dir` fixture). Returns the data folder.
 * `seedDir`: a seed folder with the fixed area (default: none).
 */
export async function freshEnv(seedDir?: string): Promise<string> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ta-env-"));
  const data = path.join(base, "data");
  process.env.TA_DATA_DIR = data;
  process.env.TA_WEB_DIST_DIR = path.join(base, "no-dist");
  process.env.TA_SEED_DIR = seedDir ?? path.join(base, "no-seed");
  resetSettings();
  const { closeAllHandles } = await import("../src/services/datasets/registry.js");
  await closeAllHandles();
  await connect();
  await db().dropDatabase();
  const { ensureIndexes } = await import("../src/db/mongo.js");
  await ensureIndexes(db());
  return data;
}

export interface Client {
  app: Express;
  /** headers sent with every request (X-Admin-Token by default; delete it for the trainee view) */
  headers: Record<string, string>;
  get(url: string): request.Test;
  post(url: string, body?: unknown): request.Test;
  put(url: string, body?: unknown): request.Test;
  patch(url: string, body?: unknown): request.Test;
  delete(url: string, body?: unknown): request.Test;
  /** multipart upload of `file` as the form field "file" */
  upload(url: string, file: string, name?: string): request.Test;
}

/** A started app on a fresh environment; acts as the instructor (admin token) unless `admin: false`. */
export async function makeClient(opts: { admin?: boolean; seedDir?: string } = {}): Promise<Client> {
  await freshEnv(opts.seedDir);
  const c = await startApp();
  if (opts.admin !== false) {
    const r = await c.post("/api/v1/admin/auth/setup", { password: "test-pass" });
    c.headers["X-Admin-Token"] = r.body.token;
  }
  return c;
}

/**
 * Start-up + a new app on the CURRENT environment (database and data folder kept) – like starting the program
 * again (the Python tests' `TestClient(create_app())`). No admin token.
 */
export async function startApp(): Promise<Client> {
  resetSettings();
  const { startup } = await import("../src/startup.js");
  const { createApp } = await import("../src/app.js");
  await startup();
  return clientFor(createApp());
}

export function clientFor(app: Express): Client {
  const headers: Record<string, string> = {};
  const withH = (t: request.Test) => {
    for (const [k, v] of Object.entries(headers)) t.set(k, v);
    return t;
  };
  const c: Client = {
    app,
    headers,
    get: (u) => withH(request(app).get(u)),
    post: (u, b) => withH(request(app).post(u)).send(b as object),
    put: (u, b) => withH(request(app).put(u)).send(b as object),
    patch: (u, b) => withH(request(app).patch(u)).send(b as object),
    delete: (u, b) => withH(request(app).delete(u)).send(b as object),
    upload: (u, file, name) => withH(request(app).post(u)).attach("file", file, name ?? path.basename(file)),
  };
  return c;
}

/** The SYNTHETIC fixture workbook (the Python `fixture_xlsx` fixture) in a new temporary folder. */
export async function fixtureXlsx(name = "fixture.xlsx"): Promise<string> {
  const { buildFixtureWorkbook } = await import("../src/services/imports/fixtures.js");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ta-xlsx-")), name);
  await buildFixtureWorkbook(file);
  return file;
}

/** Upload a workbook (POST /imports/upload) and return the response body (asserting 200). */
export async function uploadXlsx(c: Client, file: string): Promise<any> {
  const r = await c.upload("/api/v1/imports/upload", file);
  if (r.status !== 200) throw new Error(`upload failed: ${r.status} ${r.text}`);
  return r.body;
}

/** Import options as the Python tests' `opts(token, **kw)`. */
export function importOpts(token: string, kw: Record<string, unknown> = {}): Record<string, unknown> {
  return { token, source_crs: "EPSG:4326", crs_confirmed: true, ...kw };
}

/** Upload + commit the fixture workbook; returns the commit response body. */
export async function importFixture(c: Client): Promise<any> {
  const up = await uploadXlsx(c, await fixtureXlsx("f.xlsx"));
  return (await c.post("/api/v1/imports/commit", importOpts(up.token))).body;
}
