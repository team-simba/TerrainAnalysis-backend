/** JSON-lines logging: stdout, or a file when TA_LOG_FILE is set (the closed-network launcher keeps its window clean). */
import fs from "node:fs";
import path from "node:path";

type Fields = Record<string, unknown>;
let file: fs.WriteStream | null | undefined;

function sink(): fs.WriteStream | null {
  if (file === undefined) {
    const p = process.env.TA_LOG_FILE;
    if (p) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      file = fs.createWriteStream(p, { flags: "a" });
    } else file = null;
  }
  return file;
}

function write(level: string, msg: string, fields?: Fields): void {
  if (process.env.TA_LOG_SILENT === "1") return;
  const line = JSON.stringify({ ts: new Date().toISOString().slice(0, 19), level, msg, ...fields }) + "\n";
  const f = sink();
  if (f) f.write(line);
  else (level === "ERROR" ? process.stderr : process.stdout).write(line);
}

export const log = {
  info: (msg: string, f?: Fields) => write("INFO", msg, f),
  warn: (msg: string, f?: Fields) => write("WARNING", msg, f),
  error: (msg: string, f?: Fields) => write("ERROR", msg, f),
};
