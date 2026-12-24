import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractDocxFromBuffer,
  extractPdfPureTsFromBuffer,
  extractPptxFromBuffer,
  extractXlsxFromBuffer,
  FileSessionStore,
  InMemoryLongTerm,
  InMemoryWorking,
  McpHub,
  PermissionManager,
  ReActWorker,
  Router,
  startServer,
  ToolRegistry,
  VaultManager,
  type LLM,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

/** 构造真实标准 ZIP 二进制（Deflate=8），用于生成真实 .docx / .xlsx / .pptx 测试文件 */
function buildTestZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(files);

  for (const name of names) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawData = Buffer.from(files[name], "utf8");
    const compData = zlib.deflateRawSync(rawData);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // Deflate
    localHeader.writeUInt32LE(0, 14); // CRC32 (reader doesn't require)
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compData);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt32LE(compData.length, 20);
    cdHeader.writeUInt32LE(rawData.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/** 构造带 FlateDecode 压缩流与 ToUnicode 中文映射表的真实 PDF 二进制 */
function buildTestPdf(): Buffer {
  const cmapStream = zlib.deflateSync(
    Buffer.from(
      `beginbfchar\n<0001> <5510>\n<0002> <5DE5>\nendbfchar`,
      "latin1",
    ),
  );
  const pageStream = zlib.deflateSync(
    Buffer.from(
      `BT /F1 12 Tf <00010002> Tj ( Super-Agent PDF Specification 2026) Tj ET`,
      "latin1",
    ),
  );

  return Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n", "latin1"),
    cmapStream,
    Buffer.from("\nendstream\nendobj\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n", "latin1"),
    pageStream,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]);
}

describe("P15–P17：零依赖 Office/PDF 文档解析、可视化 Vault/MCP 热管理与会话导出", () => {
  it("P16：纯 TS 准确解析 Word(.docx)、Excel(.xlsx)、PPT(.pptx) 与 PDF(.pdf) 并在 Vault 中检索命中", () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-docs-")));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 1. 生成 .docx
    const docxBuf = buildTestZip({
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document><w:body>
          <w:p><w:r><w:t>唐江洪 - 资深全栈工程师简历</w:t></w:r></w:p>
          <w:tbl><w:tr>
            <w:tc><w:p><w:r><w:t>核心项目</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>PocketAgent 多端个人助理</w:t></w:r></w:p></w:tc>
          </w:tr></w:tbl>
        </w:body></w:document>`,
    });
    const docxText = extractDocxFromBuffer(docxBuf);
    expect(docxText).toContain("唐江洪 - 资深全栈工程师简历");
    expect(docxText).toContain("核心项目 | PocketAgent 多端个人助理");

    // 2. 生成 .xlsx
    const xlsxBuf = buildTestZip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="月度账单" sheetId="1"/></sheets></workbook>`,
      "xl/sharedStrings.xml": `<sst><si><t>项目</t></si><si><t>金额(元)</t></si><si><t>云服务器续费</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>198.5</v></c></row>
      </sheetData></worksheet>`,
    });
    const xlsxText = extractXlsxFromBuffer(xlsxBuf);
    expect(xlsxText).toContain("### 工作表：月度账单");
    expect(xlsxText).toContain("| 云服务器续费 | 198.5 |");

    // 3. 生成 .pptx
    const pptxBuf = buildTestZip({
      "ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree><a:p><a:r><a:t>架构评审第一页：Hybrid RAG</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>`,
    });
    expect(extractPptxFromBuffer(pptxBuf)).toContain("架构评审第一页：Hybrid RAG");

    // 4. 生成 .pdf
    const pdfBuf = buildTestPdf();
    const pdfText = extractPdfPureTsFromBuffer(pdfBuf);
    expect(pdfText).toContain("唐工");
    expect(pdfText).toContain("Super-Agent PDF Specification 2026");

    // 5. 落盘进 Vault 目录，验证 vault_search 和 readNote 能直接检索并读取二进制 Office 文档
    fs.writeFileSync(path.join(tmpDir, "resume.docx"), docxBuf);
    fs.writeFileSync(path.join(tmpDir, "budget.xlsx"), xlsxBuf);
    fs.writeFileSync(path.join(tmpDir, "spec.pdf"), pdfBuf);

    const vaults = new VaultManager([{ name: "career", path: tmpDir, mode: "readonly" }]);
    const hitsDocx = vaults.search("PocketAgent 多端个人助理");
    expect(hitsDocx.some((h) => h.file === "resume.docx")).toBe(true);

    const hitsXlsx = vaults.search("云服务器续费");
    expect(hitsXlsx.some((h) => h.file === "budget.xlsx")).toBe(true);

    const noteContent = vaults.readNote("career", "budget.xlsx");
    expect(noteContent).toContain("198.5");
  });

  it("P15 & P17：通过 HTTP 接口在线挂载/解绑知识库、在线热插拔 MCP 服务并导出会话 Markdown", async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-p15-p17-")));
    const notesDir = path.join(tmpDir, "my-notes");
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, "idea.md"), "# 创业点子\n随身 AI 硬件", "utf8");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 启动一个本地模拟 Streamable HTTP MCP Server
    const mcpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
        };
        res.writeHead(200, { "content-type": "application/json" });
        if (rpc.method === "initialize") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }));
        } else if (rpc.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [{ name: "get_weather", description: "查询实时天气", inputSchema: { type: "object", properties: {} } }],
              },
            }),
          );
        } else if (rpc.method === "tools/call") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: "上海今日晴 24°C" }] },
            }),
          );
        } else {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => mcpServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => mcpServer.close(() => r())));
    const mcpUrl = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`;

    const vaults = new VaultManager();
    const mcpHub = new McpHub();
    const toolRegistry = new ToolRegistry();
    const permissions = new PermissionManager({ mcp__weather_svc__get_weather: "allow" });
    const sessions = new FileSessionStore(path.join(tmpDir, "sessions"));

    const llm: LLM = {
      async complete() {
        return "ok";
      },
      async streamChat(_msgs, opts, onDelta) {
        opts.onReasoningDelta?.("先整理对话结构。");
        onDelta("这是导出的正式答复。");
        return { content: "这是导出的正式答复。", reasoning: "先整理对话结构。", toolCalls: [] };
      },
    };

    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      sessions,
      mode: "llm",
    });
    const srv = await startServer({
      router,
      port: 0,
      vaults,
      mcpHub,
      toolRegistry,
      permissions,
      stateDir: tmpDir,
    });
    cleanups.push(() => srv.close());

    // 1. 测试目录浏览接口 GET /fs/dirs 准确返回子目录并过滤普通文件
    const dirsRes = (await (
      await fetch(`${srv.url}/fs/dirs?path=${encodeURIComponent(tmpDir)}`)
    ).json()) as { current: string; dirs: { name: string; path: string }[] };
    expect(dirsRes.current).toBe(tmpDir);
    expect(dirsRes.dirs.map((d) => d.name)).toContain("my-notes");

    // 2. 在线挂载 Vault 并验证写入 config.json
    const vRes = await fetch(`${srv.url}/vaults`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "notes", path: notesDir, mode: "readonly", description: "测试笔记库" }),
    });
    expect(vRes.status).toBe(200);
    expect(vaults.search("随身 AI 硬件")).toHaveLength(1);
    const savedCfg1 = JSON.parse(fs.readFileSync(path.join(tmpDir, "config.json"), "utf8"));
    expect(savedCfg1.vaults[0].name).toBe("notes");

    // 2. 在线接入 HTTP MCP 服务并验证动态注册进 ToolRegistry
    const mRes = await (
      await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "weather_svc", transport: "http", url: mcpUrl, trust: "allow" }),
      })
    ).json();
    expect(mRes.ok).toBe(true);
    expect(mRes.tools).toContain("mcp__weather_svc__get_weather");
    expect(toolRegistry.get("mcp__weather_svc__get_weather")).toBeDefined();

    // 删除 MCP 服务后工具立即从 ToolRegistry 卸载
    await fetch(`${srv.url}/mcp/weather_svc`, { method: "DELETE" });
    expect(toolRegistry.get("mcp__weather_svc__get_weather")).toBeUndefined();

    // 3. 发一条带思考过程的对话并测试 GET /sessions/:thread/export 导出 Markdown
    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "总结一下今天的讨论", thread: "export-demo" }),
    });
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    const expRes = await fetch(`${srv.url}/sessions/export-demo/export`);
    expect(expRes.status).toBe(200);
    const md = await expRes.text();
    expect(md).toContain("# PocketAgent 会话记录 · #export-demo");
    expect(md).toContain("💭 深度思考过程");
    expect(md).toContain("先整理对话结构。");
    expect(md).toContain("这是导出的正式答复。");

    // 4. P18：增量推送通知流接口 GET /notifications?since=... 供 Android 锁屏后台守护服务拉取
    const beforeTs = Date.now() - 5;
    srv.broadcastProactive({
      kind: "reminder",
      title: "⏰ 定时提醒",
      body: "15:00 参加架构评审会",
      at: Date.now() + 2,
      threadId: "export-demo",
    });
    const notifRes = (await (
      await fetch(`${srv.url}/notifications?since=${beforeTs}&kinds=reminder`)
    ).json()) as { serverTime: number; items: { kind: string; title: string; body: string }[] };
    expect(notifRes.items.some((i) => i.kind === "reminder" && i.body.includes("架构评审会"))).toBe(
      true,
    );
  });
});
