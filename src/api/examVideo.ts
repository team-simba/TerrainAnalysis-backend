/**
 * Intro video of an exam: the instructor adds a video file, trainees see it when they start the exam
 * (port of `api/exam_video.py`).
 *
 * The file is stored locally in `<data>/media` (never sent anywhere); the exercise row keeps its name, type and size.
 * Served with HTTP range support so the browser can seek.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { dirs, getSettings } from "../config.js";
import type { ExerciseDoc } from "../db/models.js";
import { get, upd } from "../db/mongo.js";
import { ApiError, h } from "../http/errors.js";
import { requireAdmin } from "./common.js";

export const router = Router();

export const VIDEO_TYPES: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "video/ogg",
};

async function exercise(exerciseId: string): Promise<ExerciseDoc> {
  const e = await get("exercises", exerciseId);
  if (e === null) throw new ApiError(404, "exercise_not_found", "המבחן לא נמצא");
  return e;
}

/** A stored media file of `<data>/media` by its file name (never a path outside the folder). */
export function mediaPath(info: Record<string, any> | null | undefined): string | null {
  if (!info || !info.file) return null;
  const media = path.resolve(dirs.media());
  const p = path.resolve(media, path.basename(String(info.file)));
  return path.dirname(p) === media ? p : null;
}

/** Public description of the intro video (no file paths). */
export function videoInfo(e: ExerciseDoc): { name: string; content_type: string; size: number } | null {
  const v = e.intro_video;
  return v ? { name: v.name, content_type: v.content_type, size: v.size } : null;
}

const unlinkQuiet = (p: string | null | undefined) => {
  if (p) fs.rmSync(p, { force: true });
};

export interface UploadedMedia {
  /** stored file (in `<data>/media`) */
  path: string;
  file: string;
  /** the client's file name (base name only) */
  name: string;
  ext: string;
  size: number;
}

const UPLOADED = Symbol("uploadedMedia");

/**
 * Multipart upload of one file (field `file`) straight to `<data>/media/<prefix>-<uuid><ext>`, like the Python
 * handlers that streamed the upload to disk: unsupported type → 400, over the limit → 400 (nothing kept), empty → 400.
 */
export function mediaUpload(opts: {
  prefix: (req: Request) => string;
  defaultName: (req: Request) => string;
  types: (req: Request) => Record<string, string>;
  limit: (req: Request) => number;
  unsupported: () => ApiError;
  tooLarge: (limit: number) => ApiError;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const types = opts.types(req);
    const limit = opts.limit(req);
    const media = dirs.media();
    let seen = false;
    const upload = multer({
      storage: multer.diskStorage({
        destination: (_r, _f, cb) => {
          try {
            fs.mkdirSync(media, { recursive: true });
            cb(null, media);
          } catch (e) {
            cb(e as Error, media);
          }
        },
        filename: (_r, file, cb) => {
          const ext = path.extname(path.basename(file.originalname || opts.defaultName(req))).toLowerCase();
          cb(null, `${opts.prefix(req)}-${randomUUID().replaceAll("-", "")}${ext}`);
        },
      }),
      limits: { fileSize: limit },
      defParamCharset: "utf8",
      fileFilter: (_r, file, cb) => {
        if (file.fieldname !== "file" || seen) return cb(null, false);
        seen = true;
        const ext = path.extname(path.basename(file.originalname || opts.defaultName(req))).toLowerCase();
        if (!(ext in types)) return cb(opts.unsupported());
        cb(null, true);
      },
    } as multer.Options).any();
    upload(req, res, (err?: unknown) => {
      if (!err) {
        const f = ((req.files as Express.Multer.File[] | undefined) ?? []).find((x) => x.fieldname === "file");
        if (!f) {
          return next(new ApiError(422, "validation_error", "בקשה לא תקינה", [
            { loc: ["body", "file"], msg: "Field required", type: "missing" },
          ]));
        }
        if (f.size === 0) {
          unlinkQuiet(f.path);
          return next(new ApiError(400, "empty_file", "הקובץ ריק"));
        }
        const name = path.basename(f.originalname || opts.defaultName(req));
        (req as any)[UPLOADED] = { path: f.path, file: path.basename(f.path), name, ext: path.extname(name).toLowerCase(), size: f.size };
        return next();
      }
      if (err instanceof ApiError) return next(err);
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") return next(opts.tooLarge(limit));
      if (err instanceof multer.MulterError || (err as Error)?.message?.includes("Multipart")) {
        return next(new ApiError(422, "validation_error", "בקשה לא תקינה", String((err as Error).message)));
      }
      next(err);
    });
  };
}

export const uploaded = (req: Request): UploadedMedia => (req as any)[UPLOADED];

/** Sends a stored media file (HTTP range requests supported). */
export function sendMedia(res: Response, file: string, contentType: string, headers: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    res.setHeader("Content-Type", contentType);
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.sendFile(file, { dotfiles: "allow", acceptRanges: true }, (err) => (err && !res.headersSent ? reject(err) : resolve()));
  });
}

/** Middleware: 404 for an unknown exercise before any upload is stored (the Python handler looked it up first). */
const exerciseThenNext = (req: Request, _res: Response, next: NextFunction) => {
  exercise(String(req.params.exercise_id)).then(() => next(), next);
};

router.post(
  "/admin/exercises/:exercise_id/intro-video",
  requireAdmin,
  exerciseThenNext,
  mediaUpload({
    prefix: (req) => `exam-${req.params.exercise_id}`,
    defaultName: () => "video",
    types: () => VIDEO_TYPES,
    limit: () => getSettings().maxVideoBytes,
    unsupported: () => new ApiError(400, "unsupported_video", "סוג קובץ לא נתמך – יש להעלות סרטון MP4, WEBM או OGG"),
    tooLarge: (limit) => new ApiError(400, "file_too_large", `הסרטון גדול מהמותר (${Math.floor(limit / (1 << 20))} MB)`),
  }),
  h(async (req) => {
    const up = uploaded(req);
    let e: ExerciseDoc;
    try {
      e = await exercise(String(req.params.exercise_id));
    } catch (exc) {
      unlinkQuiet(up.path);
      throw exc;
    }
    const old = mediaPath(e.intro_video);
    await upd("exercises", e, { intro_video: { file: up.file, name: up.name, content_type: VIDEO_TYPES[up.ext], size: up.size } });
    if (old && old !== path.resolve(up.path)) unlinkQuiet(old);
    return videoInfo(e);
  }),
);

router.delete(
  "/admin/exercises/:exercise_id/intro-video",
  requireAdmin,
  h(async (req, res) => {
    const e = await exercise(String(req.params.exercise_id));
    const old = mediaPath(e.intro_video);
    await upd("exercises", e, { intro_video: null });
    unlinkQuiet(old);
    res.status(204).end();
  }),
);

router.get(
  "/exercises/:exercise_id/intro-video",
  h(async (req, res) => {
    const e = await exercise(String(req.params.exercise_id));
    const p = mediaPath(e.intro_video);
    if (p === null || !fs.existsSync(p)) throw new ApiError(404, "video_not_found", "לא הוגדר סרטון פתיחה למבחן זה (או שהקובץ חסר)");
    await sendMedia(res, p, e.intro_video!.content_type);
  }),
);
