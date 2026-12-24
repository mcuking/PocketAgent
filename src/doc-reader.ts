/**
 * 零外部依赖办公文档提取引擎（DocReader）—— P16
 *
 * 在不引入几十 MB 第三方原生/重型依赖的前提下，基于 Node.js 内置 `node:zlib` 与系统能力，
 * 将常见的非纯文本文档统一提取为供 Agent 检索与阅读的结构化文本 / Markdown：
 *  - Word (`.docx`)：纯 TS 解析 ZIP 中央目录 + `word/document.xml` 段落与表格还原；
 *  - Excel (`.xlsx`)：纯 TS 解析 `xl/sharedStrings.xml` + `xl/worksheets/sheet*.xml` 转为 Markdown 表格；
 *  - PowerPoint (`.pptx`)：纯 TS 解析 `ppt/slides/slide*.xml` 按页提取正文；
 *  - PDF (`.pdf`)：macOS 优先调用系统原生 `Quartz.PDFDocument`（完美解码中英文内嵌字体），
 *    跨平台/离线环境自动回退至纯 TS `FlateDecode` + `ToUnicode` CMap 流解析器。
 *
 * 内置基于 `(realPath, mtimeMs, size)` 的 LRU 内存缓存，避免 `vault_search` 反复重解析大文档。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const RICH_DOC_EXTS = new Set([".docx", ".xlsx", ".pptx", ".pdf"]);

export function isRichDocument(filePath: string): boolean {
  return RICH_DOC_EXTS.has(path.extname(filePath).toLowerCase());
}

// ============================================================================
// 1. 极简纯 TypeScript ZIP 解包器（覆盖 Store=0 与 Deflate=8，零外部依赖）
// ============================================================================

export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  // 从尾部向前寻找 End of Central Directory (0x06054b50)
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 ZIP/Office 文档格式（未找到中央目录尾记录）");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;

  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const entryName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith("/") || localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      out.set(entryName, Buffer.from(rawSlice));
    } else if (method === 8) {
      try {
        out.set(entryName, zlib.inflateRawSync(rawSlice));
      } catch {
        // 损坏分片跳过，不阻断整体读取
      }
    }
  }

  return out;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// ============================================================================
// 2. Word (.docx) 提取器
// ============================================================================

export function extractDocxFromBuffer(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const docXml = entries.get("word/document.xml")?.toString("utf8");
  if (!docXml) throw new Error("Word 文档缺少 word/document.xml");

  const withMarkers = docXml
    .replace(/<w:tab\b[^>]*\/>/g, "\x01TAB\x01")
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\x01BR\x01")
    .replace(/<\/w:p>\s*<\/w:tc>/g, "\x01CELL\x01")
    .replace(/<\/w:tc>/g, "\x01CELL\x01")
    .replace(/<\/w:tr>/g, "\x01BR\x01")
    .replace(/<\/w:p>/g, "\x01BR\x01");

  // 仅保留 <w:t> 节点文字与结构分隔符，不受 XML 自身缩进换行干扰
  let result = "";
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|(\x01(?:BR|TAB|CELL)\x01)/g;
  for (const m of withMarkers.matchAll(tokenRe)) {
    if (m[1] !== undefined) {
      result += decodeXmlEntities(m[1]);
    } else if (m[2] === "\x01BR\x01") {
      result += "\n";
    } else if (m[2] === "\x01TAB\x01") {
      result += "\t";
    } else if (m[2] === "\x01CELL\x01") {
      result += " | ";
    }
  }

  return result
    .split("\n")
    .map((line) => line.replace(/\s+\|\s*$/, "").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ============================================================================
// 3. Excel (.xlsx) 提取器
// ============================================================================

function colLettersToIndex(col: string): number {
  let n = 0;
  for (let i = 0; i < col.length; i++) {
    n = n * 26 + (col.charCodeAt(i) - 64);
  }
  return Math.max(0, n - 1);
}

export function extractXlsxFromBuffer(buf: Buffer): string {
  const entries = readZipEntries(buf);

  // 1. 读取共享字符串表 xl/sharedStrings.xml
  const sharedStrings: string[] = [];
  const sstXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  if (sstXml) {
    for (const si of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      let text = "";
      for (const t of si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
        text += decodeXmlEntities(t[1]);
      }
      sharedStrings.push(text);
    }
  }

  // 2. 读取工作表名称（若有）
  const sheetNames: string[] = [];
  const wbXml = entries.get("xl/workbook.xml")?.toString("utf8") ?? "";
  for (const sm of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)) {
    sheetNames.push(decodeXmlEntities(sm[1]));
  }

  // 3. 按序号遍历 xl/worksheets/sheet*.xml
  const sheetFiles = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const sections: string[] = [];
  sheetFiles.forEach((sheetPath, sheetIdx) => {
    const xml = entries.get(sheetPath)?.toString("utf8") ?? "";
    const rows: string[][] = [];
    let maxCols = 0;

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowCells: string[] = [];
      let fallbackCol = 0;
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1];
        const inner = cellMatch[2];
        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : fallbackCol;
        fallbackCol = colIdx + 1;

        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : "";

        let val = "";
        if (cellType === "inlineStr") {
          for (const tm of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
            val += decodeXmlEntities(tm[1]);
          }
        } else {
          const vm = inner.match(/<v>([\s\S]*?)<\/v>/);
          const rawV = vm ? decodeXmlEntities(vm[1].trim()) : "";
          if (cellType === "s") {
            const sstIdx = Number(rawV);
            val = Number.isFinite(sstIdx) ? (sharedStrings[sstIdx] ?? rawV) : rawV;
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else {
            val = rawV;
          }
        }
        rowCells[colIdx] = val.replace(/\r?\n/g, " ").trim();
      }
      if (rowCells.some((c) => c && c.length > 0)) {
        maxCols = Math.max(maxCols, rowCells.length);
        rows.push(rowCells);
      }
    }

    if (rows.length === 0 || maxCols === 0) return;
    const title = sheetNames[sheetIdx] || `Sheet${sheetIdx + 1}`;
    const normRows = rows.map((r) => {
      const line: string[] = [];
      for (let c = 0; c < maxCols; c++) {
        line.push((r[c] ?? "").replace(/\|/g, "\\|"));
      }
      return line;
    });

    const header = `| ${normRows[0].join(" | ")} |`;
    const divider = `| ${normRows[0].map(() => "---").join(" | ")} |`;
    const body = normRows.slice(1).map((r) => `| ${r.join(" | ")} |`).join("\n");
    sections.push(`### 工作表：${title}\n${header}\n${divider}${body ? `\n${body}` : ""}`);
  });

  return sections.join("\n\n").trim() || "（空工作簿）";
}

// ============================================================================
// 4. PowerPoint (.pptx) 提取器
// ============================================================================

export function extractPptxFromBuffer(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const slides = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const pages: string[] = [];
  slides.forEach((sp, idx) => {
    const xml = entries.get(sp)?.toString("utf8") ?? "";
    const paras: string[] = [];
    for (const pm of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      let line = "";
      for (const tm of pm[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
        line += decodeXmlEntities(tm[1]);
      }
      if (line.trim()) paras.push(line.trim());
    }
    if (paras.length > 0) {
      pages.push(`### 幻灯片 ${idx + 1}\n${paras.join("\n")}`);
    }
  });

  return pages.join("\n\n").trim() || "（空演示文稿）";
}

// ============================================================================
// 5. PDF (.pdf) 双引擎提取器（macOS Quartz.PDFDocument + 纯 TS 流解析兜底）
// ============================================================================

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const next = raw[i];
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (/[0-7]/.test(next)) {
      let oct = next;
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  // 处理 UTF-16BE BOM (\xFE\xFF)
  if (out.length >= 2 && out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    let u16 = "";
    for (let j = 2; j + 1 < out.length; j += 2) {
      u16 += String.fromCharCode((out.charCodeAt(j) << 8) | out.charCodeAt(j + 1));
    }
    return u16;
  }
  return out;
}

function decodePdfHexString(hexRaw: string, cmap: Map<number, string>): string {
  const clean = hexRaw.replace(/\s+/g, "");
  if (clean.toUpperCase().startsWith("FEFF")) {
    let out = "";
    for (let i = 4; i + 3 < clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  if (cmap.size > 0 && clean.length % 4 === 0) {
    let mapped = "";
    let hitAny = false;
    for (let i = 0; i + 3 < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      const m = cmap.get(code);
      if (m) {
        mapped += m;
        hitAny = true;
      } else {
        mapped += String.fromCharCode(code);
      }
    }
    if (hitAny) return mapped;
  }
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

export function extractPdfPureTsFromBuffer(buf: Buffer): string {
  const latin = buf.toString("latin1");
  const streams: string[] = [];
  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;

  while ((match = streamRe.exec(latin)) !== null) {
    const dict = match[1];
    const start = match.index + match[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    let sliceEnd = end;
    if (latin[sliceEnd - 1] === "\n") sliceEnd--;
    if (latin[sliceEnd - 1] === "\r") sliceEnd--;
    const rawChunk = buf.subarray(start, sliceEnd);

    if (/\/FlateDecode\b/.test(dict)) {
      try {
        streams.push(zlib.inflateSync(rawChunk).toString("latin1"));
      } catch {
        try {
          streams.push(zlib.inflateRawSync(rawChunk).toString("latin1"));
        } catch {
          // 跳过图像或非标准压缩流
        }
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/Image\b/.test(dict)) {
      streams.push(rawChunk.toString("latin1"));
    }
  }

  // 解析所有 ToUnicode CMap 映射表
  const cmap = new Map<number, string>();
  for (const s of streams) {
    if (!s.includes("beginbfchar") && !s.includes("beginbfrange")) continue;
    for (const block of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        const src = parseInt(pair[1], 16);
        let dst = "";
        for (let i = 0; i + 3 < pair[2].length; i += 4) {
          dst += String.fromCharCode(parseInt(pair[2].slice(i, i + 4), 16));
        }
        if (dst) cmap.set(src, dst);
      }
    }
    for (const block of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const rng of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        const lo = parseInt(rng[1], 16);
        const hi = parseInt(rng[2], 16);
        let dstCode = parseInt(rng[3], 16);
        for (let c = lo; c <= hi && c - lo < 1024; c++, dstCode++) {
          cmap.set(c, String.fromCodePoint(dstCode));
        }
      }
    }
  }

  // 从 BT ... ET 文本块提取文本操作符
  const lines: string[] = [];
  for (const s of streams) {
    if (!s.includes("BT")) continue;
    for (const bt of s.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
      let cur = "";
      const tokenRe = /\((?:\\.|[^\\()])*\)\s*Tj|<([0-9a-fA-F\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ|\bT\*\b|\bTd\b|\bTD\b/g;
      for (const tk of bt[1].matchAll(tokenRe)) {
        const full = tk[0];
        if (full === "T*" || full === "Td" || full === "TD") {
          if (cur.trim()) {
            lines.push(cur.trim());
            cur = "";
          }
        } else if (tk[1] !== undefined) {
          cur += decodePdfHexString(tk[1], cmap);
        } else if (tk[2] !== undefined) {
          for (const sub of tk[2].matchAll(/\((?:\\.|[^\\()])*\)|<([0-9a-fA-F\s]+)>/g)) {
            if (sub[1] !== undefined) cur += decodePdfHexString(sub[1], cmap);
            else cur += decodePdfLiteralString(sub[0].slice(1, -1));
          }
        } else if (full.startsWith("(")) {
          const closeIdx = full.lastIndexOf(")");
          cur += decodePdfLiteralString(full.slice(1, closeIdx));
        }
      }
      if (cur.trim()) lines.push(cur.trim());
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractPdfViaMacOsQuartz(filePath: string): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const script = [
      'ObjC.import("Quartz");',
      'ObjC.import("Foundation");',
      "function run(argv) {",
      "  var u = $.NSURL.fileURLWithPath(argv[0]);",
      "  var doc = $.PDFDocument.alloc.initWithURL(u);",
      "  if (!doc || doc.isNil()) return '';",
      "  var n = doc.pageCount;",
      "  var out = [];",
      "  for (var i = 0; i < n; i++) {",
      "    var p = doc.pageAtIndex(i);",
      "    var s = p && !p.isNil() && p.string && !p.string.isNil() ? p.string.js : '';",
      "    if (s && s.trim()) out.push('--- 第 ' + (i + 1) + ' 页 ---\\n' + s.trim());",
      "  }",
      "  return out.join('\\n\\n');",
      "}",
    ].join("\n");
    const stdout = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, filePath], {
      encoding: "utf8",
      timeout: 12_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// ============================================================================
// 6. 统一读取入口（带 mtimeMs + size 缓存）
// ============================================================================

const docCache = new Map<string, { mtimeMs: number; size: number; text: string }>();
const MAX_CACHE_ITEMS = 64;

export function readDocumentAsText(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (!RICH_DOC_EXTS.has(ext)) {
    return fs.readFileSync(filePath, "utf8");
  }

  const stat = fs.statSync(filePath);
  const cached = docCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.text;
  }

  let text = "";
  if (ext === ".docx") {
    text = extractDocxFromBuffer(fs.readFileSync(filePath));
  } else if (ext === ".xlsx") {
    text = extractXlsxFromBuffer(fs.readFileSync(filePath));
  } else if (ext === ".pptx") {
    text = extractPptxFromBuffer(fs.readFileSync(filePath));
  } else if (ext === ".pdf") {
    const quartzText = extractPdfViaMacOsQuartz(filePath);
    text = quartzText ?? extractPdfPureTsFromBuffer(fs.readFileSync(filePath));
  }

  const finalOut = text || "（文档无提取出的文本内容，可能是纯扫描图片文件）";
  if (docCache.size >= MAX_CACHE_ITEMS) {
    const oldest = docCache.keys().next().value as string | undefined;
    if (oldest) docCache.delete(oldest);
  }
  docCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, text: finalOut });
  return finalOut;
}
