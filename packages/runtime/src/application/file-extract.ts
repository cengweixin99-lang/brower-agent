import { extname } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { MAX_EXTRACTED_TEXT_CHARS } from "@pba/contracts/workbench";

const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_PDF_STREAMS = 512;

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".mts": "text/typescript; charset=utf-8",
  ".cts": "text/typescript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".scss": "text/x-scss; charset=utf-8",
  ".sql": "application/sql; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".toml": "application/toml; charset=utf-8",
  ".ini": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".css",
  ".scss",
  ".sql",
  ".sh",
  ".bash",
  ".zsh",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".log",
  ".svg",
  ".java",
  ".go",
  ".rs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".rb",
  ".php",
  ".swift",
  ".kt",
]);

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/csv",
  "image/svg+xml",
]);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".ico"]);

export function guessMimeType(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function normalizeMime(mimeType: string): string {
  return (mimeType.split(";")[0] ?? "").trim().toLowerCase();
}

function boundText(raw: string): string {
  const cleaned = stripControlChars(raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")).trim();
  if (cleaned.length <= MAX_EXTRACTED_TEXT_CHARS) return cleaned;
  return cleaned.slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      out += input[i] ?? "";
    }
  }
  return out;
}

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const isHex = entity.startsWith("#x") || entity.startsWith("#X");
        const codePoint = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return "";
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return "";
        }
      }
    }
  });
}

function decompressZipEntry(
  buffer: Buffer,
  method: number,
  dataStart: number,
  compressedSize: number,
): Buffer | null {
  if (dataStart < 0 || compressedSize < 0 || dataStart + compressedSize > buffer.length) return null;
  const slice = buffer.subarray(dataStart, dataStart + compressedSize);
  if (method === 0) {
    if (slice.length > MAX_ZIP_ENTRY_BYTES) return null;
    return slice;
  }
  if (method === 8) {
    try {
      return inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch {
      return null;
    }
  }
  return null;
}

function readZipEntryFromCentralDirectory(buffer: Buffer, targetNames: readonly string[]): Buffer | null {
  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdOffset >= buffer.length || cdEnd > buffer.length) return null;

  const targets = new Set(targetNames.map((n) => n.toLowerCase()));
  let pos = cdOffset;
  while (pos + 46 <= cdEnd) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > cdEnd) break;
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (!targets.has(name.toLowerCase())) continue;
    if (localHeaderOffset + 30 > buffer.length) return null;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) return null;
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    return decompressZipEntry(buffer, method, dataStart, compressedSize);
  }
  return null;
}

function readZipEntryFromLocalHeaders(buffer: Buffer, targetNames: readonly string[]): Buffer | null {
  const targets = new Set(targetNames.map((n) => n.toLowerCase()));
  let pos = 0;
  while (pos + 30 <= buffer.length) {
    if (buffer.readUInt32LE(pos) !== 0x04034b50) break;
    const flags = buffer.readUInt16LE(pos + 6);
    const method = buffer.readUInt16LE(pos + 8);
    const compressedSize = buffer.readUInt32LE(pos + 18);
    const nameLen = buffer.readUInt16LE(pos + 26);
    const extraLen = buffer.readUInt16LE(pos + 28);
    if (pos + 30 + nameLen > buffer.length) break;
    const name = buffer.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
    const dataStart = pos + 30 + nameLen + extraLen;
    if ((flags & 0x08) !== 0 && compressedSize === 0) break;
    if (targets.has(name.toLowerCase())) {
      return decompressZipEntry(buffer, method, dataStart, compressedSize);
    }
    pos = dataStart + compressedSize;
  }
  return null;
}

function extractDocxText(buffer: Buffer): string {
  const docXml =
    readZipEntryFromCentralDirectory(buffer, ["word/document.xml"]) ??
    readZipEntryFromLocalHeaders(buffer, ["word/document.xml"]);
  if (!docXml) return "";
  const xml = docXml.toString("utf8");
  const withBreaks = xml
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<\/w:tr>/gi, "\n")
    .replace(/<w:(?:br|cr)\b[^>]*\/?>/gi, "\n")
    .replace(/<w:tab\b[^>]*\/?>/gi, "\t")
    .replace(/<\/w:tc>/gi, "\t")
    .replace(/<[^>]+>/g, "");
  const decoded = decodeXmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return boundText(decoded);
}

function decodeHexToBytes(hexInput: string): Uint8Array {
  const cleaned = hexInput.replace(/\s+/g, "");
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const out = new Uint8Array(Math.floor(padded.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    out[i] = Number.isNaN(byte) ? 0 : byte;
  }
  return out;
}

function decodeUtf16Be(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const hi = bytes[i] ?? 0;
    const lo = bytes[i + 1] ?? 0;
    out += String.fromCharCode((hi << 8) | lo);
  }
  return out;
}

function decodeUtf16Le(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const lo = bytes[i] ?? 0;
    const hi = bytes[i + 1] ?? 0;
    out += String.fromCharCode((hi << 8) | lo);
  }
  return out;
}

function decodeCMapHexValue(hex: string): string {
  const bytes = decodeHexToBytes(hex);
  if (bytes.length >= 2 && bytes.length % 2 === 0) return decodeUtf16Be(bytes);
  return Buffer.from(bytes).toString("latin1");
}

function parseToUnicodeCMap(streamText: string, map: Map<string, string>): void {
  const bfCharBlocks = streamText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g);
  for (const block of bfCharBlocks) {
    const body = block[1] ?? "";
    for (const pair of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const src = pair[1]?.toUpperCase();
      const dst = pair[2];
      if (src && dst) map.set(src, decodeCMapHexValue(dst));
    }
  }
  const bfRangeBlocks = streamText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g);
  for (const block of bfRangeBlocks) {
    const body = block[1] ?? "";
    for (const range of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const startHex = range[1];
      const endHex = range[2];
      const targetHex = range[3];
      if (!startHex || !endHex || !targetHex) continue;
      const start = Number.parseInt(startHex, 16);
      const end = Number.parseInt(endHex, 16);
      const targetBase = Number.parseInt(targetHex, 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 512) continue;
      for (let code = start; code <= end; code += 1) {
        const srcKey = code.toString(16).toUpperCase().padStart(startHex.length, "0");
        const dstCode = targetBase + (code - start);
        const dstHex = dstCode.toString(16).toUpperCase().padStart(targetHex.length, "0");
        map.set(srcKey, decodeCMapHexValue(dstHex));
      }
    }
  }
}

function decodePdfStringBytes(bytes: Uint8Array, cmap: Map<string, string>): string {
  if (bytes.length === 0) return "";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Be(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeUtf16Le(bytes.subarray(2));
  }
  if (cmap.size > 0) {
    let mapped = "";
    let hits = 0;
    if (bytes.length % 2 === 0) {
      for (let i = 0; i < bytes.length; i += 2) {
        const hex =
          `${(bytes[i] ?? 0).toString(16).padStart(2, "0")}${(bytes[i + 1] ?? 0).toString(16).padStart(2, "0")}`.toUpperCase();
        const ch = cmap.get(hex);
        if (ch !== undefined) {
          mapped += ch;
          hits += 1;
        }
      }
      if (hits > 0 && hits * 2 >= bytes.length / 2) return mapped;
    }
    mapped = "";
    hits = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      const hex = (bytes[i] ?? 0).toString(16).padStart(2, "0").toUpperCase();
      const ch = cmap.get(hex);
      if (ch !== undefined) {
        mapped += ch;
        hits += 1;
      } else {
        mapped += String.fromCharCode(bytes[i] ?? 0);
      }
    }
    if (hits > 0) return mapped;
  }
  const buf = Buffer.from(bytes);
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  return buf.toString("latin1");
}

function parsePdfLiteralString(src: string, startIndex: number): { bytes: Uint8Array; nextIndex: number } {
  const out: number[] = [];
  let i = startIndex + 1;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const ch = src[i] ?? "";
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) break;
      if (next === "n") {
        out.push(0x0a);
        i += 2;
      } else if (next === "r") {
        out.push(0x0d);
        i += 2;
      } else if (next === "t") {
        out.push(0x09);
        i += 2;
      } else if (next === "b") {
        out.push(0x08);
        i += 2;
      } else if (next === "f") {
        out.push(0x0c);
        i += 2;
      } else if (next === "(" || next === ")" || next === "\\") {
        out.push(next.charCodeAt(0));
        i += 2;
      } else if (next === "\r") {
        i += src[i + 2] === "\n" ? 3 : 2;
      } else if (next === "\n") {
        i += 2;
      } else if (next >= "0" && next <= "7") {
        let octal = next;
        let consumed = 2;
        for (let k = 0; k < 2; k += 1) {
          const digit = src[i + consumed];
          if (digit && digit >= "0" && digit <= "7") {
            octal += digit;
            consumed += 1;
          } else {
            break;
          }
        }
        out.push(Number.parseInt(octal, 8) & 0xff);
        i += consumed;
      } else {
        out.push(next.charCodeAt(0) & 0xff);
        i += 2;
      }
      continue;
    }
    if (ch === "(") {
      depth += 1;
      out.push(0x28);
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth > 0) out.push(0x29);
      i += 1;
      continue;
    }
    out.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }
  return { bytes: new Uint8Array(out), nextIndex: i };
}

type PdfOperand =
  | { kind: "string"; bytes: Uint8Array }
  | { kind: "array"; items: ({ kind: "string"; bytes: Uint8Array } | { kind: "number"; value: number })[] }
  | { kind: "number"; value: number };

function extractPdfContentStreamText(streamText: string, cmap: Map<string, string>): string {
  const parts: string[] = [];
  const operands: PdfOperand[] = [];
  let inText = false;
  let i = 0;

  const pushNewline = () => {
    const last = parts.at(-1);
    if (last && !last.endsWith("\n")) parts.push("\n");
  };

  while (i < streamText.length) {
    const ch = streamText[i] ?? "";
    if (ch === "%") {
      const nl = streamText.indexOf("\n", i);
      i = nl < 0 ? streamText.length : nl + 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      const parsed = parsePdfLiteralString(streamText, i);
      operands.push({ kind: "string", bytes: parsed.bytes });
      i = parsed.nextIndex;
      continue;
    }
    if (ch === "<") {
      if (streamText[i + 1] === "<") {
        i += 2;
        continue;
      }
      const close = streamText.indexOf(">", i + 1);
      if (close < 0) break;
      operands.push({ kind: "string", bytes: decodeHexToBytes(streamText.slice(i + 1, close)) });
      i = close + 1;
      continue;
    }
    if (ch === ">") {
      i += streamText[i + 1] === ">" ? 2 : 1;
      continue;
    }
    if (ch === "[") {
      const items: ({ kind: "string"; bytes: Uint8Array } | { kind: "number"; value: number })[] = [];
      i += 1;
      while (i < streamText.length) {
        const inner = streamText[i] ?? "";
        if (inner === "]") {
          i += 1;
          break;
        }
        if (inner === " " || inner === "\t" || inner === "\r" || inner === "\n") {
          i += 1;
          continue;
        }
        if (inner === "(") {
          const parsed = parsePdfLiteralString(streamText, i);
          items.push({ kind: "string", bytes: parsed.bytes });
          i = parsed.nextIndex;
          continue;
        }
        if (inner === "<") {
          const close = streamText.indexOf(">", i + 1);
          if (close < 0) {
            i = streamText.length;
            break;
          }
          items.push({ kind: "string", bytes: decodeHexToBytes(streamText.slice(i + 1, close)) });
          i = close + 1;
          continue;
        }
        const numMatch = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(streamText.slice(i));
        if (numMatch) {
          items.push({ kind: "number", value: Number(numMatch[0]) });
          i += numMatch[0].length;
          continue;
        }
        i += 1;
      }
      operands.push({ kind: "array", items });
      continue;
    }
    if (ch === "/") {
      let end = i + 1;
      while (end < streamText.length && !/[\s/<>()[\]{}%]/.test(streamText[end] ?? "")) end += 1;
      i = end;
      continue;
    }
    const numMatch = /^[+-]?(?:\d+\.?\d*|\.\d+)(?=[\s/<>()[\]{}%]|$)/.exec(streamText.slice(i));
    if (numMatch) {
      operands.push({ kind: "number", value: Number(numMatch[0]) });
      i += numMatch[0].length;
      continue;
    }
    let end = i + 1;
    while (end < streamText.length && !/[\s/<>()[\]{}%]/.test(streamText[end] ?? "")) end += 1;
    const op = streamText.slice(i, end);
    i = end;

    if (op === "BT") {
      inText = true;
      operands.length = 0;
      continue;
    }
    if (op === "ET") {
      if (inText) pushNewline();
      inText = false;
      operands.length = 0;
      continue;
    }
    if (op === "Tj" || op === "'" || op === '"') {
      if (op === "'" || op === '"') pushNewline();
      const last = operands.at(-1);
      if (last?.kind === "string") {
        const decoded = decodePdfStringBytes(last.bytes, cmap);
        if (decoded) parts.push(decoded);
      }
      operands.length = 0;
      continue;
    }
    if (op === "TJ") {
      const last = operands.at(-1);
      if (last?.kind === "array") {
        let segment = "";
        for (const item of last.items) {
          if (item.kind === "string") {
            segment += decodePdfStringBytes(item.bytes, cmap);
          } else if (item.value < -180 && segment.length > 0 && !segment.endsWith(" ")) {
            segment += " ";
          }
        }
        if (segment) parts.push(segment);
      }
      operands.length = 0;
      continue;
    }
    if (op === "T*") {
      if (inText) pushNewline();
      operands.length = 0;
      continue;
    }
    if (op === "Td" || op === "TD") {
      const dy = operands.at(-1);
      if (inText && dy?.kind === "number" && Math.abs(dy.value) > 0.5) pushNewline();
      operands.length = 0;
      continue;
    }
    operands.length = 0;
  }

  return parts.join("");
}

function collectPdfStreams(buffer: Buffer): Buffer[] {
  const latin = buffer.toString("latin1");
  const streams: Buffer[] = [];
  let cursor = 0;
  const streamRegex = /(?:^|[\s>])stream(?:\r\n|\n|\r)/g;

  while (streams.length < MAX_PDF_STREAMS) {
    streamRegex.lastIndex = cursor;
    const match = streamRegex.exec(latin);
    if (!match) break;
    const streamStart = match.index + match[0].length;
    const endstreamIndex = latin.indexOf("endstream", streamStart);
    if (endstreamIndex < 0) break;
    cursor = endstreamIndex + "endstream".length;

    const headerStart = Math.max(0, match.index - 1024);
    const headerSlice = latin.slice(headerStart, match.index);
    const dictStart = headerSlice.lastIndexOf("<<");
    const dict = dictStart >= 0 ? headerSlice.slice(dictStart) : headerSlice;
    if (/\/Subtype\s*\/Image\b/.test(dict)) continue;

    let streamEnd = endstreamIndex;
    while (streamEnd > streamStart && (buffer[streamEnd - 1] === 0x0a || buffer[streamEnd - 1] === 0x0d)) {
      streamEnd -= 1;
    }
    const rawSlice = buffer.subarray(streamStart, streamEnd);
    const isFlate = /\/(?:FlateDecode|Fl)\b/.test(dict);
    const hasOtherFilter = /\/Filter\b/.test(dict) && !isFlate;
    if (hasOtherFilter) continue;

    if (isFlate) {
      let inflated: Buffer | null = null;
      try {
        inflated = inflateSync(rawSlice, { maxOutputLength: MAX_PDF_STREAM_BYTES });
      } catch {
        try {
          inflated = inflateRawSync(rawSlice, { maxOutputLength: MAX_PDF_STREAM_BYTES });
        } catch {
          inflated = null;
        }
      }
      if (inflated) streams.push(inflated);
    } else {
      streams.push(rawSlice);
    }
  }
  return streams;
}

function extractPdfText(buffer: Buffer): string {
  const streams = collectPdfStreams(buffer);
  const cmap = new Map<string, string>();
  const contentStreams: string[] = [];

  for (const stream of streams) {
    const text = stream.toString("latin1");
    if (text.includes("beginbfchar") || text.includes("beginbfrange")) {
      parseToUnicodeCMap(text, cmap);
    } else if (text.includes("Tj") || text.includes("TJ") || text.includes("BT")) {
      contentStreams.push(text);
    }
  }

  const extractedParts: string[] = [];
  for (const content of contentStreams) {
    const piece = extractPdfContentStreamText(content, cmap).trim();
    if (piece) extractedParts.push(piece);
    if (extractedParts.reduce((sum, part) => sum + part.length, 0) >= MAX_EXTRACTED_TEXT_CHARS) break;
  }

  if (extractedParts.length === 0) {
    const fallback = extractPdfContentStreamText(buffer.toString("latin1"), cmap).trim();
    if (fallback) extractedParts.push(fallback);
  }

  const joined = extractedParts
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return boundText(joined);
}

export async function extractFileText(buffer: Buffer, fileName: string, mimeType: string): Promise<string> {
  try {
    const ext = extname(fileName).toLowerCase();
    const mime = normalizeMime(mimeType || guessMimeType(fileName));

    if (IMAGE_EXTENSIONS.has(ext) || (mime.startsWith("image/") && mime !== "image/svg+xml")) {
      return boundText(`[Image attachment: ${fileName}, ${buffer.length} bytes]`);
    }

    if (
      ext === ".docx" ||
      mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ) {
      return extractDocxText(buffer);
    }

    if (ext === ".pdf" || mime === "application/pdf") {
      return extractPdfText(buffer);
    }

    if (TEXT_EXTENSIONS.has(ext) || mime.startsWith("text/") || TEXT_MIME_EXACT.has(mime)) {
      return boundText(buffer.toString("utf8"));
    }

    return "";
  } catch {
    return "";
  }
}
