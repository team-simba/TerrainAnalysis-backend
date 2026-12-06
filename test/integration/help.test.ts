/** Help box: the instructor writes the text and uploads a presentation / video; everyone reads and downloads. */
import { expect, it } from "vitest";
import { makeClient } from "../helpers.js";
import { bytes, uploadFile } from "./mediaHelpers.js";

const H = "X-Admin-Token";

it("help text and files", async () => {
  const c = await makeClient();
  expect((await c.get("/api/v1/help")).body).toEqual({ title: "", text: "", contact: "", presentation: null, video: null });
  let r = await c.put("/api/v1/admin/help", { title: "עזרה", text: "  הסבר  ", contact: "טל' 03-0000000" });
  expect(r.status === 200 && r.body.text === "הסבר").toBe(true);

  const pdf = Buffer.from("%PDF-1.4 test");
  r = await uploadFile(c, "/api/v1/admin/help/files/presentation", "מצגת הסבר.pdf", pdf, "application/pdf");
  expect(r.status, r.text).toBe(200);
  expect(r.body.presentation.name).toBe("מצגת הסבר.pdf");
  expect((await uploadFile(c, "/api/v1/admin/help/files/presentation", "x.exe", Buffer.from("MZ"), "application/octet-stream")).status).toBe(400);
  expect((await uploadFile(c, "/api/v1/admin/help/files/video", "v.mp4", Buffer.alloc(0), "video/mp4")).status).toBe(400);
  expect((await uploadFile(c, "/api/v1/admin/help/files/other", "v.mp4", Buffer.from("1"), "video/mp4")).status).toBe(422);
  r = await uploadFile(c, "/api/v1/admin/help/files/video", "v.mp4", Buffer.from([0, 1, ...Buffer.from("video")]), "video/mp4");
  expect(r.body.video.size).toBe(7);

  const token = c.headers[H]; // anyone (no instructor) reads and downloads, but cannot change
  delete c.headers[H];
  try {
    const h = (await c.get("/api/v1/help")).body;
    expect(h.contact === "טל' 03-0000000" && h.presentation.size === pdf.length).toBe(true);
    const d = await bytes(c.get("/api/v1/help/files/presentation"));
    expect(d.status).toBe(200);
    expect(Buffer.compare(d.body, pdf)).toBe(0);
    expect(d.headers["content-disposition"]).toContain("attachment");
    expect(Buffer.compare((await bytes(c.get("/api/v1/help/files/video"))).body, Buffer.from([0, 1, ...Buffer.from("video")]))).toBe(0);
    expect((await c.put("/api/v1/admin/help", { text: "x" })).status).toBe(401);
    expect((await c.delete("/api/v1/admin/help/files/video")).status).toBe(401);
  } finally {
    c.headers[H] = token;
  }
  expect((await c.delete("/api/v1/admin/help/files/video")).body.video).toBeNull();
  expect((await c.get("/api/v1/help/files/video")).status).toBe(404);
  expect((await c.get("/api/v1/help")).body.text).toBe("הסבר"); // files and text are independent
});
