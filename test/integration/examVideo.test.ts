/** Intro video of an exam: instructor adds / replaces / removes it; trainees stream it (with range requests). */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { dirs } from "../../src/config.js";
import { makeClient, type Client } from "../helpers.js";
import { bytes, uploadFile } from "./mediaHelpers.js";

const H = "X-Admin-Token";
// content is not inspected, only stored / served
const VIDEO = Buffer.concat([Buffer.from("\x00\x00\x00\x18ftypmp42", "latin1"),
  Buffer.from(Array.from({ length: 40 }, () => Array.from({ length: 256 }, (_, i) => i)).flat())]);

async function _exam(c: Client) {
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  return (await c.get("/api/v1/exercises").query({ simulation_area_id: area.id })).body[0];
}

it("upload, stream, replace, delete", async () => {
  const c = await makeClient();
  const ex = await _exam(c);
  expect(ex.intro_video).toBeNull();
  const url = `/api/v1/admin/exercises/${ex.id}/intro-video`;
  let r = await uploadFile(c, url, "פתיחה.mp4", VIDEO, "video/mp4");
  expect(r.status, r.text).toBe(200);
  expect(r.body).toEqual({ name: "פתיחה.mp4", content_type: "video/mp4", size: VIDEO.length });
  expect((await c.get(`/api/v1/exercises/${ex.id}`)).body.intro_video.name).toBe("פתיחה.mp4");

  // trainees (no admin token) can watch it, including seeking (range requests)
  const token = c.headers[H];
  delete c.headers[H];
  const full = await bytes(c.get(`/api/v1/exercises/${ex.id}/intro-video`));
  expect(full.status).toBe(200);
  expect(Buffer.compare(full.body, VIDEO)).toBe(0);
  expect(full.headers["content-type"]).toBe("video/mp4");
  const part = await bytes(c.get(`/api/v1/exercises/${ex.id}/intro-video`).set("Range", "bytes=10-19"));
  expect(part.status).toBe(206);
  expect(Buffer.compare(part.body, VIDEO.subarray(10, 20))).toBe(0);
  expect((await uploadFile(c, url, "x.mp4", VIDEO, "video/mp4")).status).toBe(401); // instructor only
  c.headers[H] = token;

  // replacing removes the old file; unsupported types are refused
  await uploadFile(c, url, "שני.webm", Buffer.from("webm-bytes"), "video/webm");
  const files = fs.readdirSync(dirs.media());
  expect(files.length).toBe(1);
  expect(path.extname(files[0])).toBe(".webm");
  r = await uploadFile(c, url, "x.exe", Buffer.from("MZ"), "application/octet-stream");
  expect(r.status).toBe(400);

  expect((await c.delete(url)).status).toBe(204);
  expect(fs.readdirSync(dirs.media())).toEqual([]);
  expect((await c.get(`/api/v1/exercises/${ex.id}/intro-video`)).status).toBe(404);
});
