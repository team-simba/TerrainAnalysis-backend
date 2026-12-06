/** Multipart uploads and binary downloads for the media tests (intro videos, help files). */
import request from "supertest";
import type { Client } from "../helpers.js";

export function uploadFile(c: Client, url: string, name: string, data: Buffer, contentType: string) {
  const t = request(c.app).post(url);
  for (const [k, v] of Object.entries(c.headers)) t.set(k, v);
  return t.attach("file", data, { filename: name, contentType });
}

/** Response body as bytes. */
export function bytes(t: request.Test) {
  return t.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (ch: Buffer) => chunks.push(ch));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });
}
