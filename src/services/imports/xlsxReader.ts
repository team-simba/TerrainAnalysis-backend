/**
 * XLSX reading with the semantics of openpyxl `load_workbook(path, read_only=True, data_only=True)` +
 * `ws.iter_rows(values_only=True)`, which the import preview was built on.
 *
 * exceljs (used for writing workbooks) changes values on reading (merged cells repeat the anchor value, numbers lose
 * the int/float distinction, the worksheet `<dimension>` is recomputed, …), so the import reads the file itself:
 *
 * * the worksheet size is the `<dimension ref>` of the sheet XML (`max_row` / `max_column`, `null` when missing);
 * * every row is padded with `null` to `max_column`; missing rows are yielded as padded empty rows, rows beyond
 *   `max_row` are not read (openpyxl's read-only iteration);
 * * merged cells are NOT expanded (only the anchor cell has a value);
 * * formulas give their cached value (`<v>`), or `null` without one;
 * * values are returned as the text Python's `str(value)` gives: numbers as int (`"12"`) or float repr (`"1.5"`,
 *   `"1.0"`, `"1e+20"`), booleans `"True"`/`"False"`, error cells (`"#N/A"`), dates with a date number format as
 *   Python datetime / time / timedelta text; strings exactly as stored (whitespace kept).
 */
import fs from "node:fs/promises";
import zlib from "node:zlib";

/** Raised when the file is not a readable workbook; `message` is the text Python's exception gives where known. */
export class XlsxError extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// ZIP (stored / deflated entries, central directory, zip64 sizes)
// ---------------------------------------------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  size: number;
  offset: number;
  crc: number;
}

const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

function cp437(buf: Buffer): string {
  let s = "";
  for (const b of buf) s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return s;
}

class ZipArchive {
  private readonly entries = new Map<string, ZipEntry>();
  readonly names: string[] = [];

  constructor(private readonly buf: Buffer) {
    // End of central directory record (zipfile._EndRecData)
    let eocd = -1;
    const minPos = Math.max(0, buf.length - 22 - 0xffff);
    for (let i = buf.length - 22; i >= minPos; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new XlsxError("File is not a zip file");
    let count = buf.readUInt16LE(eocd + 10);
    let cdSize = buf.readUInt32LE(eocd + 12);
    let cdOffset = buf.readUInt32LE(eocd + 16);
    // zip64 end of central directory
    const locator = eocd - 20;
    if (locator >= 0 && buf.readUInt32LE(locator) === 0x07064b50) {
      const rec = Number(buf.readBigUInt64LE(locator + 8));
      if (rec >= 0 && rec + 56 <= buf.length && buf.readUInt32LE(rec) === 0x06064b50) {
        count = Number(buf.readBigUInt64LE(rec + 32));
        cdSize = Number(buf.readBigUInt64LE(rec + 40));
        cdOffset = Number(buf.readBigUInt64LE(rec + 48));
      }
    }
    // archives with data prepended: the central directory sits relative to the end record
    const concat = eocd - cdSize - cdOffset;
    let p = cdOffset + Math.max(0, concat);
    for (let i = 0; i < count; i++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new XlsxError("Bad magic number for central directory");
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      let compSize = buf.readUInt32LE(p + 20);
      let size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      let offset = buf.readUInt32LE(p + 42);
      const rawName = buf.subarray(p + 46, p + 46 + nameLen);
      const name = flags & 0x800 ? rawName.toString("utf8") : cp437(rawName);
      // zip64 extra field
      let e = p + 46 + nameLen;
      const eEnd = e + extraLen;
      while (e + 4 <= eEnd) {
        const id = buf.readUInt16LE(e);
        const len = buf.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (size === 0xffffffff) (size = Number(buf.readBigUInt64LE(q))), (q += 8);
          if (compSize === 0xffffffff) (compSize = Number(buf.readBigUInt64LE(q))), (q += 8);
          if (offset === 0xffffffff) offset = Number(buf.readBigUInt64LE(q));
        }
        e += 4 + len;
      }
      offset += Math.max(0, concat);
      const entry = { name, method, compSize, size, offset, crc };
      this.entries.set(name, entry);
      this.names.push(name);
      p = eEnd + commentLen;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  read(name: string): Buffer {
    const e = this.entries.get(name);
    if (!e) throw new XlsxError(`"There is no item named '${name}' in the archive"`);
    const b = this.buf;
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) throw new XlsxError("Bad magic number for file header");
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    const raw = b.subarray(start, start + e.compSize);
    let data: Buffer;
    if (e.method === 0) data = Buffer.from(raw);
    else if (e.method === 8) {
      try {
        data = zlib.inflateRawSync(raw);
      } catch (exc) {
        throw new XlsxError(`Error -3 while decompressing data: ${(exc as Error).message}`);
      }
    } else throw new XlsxError(`That compression method is not supported`);
    if (typeof zlib.crc32 === "function" && (zlib.crc32(data) >>> 0) !== e.crc >>> 0) {
      throw new XlsxError(`Bad CRC-32 for file '${name}'`);
    }
    return data;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// XML (namespaces, entities, CDATA; ElementTree-like `.text`)
// ---------------------------------------------------------------------------------------------------------------

export interface XmlEl {
  /** `{namespace}local` (ElementTree tag) */
  tag: string;
  /** unprefixed attributes by local name; namespaced ones as `{namespace}local` */
  attrs: Record<string, string>;
  children: XmlEl[];
  /** text before the first child element (ElementTree `.text`), null when there is none */
  text: string | null;
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";

function decodeXmlBytes(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  return new TextDecoder("utf-8").decode(buf); // strips a UTF-8 BOM
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&([^;&]*);/g, (_m, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(parseInt(name.slice(1), 10));
    const v = ENTITIES[name];
    if (v === undefined) throw new XlsxError(`undefined entity &${name};`);
    return v;
  });
}

/** XML end-of-line handling (expat): CR LF and lone CR become LF. */
const normEol = (s: string) => (s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s);

function parseXml(buf: Buffer): XmlEl {
  const src = decodeXmlBytes(buf);
  const n = src.length;
  let i = 0;
  const root: XmlEl = { tag: "", attrs: {}, children: [], text: null };
  const stack: { el: XmlEl; ns: Map<string, string>; rawName: string }[] = [
    { el: root, ns: new Map([["xml", XML_NS]]), rawName: "" },
  ];
  const addText = (t: string) => {
    const top = stack[stack.length - 1].el;
    if (top === root) return;
    if (top.children.length === 0) top.text = (top.text ?? "") + t;
  };
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      addText(decodeEntities(normEol(src.slice(i))));
      break;
    }
    if (lt > i) addText(decodeEntities(normEol(src.slice(i, lt))));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      if (end < 0) throw new XlsxError("unclosed comment");
      i = end + 3;
    } else if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      if (end < 0) throw new XlsxError("unclosed CDATA section");
      addText(normEol(src.slice(lt + 9, end)));
      i = end + 3;
    } else if (src.startsWith("<?", lt)) {
      const end = src.indexOf("?>", lt + 2);
      if (end < 0) throw new XlsxError("unclosed processing instruction");
      i = end + 2;
    } else if (src.startsWith("<!", lt)) {
      // DOCTYPE (possibly with an internal subset)
      let depth = 0;
      let j = lt + 2;
      for (; j < n; j++) {
        const c = src[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[lt + 1] === "/") {
      const end = src.indexOf(">", lt);
      if (end < 0) throw new XlsxError("unclosed token");
      const name = src.slice(lt + 2, end).trim();
      const top = stack.pop();
      if (!top || top.el === root || top.rawName !== name) throw new XlsxError("mismatched tag");
      i = end + 1;
    } else {
      // start tag: name, attributes, optional "/"
      let j = lt + 1;
      while (j < n && !/[\s/>]/.test(src[j])) j++;
      const rawName = src.slice(lt + 1, j);
      const rawAttrs: [string, string][] = [];
      let selfClosing = false;
      for (;;) {
        while (j < n && /\s/.test(src[j])) j++;
        if (j >= n) throw new XlsxError("unclosed token");
        if (src[j] === ">") {
          j++;
          break;
        }
        if (src[j] === "/" && src[j + 1] === ">") {
          selfClosing = true;
          j += 2;
          break;
        }
        const eq = src.indexOf("=", j);
        if (eq < 0) throw new XlsxError("not well-formed (invalid token)");
        const aName = src.slice(j, eq).trim();
        let k = eq + 1;
        while (k < n && /\s/.test(src[k])) k++;
        const quote = src[k];
        if (quote !== '"' && quote !== "'") throw new XlsxError("not well-formed (invalid token)");
        const close = src.indexOf(quote, k + 1);
        if (close < 0) throw new XlsxError("unclosed token");
        // attribute-value normalization: literal whitespace characters become spaces
        rawAttrs.push([aName, decodeEntities(src.slice(k + 1, close).replace(/\r\n|[\t\n\r]/g, " "))]);
        j = close + 1;
      }
      const parentNs = stack[stack.length - 1].ns;
      let ns = parentNs;
      for (const [k, v] of rawAttrs) {
        if (k === "xmlns" || k.startsWith("xmlns:")) {
          if (ns === parentNs) ns = new Map(parentNs);
          ns.set(k === "xmlns" ? "" : k.slice(6), v);
        }
      }
      const resolve = (qname: string, isAttr: boolean): string => {
        const c = qname.indexOf(":");
        if (c < 0) {
          if (isAttr) return qname;
          const d = ns.get("") ?? "";
          return d ? `{${d}}${qname}` : qname;
        }
        const uri = ns.get(qname.slice(0, c));
        if (uri === undefined) throw new XlsxError(`unbound prefix`);
        return `{${uri}}${qname.slice(c + 1)}`;
      };
      const attrs: Record<string, string> = {};
      for (const [k, v] of rawAttrs) {
        if (k === "xmlns" || k.startsWith("xmlns:")) continue;
        attrs[resolve(k, true)] = v;
      }
      const el: XmlEl = { tag: resolve(rawName, false), attrs, children: [], text: null };
      const parent = stack[stack.length - 1].el;
      parent.children.push(el);
      if (!selfClosing) stack.push({ el, ns, rawName });
      i = j;
    }
  }
  if (stack.length !== 1 || root.children.length === 0) throw new XlsxError("no element found");
  return root.children[0];
}

const child = (el: XmlEl, tag: string) => el.children.find((c) => c.tag === tag);
const childrenOf = (el: XmlEl, tag: string) => el.children.filter((c) => c.tag === tag);

// ---------------------------------------------------------------------------------------------------------------
// Python text of values
// ---------------------------------------------------------------------------------------------------------------

/** Python `repr(float)` / `str(float)`. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, expStr] = x.toExponential().split("e"); // shortest round-trip digits
  const exp = Number(expStr);
  const neg = mant.startsWith("-");
  const digits = mant.replace("-", "").replace(".", "");
  const sign = neg ? "-" : "";
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  if (digits.length <= exp + 1) return `${sign}${digits}${"0".repeat(exp + 1 - digits.length)}.0`;
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

/** openpyxl `_cast_number`, then `str()`. */
function castNumberText(value: string): string {
  if (value.includes(".") || value.includes("E") || value.includes("e")) {
    const f = Number(value.trim());
    if (Number.isNaN(f) && !/nan/i.test(value)) return value;
    return pyFloatRepr(f);
  }
  try {
    return BigInt(value.trim().replace(/^\+/, "")).toString();
  } catch {
    return value;
  }
}

/** openpyxl `_cast_number` as a number (for date conversion). */
function castNumber(value: string): number {
  return Number(value.trim());
}

const pad = (v: number, w = 2) => String(v).padStart(w, "0");

/** Python round() of a float to an integer (half to even). */
function roundHalfEven(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function pyTimeText(ms: number): string {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const us = (ms % 1000) * 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)}${us ? `.${pad(us, 6)}` : ""}`;
}

function pyDatetimeText(epochMs: number): string | null {
  const d = new Date(epochMs);
  const y = d.getUTCFullYear();
  if (!Number.isFinite(epochMs) || y < 1 || y > 9999) return null;
  const us = d.getUTCMilliseconds() * 1000;
  return (
    `${pad(y, 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${us ? `.${pad(us, 6)}` : ""}`
  );
}

/** Python `str(timedelta)` for a number of microseconds. */
function pyTimedeltaText(totalUs: number): string {
  const dayUs = 86400e6;
  const days = Math.floor(totalUs / dayUs);
  let rest = totalUs - days * dayUs;
  const secs = Math.floor(rest / 1e6);
  rest -= secs * 1e6;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  let out = `${h}:${pad(m)}:${pad(s)}`;
  if (rest) out += `.${pad(Math.round(rest), 6)}`;
  if (days) out = `${days} day${Math.abs(days) !== 1 ? "s" : ""}, ${out}`;
  return out;
}

const WINDOWS_EPOCH = Date.UTC(1899, 11, 30);
const MAC_EPOCH = Date.UTC(1904, 0, 1);

/** openpyxl `from_excel` → `str()`; null = out of range (openpyxl then gives "#VALUE!"). */
function fromExcelText(value: number, epoch: number, timedelta: boolean): string | null {
  if (timedelta) {
    let us = Math.round(value * 86400e6);
    if (us % 1e6) us = Math.floor(us / 1e6) * 1e6 + Math.round((us % 1e6) / 1000) * 1000;
    return pyTimedeltaText(us);
  }
  const day = Math.floor(value);
  const fraction = value - day;
  const diffMs = roundHalfEven(fraction * 86400 * 1000);
  if (value >= 0 && value < 1 && diffMs < 86400000) return pyTimeText(diffMs);
  const d = value > 0 && value < 60 && epoch === WINDOWS_EPOCH ? day + 1 : day;
  return pyDatetimeText(epoch + d * 86400000 + diffMs);
}

/** openpyxl `from_ISO8601` → `str()` (cells of type "d"). */
function iso8601Text(value: string): string {
  const m = /^(?:(\d{4})-(\d{2})-(\d{2}))?T?(?:(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?Z?$/.exec(value);
  if (!m) return value;
  const [, y, mo, d, h, mi, s, frac] = m;
  const us = frac ? Number(frac.padEnd(6, "0")) : 0;
  const time = h !== undefined ? `${h}:${mi}:${s ?? "00"}${us ? `.${pad(us, 6)}` : ""}` : "00:00:00";
  if (y === undefined) return time;
  return `${y}-${mo}-${d} ${time}`;
}

// ---------------------------------------------------------------------------------------------------------------
// number formats (openpyxl styles.numbers)
// ---------------------------------------------------------------------------------------------------------------

const BUILTIN_FORMATS: Record<number, string> = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: '"$"#,##0_);("$"#,##0)',
  6: '"$"#,##0_);[Red]("$"#,##0)', 7: '"$"#,##0.00_);("$"#,##0.00)', 8: '"$"#,##0.00_);[Red]("$"#,##0.00)',
  9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??", 14: "mm-dd-yy", 15: "d-mmm-yy", 16: "d-mmm",
  17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "m/d/yy h:mm",
  37: "#,##0_);(#,##0)", 38: "#,##0_);[Red](#,##0)", 39: "#,##0.00_);(#,##0.00)", 40: "#,##0.00_);[Red](#,##0.00)",
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)', 42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_)_("$"* \\(#,##0.00\\)_("$"* "-"??_)_(@_)', 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0",
  48: "##0.0E+0", 49: "@",
};

const STRIP_RE = /".*?"|\[(?!hh?\]|mm?\]|ss?\])[^\]]*\]/g;
const TIMEDELTA_RE = /\[hh?\](:mm(:ss(\.0*)?)?)?|\[mm?\](:ss(\.0*)?)?|\[ss?\](\.0*)?/i;

function isDateFormat(fmt: string | undefined): boolean {
  if (fmt === undefined) return false;
  const first = fmt.split(";")[0].replace(STRIP_RE, "");
  return /(?<![_\\])[dmhysDMHYS]/.test(first);
}

function isTimedeltaFormat(fmt: string | undefined): boolean {
  if (fmt === undefined) return false;
  return TIMEDELTA_RE.test(fmt.split(";")[0]);
}

// ---------------------------------------------------------------------------------------------------------------
// workbook
// ---------------------------------------------------------------------------------------------------------------

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const T = (local: string) => `{${MAIN_NS}}${local}`;

const XLSX_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const XLSM_CT = "application/vnd.ms-excel.sheet.macroEnabled.main+xml";
const XLTX_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml";
const XLTM_CT = "application/vnd.ms-excel.template.macroEnabled.main+xml";
const SHARED_STRINGS_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml";

/** posixpath.normpath */
function normpath(p: string): string {
  const abs = p.startsWith("/");
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
      continue;
    }
    out.push(part);
  }
  const s = (abs ? "/" : "") + out.join("/");
  return s || ".";
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

function relsPath(part: string): string {
  const i = part.lastIndexOf("/");
  const folder = i < 0 ? "" : part.slice(0, i);
  const obj = part.slice(i + 1);
  return (folder ? `${folder}/` : "") + `_rels/${obj}.rels`;
}

interface Rel {
  id: string;
  type: string;
  target: string;
}

function readRels(zip: ZipArchive, file: string): Rel[] {
  const root = parseXml(zip.read(file));
  const parent = dirname(dirname(file));
  const out: Rel[] = [];
  for (const r of childrenOf(root, `{${PKG_REL_NS}}Relationship`)) {
    let target = r.attrs.Target ?? "";
    if (r.attrs.TargetMode !== "External") {
      target = target.startsWith("/") ? target.slice(1) : normpath(parent ? `${parent}/${target}` : target);
    }
    out.push({ id: r.attrs.Id ?? "", type: r.attrs.Type ?? "", target });
  }
  return out;
}

/** Shared string / inline string text (openpyxl `Text.content`): `<t>` plus the `<t>` of every rich-text run. */
function textContent(el: XmlEl): string {
  let s = child(el, T("t"))?.text ?? "";
  for (const r of childrenOf(el, T("r"))) s += child(r, T("t"))?.text ?? "";
  return s;
}

const COL_RE = /^[A-Z]{1,3}$/;

/** openpyxl `column_index_from_string` (1-based; A..ZZZ). */
export function columnIndexFromString(col: string): number {
  if (!COL_RE.test(col)) throw new XlsxError(`${col} is not a valid column name`);
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

const ABSOLUTE_RE = /^[$]?([A-Za-z]{1,3})?[$]?(\d+)?(:[$]?([A-Za-z]{1,3})?[$]?(\d+)?)?$/;

/** openpyxl `range_boundaries` → [min_col, min_row, max_col, max_row]. */
function rangeBoundaries(ref: string): (number | null)[] {
  const msg = `${ref} is not a valid coordinate or range`;
  const m = ABSOLUTE_RE.exec(ref);
  if (!m) throw new XlsxError(msg);
  const [, minCol, minRow, sep, maxColS, maxRowS] = m;
  if (sep) {
    const cols = [minCol, maxColS];
    const rows = [minRow, maxRowS];
    const all = (xs: (string | undefined)[]) => xs.every(Boolean);
    const any = (xs: (string | undefined)[]) => xs.some(Boolean);
    if (!(all([...cols, ...rows]) || (all(cols) && !any(rows)) || (all(rows) && !any(cols)))) throw new XlsxError(msg);
  }
  const c1 = minCol ? columnIndexFromString(minCol.toUpperCase()) : null;
  const r1 = minRow ? parseInt(minRow, 10) : null;
  const c2 = maxColS ? columnIndexFromString(maxColS.toUpperCase()) : c1;
  const r2 = maxRowS ? parseInt(maxRowS, 10) : r1;
  return [c1, r1, c2, r2];
}

export type CellText = string | null;

interface ParsedCell {
  column: number;
  value: CellText;
}

/** One worksheet, read-only (openpyxl `ReadOnlyWorksheet`). */
export class XlsxSheet {
  readonly maxRow: number | null;
  readonly maxColumn: number | null;
  private root: XmlEl | null = null;

  constructor(
    private readonly book: XlsxWorkbook,
    readonly title: string,
    private readonly path: string,
  ) {
    const root = this.xml();
    const dim = child(root, T("dimension"));
    let maxRow: number | null = null;
    let maxCol: number | null = null;
    if (dim) {
      const b = rangeBoundaries(dim.attrs.ref ?? "");
      maxCol = b[2];
      maxRow = b[3];
    }
    this.maxRow = maxRow;
    this.maxColumn = maxCol;
  }

  private xml(): XmlEl {
    if (!this.root) this.root = parseXml(this.book.zip.read(this.path));
    return this.root;
  }

  private parseCell(el: XmlEl, counters: { col: number; row: number }): ParsedCell {
    const dataType = el.attrs.t ?? "n";
    const coordinate = el.attrs.r;
    const styleId = el.attrs.s ? parseInt(el.attrs.s, 10) : 0;
    let value: CellText = null;
    if (dataType !== "inlineStr") value = child(el, T("v"))?.text || null;
    let column: number;
    if (coordinate) {
      let idx = 0;
      while (idx < coordinate.length && !/[0-9]/.test(coordinate[idx])) idx++;
      column = columnIndexFromString(coordinate.slice(0, idx));
      counters.col = column;
    } else {
      counters.col += 1;
      column = counters.col;
    }
    if (value !== null) {
      if (dataType === "n") {
        if (this.book.dateFormats.has(styleId)) {
          const text = fromExcelText(castNumber(value), this.book.epoch, this.book.timedeltaFormats.has(styleId));
          value = text ?? "#VALUE!";
        } else value = castNumberText(value);
      } else if (dataType === "s") {
        const idx = parseInt(value, 10);
        if (!(idx >= 0 && idx < this.book.sharedStrings.length)) throw new XlsxError("list index out of range");
        value = this.book.sharedStrings[idx];
      } else if (dataType === "b") {
        value = parseInt(value, 10) ? "True" : "False";
      } else if (dataType === "d") {
        value = iso8601Text(value);
      }
    } else if (dataType === "inlineStr") {
      const is = child(el, T("is"));
      if (is) value = textContent(is);
    }
    return { column, value };
  }

  /** `ws.iter_rows(values_only=True)` as a list of rows. */
  rows(): CellText[][] {
    const root = this.xml();
    const minCol = 1;
    const maxCol = this.maxColumn;
    const maxRow = this.maxRow;
    const emptyRow: CellText[] = maxCol !== null ? new Array(Math.max(0, maxCol + 1 - minCol)).fill(null) : [];
    const out: CellText[][] = [];
    let counter = 1;
    let idx = 1;
    const counters = { col: 0, row: 0 };
    const sheetData = child(root, T("sheetData"));
    const rowEls: XmlEl[] = [];
    const collect = (el: XmlEl) => {
      for (const c of el.children) {
        if (c.tag === T("row")) rowEls.push(c);
        else collect(c);
      }
    };
    if (sheetData) collect(sheetData);
    let broke = false;
    for (const rowEl of rowEls) {
      const r = rowEl.attrs.r;
      if (r !== undefined) {
        const v = Number(r);
        if (!Number.isInteger(v)) throw new XlsxError(`${r} is not a valid row number`);
        counters.row = v;
      } else counters.row += 1;
      counters.col = 0;
      idx = counters.row;
      const cells = rowEl.children.map((c) => this.parseCell(c, counters));
      if (maxRow !== null && idx > maxRow) {
        broke = true;
        break;
      }
      for (; counter < idx; counter++) out.push([...emptyRow]);
      if (counter <= idx) {
        out.push(this.getRow(cells, minCol, maxCol));
        counter++;
      }
    }
    if (maxRow !== null && broke && maxRow < idx) for (; counter <= maxRow; counter++) out.push([...emptyRow]);
    return out;
  }

  private getRow(cells: ParsedCell[], minCol: number, maxColIn: number | null): CellText[] {
    if (cells.length === 0 && !maxColIn) return [];
    const maxCol = maxColIn || cells[cells.length - 1].column;
    const width = maxCol + 1 - minCol;
    const row: CellText[] = new Array(Math.max(0, width)).fill(null);
    for (const c of cells) {
      if (minCol <= c.column && c.column <= maxCol) row[c.column - minCol] = c.value;
    }
    return row;
  }
}

/** A workbook opened like openpyxl `load_workbook(read_only=True, data_only=True)`. */
export class XlsxWorkbook {
  sharedStrings: string[] = [];
  dateFormats = new Set<number>();
  timedeltaFormats = new Set<number>();
  epoch = WINDOWS_EPOCH;
  /** worksheets in workbook order (chartsheets excluded, like `wb.worksheets`) */
  worksheets: XlsxSheet[] = [];
  /** every sheet name (`wb.sheetnames`) */
  sheetnames: string[] = [];

  constructor(readonly zip: ZipArchive) {}

  get(name: string): XlsxSheet | undefined {
    return this.worksheets.find((w) => w.title === name);
  }

  load(): void {
    const zip = this.zip;
    // manifest
    const ct = parseXml(zip.read("[Content_Types].xml"));
    const overrides = childrenOf(ct, `{${CT_NS}}Override`).map((o) => ({
      part: o.attrs.PartName ?? "",
      type: o.attrs.ContentType ?? "",
    }));
    const defaults = childrenOf(ct, `{${CT_NS}}Default`).map((d) => d.attrs.ContentType ?? "");
    const findCt = (t: string) => overrides.find((o) => o.type === t);
    // shared strings
    const ss = findCt(SHARED_STRINGS_CT);
    if (ss) {
      const root = parseXml(zip.read(ss.part.slice(1)));
      this.sharedStrings = childrenOf(root, T("si")).map((si) => textContent(si).replaceAll("x005F_", ""));
    }
    // workbook part
    let wbPart: string | null = null;
    for (const t of [XLTM_CT, XLTX_CT, XLSM_CT, XLSX_CT]) {
      const o = findCt(t);
      if (o && o.part) {
        wbPart = o.part.slice(1);
        break;
      }
    }
    if (wbPart === null) {
      if ([XLTM_CT, XLTX_CT, XLSM_CT, XLSX_CT].some((t) => defaults.includes(t))) wbPart = "xl/workbook.xml";
      else throw new XlsxError("File contains no valid workbook part");
    }
    const rels = readRels(zip, relsPath(wbPart));
    const wbRoot = parseXml(zip.read(wbPart));
    const pr = child(wbRoot, T("workbookPr"));
    const d1904 = pr?.attrs.date1904;
    if (d1904 === "1" || d1904 === "true") this.epoch = MAC_EPOCH;
    const sheets = child(wbRoot, T("sheets"));
    // stylesheet (date formats)
    if (zip.has("xl/styles.xml")) {
      const st = parseXml(zip.read("xl/styles.xml"));
      const custom = new Map<number, string>();
      const numFmts = child(st, T("numFmts"));
      if (numFmts) for (const f of childrenOf(numFmts, T("numFmt"))) custom.set(Number(f.attrs.numFmtId), f.attrs.formatCode ?? "");
      const xfs = child(st, T("cellXfs"));
      (xfs ? childrenOf(xfs, T("xf")) : []).forEach((xf, i) => {
        const id = Number(xf.attrs.numFmtId ?? 0);
        const fmt = custom.has(id) ? custom.get(id) : BUILTIN_FORMATS[id];
        if (isDateFormat(fmt)) this.dateFormats.add(i);
        if (isTimedeltaFormat(fmt)) this.timedeltaFormats.add(i);
      });
    }
    const relById = new Map(rels.map((r) => [r.id, r]));
    for (const s of sheets ? childrenOf(sheets, T("sheet")) : []) {
      const id = s.attrs[`{${REL_NS}}id`];
      if (!id) continue;
      const rel = relById.get(id);
      if (!rel) throw new XlsxError(`'${id}'`);
      const name = s.attrs.name ?? "";
      if (!zip.has(rel.target)) continue;
      this.sheetnames.push(name);
      if (rel.type.includes("chartsheet")) continue;
      this.worksheets.push(new XlsxSheet(this, name, rel.target));
    }
  }
}

/** Open a workbook file; any failure is an `XlsxError` (or the file system error). */
export async function openWorkbook(file: string): Promise<XlsxWorkbook> {
  const buf = await fs.readFile(file);
  try {
    const wb = new XlsxWorkbook(new ZipArchive(buf));
    wb.load();
    return wb;
  } catch (exc) {
    if (exc instanceof XlsxError) throw exc;
    throw new XlsxError(exc instanceof Error ? exc.message : String(exc));
  }
}
