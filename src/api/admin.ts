/** Local administration: database backups (file names only – never client paths). */
import { Router } from "express";
import { z } from "zod";
import { ApiError, h, parse } from "../http/errors.js";
import { BackupError, createBackup, listBackups, restoreBackup } from "../services/backup.js";
import { requireAdmin } from "./common.js";

export const router = Router();

const err = (exc: unknown): unknown =>
  exc instanceof BackupError ? new ApiError(exc.code === "backup_not_found" ? 404 : 422, exc.code, exc.message) : exc;

const BackupIn = z.object({ label: z.string().max(40).nullish() }).nullish();

router.get("/admin/backups", requireAdmin, h(() => listBackups()));

router.post(
  "/admin/backups",
  requireAdmin,
  h(async (req, res) => {
    const body = parse(BackupIn, req.body);
    try {
      res.status(201);
      return await createBackup(body?.label ?? null);
    } catch (exc) {
      throw err(exc);
    }
  }),
);

router.post(
  "/admin/backups/:name/restore",
  requireAdmin,
  h(async (req) => {
    try {
      return await restoreBackup(String(req.params.name));
    } catch (exc) {
      throw err(exc);
    }
  }),
);
