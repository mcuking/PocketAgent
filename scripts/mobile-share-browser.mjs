/**
 * Real-browser regression for the mobile pending-image preview.
 *
 * Requires a built server (dist/index.js), built web assets and Google Chrome.
 * Usage: node scripts/mobile-share-browser.mjs [--screenshot /tmp/p22-mobile.png]
 *
 * The native Android share bridge is invoked directly in headless Chrome with
 * isolated in-memory stores and a fake LLM. This covers responsive browser
 * layout and pointer interactions, not MediaStore permissions or Android I/O.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryWorking,
  PersonalMemoryStore,
  PersonalTodoStore,
  ProactiveButler,
  ReActWorker,
  Router,
  startServer,
} from "../dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const screenshotFlag = process.argv.indexOf("--screenshot");
const screenshotPath = screenshotFlag >= 0 ? process.argv[screenshotFlag + 1] : null;
const viewportArg = process.argv.indexOf("--viewports");
const viewportList = viewportArg >= 0 ? process.argv[viewportArg + 1] : "360x800,375x812,390x844,411x866";
const viewports = viewportList.split(",").map((item) => {
  const match = /^(\d+)x(\d+)$/.exec(item);
  if (!match) throw new Error(`Invalid viewport: ${item}`);
  return { width: Number(match[1]), height: Number(match[2]) };
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-mobile-share-"));
const mem = new PersonalMemoryStore(":memory:");
const todos = new PersonalTodoStore(":memory:");
const butler = new ProactiveButler({ todoStore: todos, memoryStore: mem });
const router = new Router({
  llm: { complete: async () => "ok" },
  longTerm: mem,
  memoryStore: mem,
  todoStore: todos,
  butler,
  working: new InMemoryWorking(),
  workers: [new ReActWorker("w1")],
});
let server;
let chrome;
let ws;
let failed = false;
const failures = [];

function check(ok, label) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (!ok) {
    failed = true;
    failures.push(label);
  }
}

try {
  server = await startServer({ router, port: 0, stateDir: tmp });
  const debugPort = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
  chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${path.join(tmp, "chrome")}`, `--remote-debugging-port=${debugPort}`,
    "--window-size=411,866", "about:blank",
  ], { stdio: "ignore" });
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      page = list.find((item) => item.type === "page");
    } catch {}
    if (!page) await sleep(100);
  }
  if (!page) throw new Error("Chrome debugging endpoint did not expose a page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const pending = new Map();
  let seq = 0;
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result);
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, label, attempts = 120) => {
    for (let i = 0; i < attempts; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch {}
      await sleep(70);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const click = async (x, y) => {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");

  for (const viewport of viewports) {
    const size = `${viewport.width}x${viewport.height}`;
    await cdp("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: true });
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    await cdp("Page.navigate", { url: `${server.url}/?token=p22-mobile-regression&viewport=${size}` });
    await waitFor("document.readyState === 'complete' && typeof window.__onAndroidShareImage === 'function' && !!document.querySelector('#view-chat')", `${size} application boot`, 160);
    // Use a real browser-encoded JPEG so naturalWidth/naturalHeight are non-zero.
    const base64 = await evaluate(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64; canvas.height = 48;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#e53935'; ctx.fillRect(0, 0, 64, 48);
      ctx.fillStyle = '#fdd835'; ctx.fillRect(0, 0, 32, 24);
      ctx.fillStyle = '#1e88e5'; ctx.fillRect(32, 24, 32, 24);
      return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    })()`);
    await evaluate(`window.__onAndroidShareImage('image/jpeg', ${JSON.stringify(base64)})`);
    await waitFor("(() => { const img = document.querySelector('#imgPreviews img'); return !!img && img.complete && img.naturalWidth === 64; })()", `${size} share preview image`);
    await evaluate("document.querySelector('#imgPreviews').scrollIntoView({ block: 'center' })");

    const inspectPreview = () => evaluate(`(() => {
      const round = (n) => Math.round(n * 100) / 100;
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
      };
      const label = (el) => el ? el.tagName + (el.id ? '#' + el.id : '') + '.' + String(el.className || '').trim().replace(/\\s+/g, '.') : null;
      const img = document.querySelector('#imgPreviews img');
      const remove = document.querySelector('#imgPreviews button');
      const sidebar = document.querySelector('#sidebar');
      const report = {
        viewport: { width: innerWidth, height: innerHeight, docWidth: document.documentElement.scrollWidth, docHeight: document.documentElement.scrollHeight },
        sidebar: { rect: rect(sidebar), transform: getComputedStyle(sidebar).transform, visibility: getComputedStyle(sidebar).visibility, pointerEvents: getComputedStyle(sidebar).pointerEvents, open: sidebar.classList.contains('open') },
        backdropOpen: document.querySelector('#backdrop').classList.contains('open'),
        previews: rect(document.querySelector('#imgPreviews')),
        image: rect(img),
        imageNatural: img ? [img.naturalWidth, img.naturalHeight] : null,
        remove: rect(remove),
        composerWrap: rect(document.querySelector('.composer-wrap')),
        view: rect(document.querySelector('#view-chat')),
        activeView: document.querySelector('.view.active')?.id,
        bodyTextHasSuccessToast: document.body.innerText.includes('已接收系统分享图片'),
      };
      if (img && remove) {
        const ir = img.getBoundingClientRect();
        const rr = remove.getBoundingClientRect();
        const image = { hits: 0, removeOverlapHits: 0, unexpected: [] };
        // Stay inside the image border radius so transparent rounded corners are
        // not mistaken for an overlay. Every visible interior pixel must belong
        // either to the image or to its intended circular remove control.
        for (let y = Math.ceil(ir.top + 8); y <= Math.floor(ir.bottom - 8); y += 4) {
          for (let x = Math.ceil(ir.left + 8); x <= Math.floor(ir.right - 8); x += 4) {
            const top = document.elementFromPoint(x, y);
            const insideRemoveBounds = x >= rr.left && x <= rr.right && y >= rr.top && y <= rr.bottom;
            const hitsImage = top === img;
            const hitsRemove = top === remove || (!!top && remove.contains(top));
            if (hitsImage) image.hits++;
            else if (hitsRemove && insideRemoveBounds) image.removeOverlapHits++;
            else image.unexpected.push({ point: [x, y], top: label(top), insideRemoveBounds });
          }
        }
        report.imageInterior = image;
        report.removeHit = [[rr.left + rr.width / 2, rr.top + rr.height / 2], [rr.left + 3, rr.top + 3], [rr.right - 3, rr.top + 3], [rr.left + 3, rr.bottom - 3], [rr.right - 3, rr.bottom - 3]].map(([x, y]) => {
          const top = document.elementFromPoint(x, y);
          return { point: [round(x), round(y)], hit: top === remove || (!!top && remove.contains(top)), top: label(top) };
        });
        report.removeCenter = { x: rr.left + rr.width / 2, y: rr.top + rr.height / 2 };
      }
      return report;
    })()`);

    const verifyPreview = (report, phase) => {
      const { viewport: vp, sidebar, image, remove, previews } = report;
      const prefix = `${size} ${phase}:`;
      check(vp.width === viewport.width && vp.docWidth <= vp.width, `${prefix} no horizontal overflow (${vp.docWidth}/${vp.width})`);
      check(report.activeView === "view-chat", `${prefix} active chat view`);
      check(!sidebar.open && sidebar.rect && sidebar.rect.right <= 0.1, `${prefix} closed sidebar is outside viewport (right=${sidebar.rect?.right})`);
      check(report.imageNatural?.[0] === 64 && report.imageNatural?.[1] === 48, `${prefix} decoded JPEG 64x48`);
      check(!!previews && previews.width > 0 && previews.height > 0 && previews.left >= 0 && previews.right <= vp.width && previews.top >= 0 && previews.bottom <= vp.height, `${prefix} previews inside viewport`);
      check(!!image && image.width > 0 && image.height > 0 && image.left >= 0 && image.right <= vp.width && image.top >= 0 && image.bottom <= vp.height, `${prefix} image inside viewport`);
      check(!!image && !!remove && image.height >= 54 && remove.width >= 18 && remove.height >= 18, `${prefix} image and remove control retain rendered size`);
      check(report.imageInterior?.hits > 0 && report.imageInterior.unexpected.length === 0, `${prefix} image unobstructed except intended remove control (imageHits=${report.imageInterior?.hits}, removeOverlap=${report.imageInterior?.removeOverlapHits}, blocked=${report.imageInterior?.unexpected.length})`);
      check(report.removeHit?.length === 5 && report.removeHit.every((hit) => hit.hit), `${prefix} remove control hit-testable`);
      if (report.imageInterior?.unexpected.length) console.log("BLOCKED_SAMPLES", JSON.stringify(report.imageInterior.unexpected.slice(0, 12)));
      if (report.removeHit?.some((hit) => !hit.hit)) console.log("REMOVE_MISSES", JSON.stringify(report.removeHit));
    };

    const report = await inspectPreview();
    console.log(`GEOMETRY ${size}`, JSON.stringify({
      viewport: report.viewport, sidebar: report.sidebar, previews: report.previews, image: report.image,
      imageNatural: report.imageNatural, remove: report.remove, composerWrap: report.composerWrap,
      imageInterior: report.imageInterior, removeHit: report.removeHit,
    }));
    verifyPreview(report, "shared");
    if (screenshotPath) {
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      const output = viewports.length === 1 ? screenshotPath : screenshotPath.replace(/(\.[^.]+)?$/, `-${size}$1`);
      fs.writeFileSync(output, Buffer.from(shot.data, "base64"));
      console.log("SCREENSHOT", output);
    }

    // Negative control: reproduce the historical obstruction in the live page
    // without editing product CSS, and prove the hit-test checks reject it.
    await evaluate("(() => { const s = document.querySelector('#sidebar').style; s.setProperty('transition', 'none', 'important'); s.setProperty('transform', 'translateX(0)', 'important'); })()");
    await sleep(100);
    const obstructed = await inspectPreview();
    console.log("OBSTRUCTION_CONTROL", size, JSON.stringify({
      blockedSamples: obstructed.imageInterior.unexpected.length,
      topmost: [...new Set(obstructed.imageInterior.unexpected.map((sample) => sample.top))],
      imageHits: obstructed.imageInterior.hits,
    }));
    check(obstructed.imageInterior.hits === 0 && obstructed.imageInterior.unexpected.length > 0, `${size} regression check detects sidebar covering pending preview`);
    await evaluate("document.querySelector('#sidebar').style.removeProperty('transition')");
    await evaluate("document.querySelector('#sidebar').style.removeProperty('transform')");
    await waitFor("document.querySelector('#sidebar').getBoundingClientRect().right <= 0.05", `${size} restore closed sidebar after negative control`);

    // A real pointer click opens the drawer; the backdrop must then close it
    // and expose the pending image again instead of leaving the sidebar stuck.
    const menuCenter = await evaluate(`(() => { const r = document.querySelector('.menu-toggle').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await click(menuCenter.x, menuCenter.y);
    await waitFor("document.querySelector('#sidebar').classList.contains('open') && document.querySelector('#sidebar').getBoundingClientRect().left >= -0.5", `${size} sidebar open`);
    const opened = await evaluate(`(() => { const s = document.querySelector('#sidebar'); const r = s.getBoundingClientRect(); return { open: s.classList.contains('open'), backdropOpen: document.querySelector('#backdrop').classList.contains('open'), left: Math.round(r.left), right: Math.round(r.right), width: innerWidth }; })()`);
    console.log("OPENED", size, JSON.stringify(opened));
    check(opened.open && opened.backdropOpen && opened.left >= -1 && opened.right <= opened.width, `${size} menu opens sidebar inside viewport`);
    await click(viewport.width - 8, Math.round(viewport.height / 2));
    await waitFor("!document.querySelector('#sidebar').classList.contains('open') && !document.querySelector('#backdrop').classList.contains('open') && document.querySelector('#sidebar').getBoundingClientRect().right <= 0.05", `${size} sidebar dismissed`);
    verifyPreview(await inspectPreview(), "after-backdrop-close");

    // Remove via the real circular control, not a DOM-only .click(), and verify
    // that both the pending state and the visual preview are cleared.
    await click(report.removeCenter.x, report.removeCenter.y);
    await waitFor("state.pendingImages.length === 0 && !document.querySelector('#imgPreviews img')", `${size} preview removed`);
    const removed = await evaluate(`(() => { const box = document.querySelector('#imgPreviews'); const r = box.getBoundingClientRect(); return { pending: state.pendingImages.length, children: box.children.length, width: Math.round(r.width), height: Math.round(r.height), display: getComputedStyle(box).display }; })()`);
    console.log("REMOVED", size, JSON.stringify(removed));
    check(removed.pending === 0 && removed.children === 0 && removed.width === 0 && removed.height === 0 && removed.display === "none", `${size} remove clears pending state and hides previews`);

    // Sharing again must work after removal, and sending must consume the
    // queued image so a later message cannot submit the old preview.
    await evaluate(`window.__onAndroidShareImage('image/jpeg', ${JSON.stringify(base64)})`);
    await waitFor("(() => { const img = document.querySelector('#imgPreviews img'); return !!img && img.complete && img.naturalWidth === 64 && state.pendingImages.length === 1; })()", `${size} second share preview`);
    await evaluate("document.querySelector('#imgPreviews').scrollIntoView({ block: 'center' })");
    verifyPreview(await inspectPreview(), "re-shared");
    const sendCenter = await evaluate(`(() => { const r = document.querySelector('#sendBtn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await click(sendCenter.x, sendCenter.y);
    await waitFor("state.pendingImages.length === 0 && document.querySelectorAll('#imgPreviews img').length === 0 && document.querySelector('#chatInput').value === ''", `${size} send clears pending images`);
    const sent = await evaluate(`(() => ({ pending: state.pendingImages.length, images: document.querySelectorAll('#imgPreviews img').length, optimistic: document.querySelectorAll('#messages .msg.user').length > 0 }))()`);
    console.log("SENT", size, JSON.stringify(sent));
    check(sent.pending === 0 && sent.images === 0 && sent.optimistic, `${size} send consumes pending image and renders user message`);
  }
  console.log(failed ? `MOBILE_SHARE_FAIL (${failures.length})` : `MOBILE_SHARE_OK (${viewports.length} viewports)`);
  if (failed) console.log("FAILED_CHECKS", JSON.stringify(failures));
} catch (error) {
  failed = true;
  console.error("MOBILE_SHARE_ERROR", error.stack || error);
} finally {
  try { ws?.close(); } catch {}
  try { chrome?.kill("SIGTERM"); } catch {}
  try { await server?.close(); } catch {}
  try { todos.close(); mem.close(); } catch {}
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
