/**
 * Help box ("?" on every screen): contact details and instructions written by the instructor, plus an optional
 * presentation to download and an explanation video (port of `api/help.py`).
 *
 * Text lives in MongoDB (`app_settings` key `help`); the two files are stored locally in `<data>/media` like the
 * exams' intro videos (never sent anywhere) and served from this server.
 */
import fs from "node:fs";
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getSettings } from "../config.js";
import { get, ins, upd } from "../db/mongo.js";
import { ApiError, h } from "../http/errors.js";
import { requireAdmin } from "./common.js";
import { body } from "./exercises.js";
import { VIDEO_TYPES, mediaPath, mediaUpload, sendMedia, uploaded } from "./examVideo.js";

export const router = Router();

export const KEY = "help";
const KINDS = ["presentation", "video"] as const;
type Kind = (typeof KINDS)[number];
export const PRESENTATION_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
};
export const MAX_PRESENTATION_BYTES = 100 * 1024 * 1024;

const HelpIn = z.object({
  title: z.string().max(200).default(""),
  text: z.string().max(20_000).default(""),
  contact: z.string().max(5_000).default(""),
});

type Value = Record<string, any>;

async function readValue(): Promise<Value> {
  const row = await get("app_settings", KEY);
  return row ? (row.value ?? {}) : {};
}

async function writeValue(value: Value): Promise<void> {
  const row = await get("app_settings", KEY);
  if (row === null) await ins("app_settings", { _id: KEY, value });
  else await upd("app_settings", KEY, { value });
}

function out(value: Value) {
  const files: Value = value.files ?? {};
  const info = (kind: string) => {
    const f = files[kind];
    return f ? { name: f.name, content_type: f.content_type, size: f.size } : null;
  };
  return {
    title: value.title ?? "", text: value.text ?? "", contact: value.contact ?? "",
    presentation: info("presentation"), video: info("video"),
  };
}

function kindOf(req: Request): Kind {
  const k = String(req.params.kind);
  if (!(KINDS as readonly string[]).includes(k)) {
    throw new ApiError(422, "validation_error", "בקשה לא תקינה", [
      { loc: ["path", "kind"], msg: "Input should be 'presentation' or 'video'", type: "literal_error" },
    ]);
  }
  return k as Kind;
}

const checkKind = (req: Request, _res: Response, next: NextFunction) => {
  try {
    kindOf(req);
    next();
  } catch (e) {
    next(e);
  }
};

/** Python `urllib.parse.quote(s)` (safe "/"). */
function pyQuote(s: string): string {
  return Array.from(Buffer.from(s, "utf8"))
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[A-Za-z0-9_.~\-/]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

router.get("/help", h(async () => out(await readValue())));

router.put(
  "/admin/help",
  requireAdmin,
  h(async (req) => {
    const b = body(HelpIn, req);
    const value = { ...(await readValue()), title: b.title.trim(), text: b.text.trim(), contact: b.contact.trim() };
    await writeValue(value);
    return out(value);
  }),
);

const typesOf = (kind: Kind) => (kind === "presentation" ? PRESENTATION_TYPES : VIDEO_TYPES);

router.post(
  "/admin/help/files/:kind",
  requireAdmin,
  checkKind,
  mediaUpload({
    prefix: (req) => `help-${req.params.kind}`,
    defaultName: (req) => String(req.params.kind),
    types: (req) => typesOf(kindOf(req)),
    limit: (req) => (kindOf(req) === "presentation" ? MAX_PRESENTATION_BYTES : getSettings().maxVideoBytes),
    unsupported: () => new ApiError(400, "unsupported_file", "סוג קובץ לא נתמך – מצגת: PDF / PPTX / PPT; סרטון: MP4 / WEBM / OGG"),
    tooLarge: (limit) => new ApiError(400, "file_too_large", `הקובץ גדול מהמותר (${Math.floor(limit / (1 << 20))} MB)`),
  }),
  h(async (req) => {
    const kind = kindOf(req);
    const up = uploaded(req);
    const value = await readValue();
    const files: Value = { ...(value.files ?? {}) };
    const old = mediaPath(files[kind]);
    files[kind] = { file: up.file, name: up.name, content_type: typesOf(kind)[up.ext], size: up.size };
    const next = { ...value, files };
    await writeValue(next);
    if (old && old !== path.resolve(up.path)) fs.rmSync(old, { force: true });
    return out(next);
  }),
);

router.delete(
  "/admin/help/files/:kind",
  requireAdmin,
  h(async (req) => {
    const kind = kindOf(req);
    const value = await readValue();
    const files: Value = { ...(value.files ?? {}) };
    const old = mediaPath(files[kind]);
    delete files[kind];
    const next = { ...value, files };
    await writeValue(next);
    if (old) fs.rmSync(old, { force: true });
    return out(next);
  }),
);

router.get(
  "/help/files/:kind",
  h(async (req, res) => {
    const kind = kindOf(req);
    const info = ((await readValue()).files ?? {})[kind];
    const p = mediaPath(info);
    if (p === null || !fs.existsSync(p)) throw new ApiError(404, "help_file_not_found", "הקובץ לא הועלה (או שהוא חסר בשרת)");
    const headers: Record<string, string> = {};
    if (kind === "presentation") headers["Content-Disposition"] = `attachment; filename*=UTF-8''${pyQuote(info.name)}`;
    await sendMedia(res, p, info.content_type, headers);
  }),
);
