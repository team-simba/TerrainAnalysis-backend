// Run only on the connected build machine, with Node 22+ and Docker.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const frontend = resolve(root, "../TerrainAnalysis-frontend");
const output = join(root, "deployment/dist/TerrainAnalysis");
const app = "terrain-local/app:offline";
const mongo = "terrain-local/mongo:8.0.40";
const source = "mongo@sha256:72a51205e88be11dd16c77a37b9a491ee9b5a0432dccb1968d2e020b8a360412";
const docker = (...args) => execFileSync("docker", args, { stdio: "inherit" });
const readJSON = async file => JSON.parse(await readFile(file, "utf8"));

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function stageMap(context) {
  const area = join(root, "seed/area.json");
  const id = (await readJSON(area)).dataset_id;
  const folder = join("seed/datasets", id);
  const metadata = join(folder, "dataset.json");
  const dataset = await readJSON(join(root, metadata));
  await cp(area, join(context, "seed/area.json"));
  await cp(join(root, metadata), join(context, metadata));
  for (const kind of ["elevation", "imagery"]) {
    const file = dataset[kind];
    const local = join(root, folder, file);
    const staged = join(context, folder, file);
    if (await access(local).then(() => true, () => false)) {
      await cp(local, staged);
    } else {
      console.log("Downloading verified build input:", file);
      const url = "https://github.com/team-simba/TerrainAnalysis-backend/releases/download/maps-cog1-2026-09/";
      const response = await fetch(url + file);
      if (!response.ok) throw new Error(file + ": HTTP " + response.status);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(staged));
    }
    if (await sha256(staged) !== dataset.optimized.files[kind].sha256) {
      throw new Error("Map checksum mismatch: " + file);
    }
  }
}

const tmp = await mkdtemp(join(tmpdir(), "terrain-docker-"));
try {
  const context = join(tmp, "context");
  // Keep development settings, Git history, Windows binaries and user data out of the build context.
  const common = ["src", "package.json", "package-lock.json", "tsconfig.json"];
  for (const file of [...common, "tsconfig.build.json"]) {
    await cp(join(root, file), join(context, "backend", file), { recursive: true });
  }
  for (const file of [...common, "public", "index.html", "vite.config.ts"]) {
    await cp(join(frontend, file), join(context, "frontend", file), { recursive: true });
  }
  await cp(join(root, "deployment/Dockerfile"), join(context, "Dockerfile"));
  await stageMap(context);
  docker("build", "--platform", "linux/amd64", "-t", app, context);
  docker("pull", "--platform", "linux/amd64", source);
  docker("tag", source, mongo);
  const tar = join(tmp, "images.tar");
  docker("save", "-o", tar, app, mongo);
  const bundle = join(tmp, "bundle");
  await cp(join(root, "deployment/usb"), bundle, { recursive: true });
  const archive = join(bundle, "images.tar.gz");
  await pipeline(createReadStream(tar), createGzip({ level: 1 }), createWriteStream(archive));
  await writeFile(join(bundle, "SHA256SUMS"), (await sha256(archive)) + "  images.tar.gz\n");
  await mkdir(output, { recursive: true });
  await cp(bundle, output, { recursive: true });
  console.log("USB folder:", output);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
