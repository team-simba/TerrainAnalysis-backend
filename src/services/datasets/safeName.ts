/**
 * File and folder names built from dataset ids and versions (tile cache, surround image).
 *
 * Versions such as `dem-2022-05-09+s2-2026-08-24..2026-09-16+cog1` contain characters (`+`, consecutive dots) that
 * some file systems and copy tools reject (OneDrive/SharePoint, FAT/exFAT drives, zip tools, macOS/SMB shares), so the
 * data folder could not be copied to another computer. Only `A-Z a-z 0-9 _ -` are kept; when anything had to be
 * replaced a short hash of the original is appended, so two different versions never share a folder.
 */
import { createHash } from "node:crypto";

export function safeName(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "_";
  if (safe === value) return value;
  return `${safe}-${createHash("sha1").update(value).digest("hex").slice(0, 8)}`;
}
