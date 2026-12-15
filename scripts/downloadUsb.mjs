// Connected Windows workstation: fetch the tested release without Docker or an npm install.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const target = resolve(process.argv[2] ?? join(import.meta.dirname, "../../USB"), "TerrainAnalysis");
const files = ["images.tar.gz", "SHA256SUMS", "compose.yaml", "guide.html", "start.cmd", "stop.cmd", "start.sh"];
const url = "https://github.com/team-simba/TerrainAnalysis-backend/releases/latest/download/";
const archive = "TerrainAnalysis-USB-linux-amd64.zip";
const tmp = await mkdtemp(join(tmpdir(), "terrain-usb-"));
async function verify(file, sums) {
  const expected = (await readFile(sums, "utf8")).split(/\s/)[0];
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (expected !== hash.digest("hex")) throw new Error("SHA256 mismatch: " + file);
}
try {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (!entry.isFile() || !files.includes(entry.name)) throw new Error("Use a clean USB destination: " + target);
  }
  for (const file of ["USB-SHA256SUMS.txt", archive]) {
    console.log("Downloading", file);
    execFileSync("curl.exe", ["-fL", "--progress-bar", "--retry", "3", "-o", join(tmp, file), url + file], { stdio: "inherit" });
  }
  await verify(join(tmp, archive), join(tmp, "USB-SHA256SUMS.txt"));
  execFileSync("tar.exe", ["-xf", join(tmp, archive), "-C", tmp, ...files.map(f => "TerrainAnalysis/" + f)]);
  for (const file of files) await copyFile(join(tmp, "TerrainAnalysis", file), join(target, file));
  await verify(join(target, "images.tar.gz"), join(target, "SHA256SUMS"));
  console.log("Ready:", target);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
