import { shaderBundle } from "./shader-bundle.js";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  indexFile,
  html,
  designDocument,
  fontRules,
  ensure,
  walk,
} from "./document.js";
import { getPage, px } from "./resources.js";
import { lintInPage, cropRegions } from "./lint.js";

const exec = promisify(execFile);
export const renderTools = new Set([
  "get_screenshot",
  "get_computed_styles",
  "get_fill_image",
  "export",
  "export_combined_pdf",
]);
export function chromePath() {
  return (
    process.env.CARTON_CHROMIUM ||
    [
      "/usr/bin/chromium",
      "/usr/bin/google-chrome",
      chromium.executablePath(),
    ].find(existsSync)
  );
}
function ratio(setting, w, h) {
  const n = parseFloat(setting);
  switch (setting.slice(-1)) {
    case "w":
      return n / w;
    case "h":
      return n / h;
    case "p":
      return n / Math.min(w, h);
    default:
      return n;
  }
}
const imageResult = (buf, mimeType, note) => ({
  content: [
    { type: "image", data: buf.toString("base64"), mimeType },
    ...(note ? [{ type: "text", text: JSON.stringify(note) }] : []),
  ],
});
// Images returned inline stay within what vision models read at full detail (about 1.15 MP);
// larger ones would be downscaled by the model anyway. Files keep the requested resolution.
export const INLINE_PIXELS = 1150000;
const VIEWPORT = { width: 1440, height: 960 };
// One headless Chromium and one context serve all render calls. A few pages stay warm,
// each remembering the document it shows, so repeated renders of a board skip loading.
let shared,
  users = 0,
  idle;
const IDLE_MS = 120000,
  MAX_PAGES = 3;
let slots = [];
const waiting = [];
function acquire() {
  users++;
  clearTimeout(idle);
  shared ??= chromium
    .launch({ executablePath: chromePath(), headless: true, chromiumSandbox: true })
    .then(async (browser) => {
      browser.on("disconnected", () => {
        if (shared === current) {
          shared = null;
          slots = [];
        }
      });
      const context = await browser.newContext({
        viewport: VIEWPORT,
        serviceWorkers: "block",
      });
      return { browser, context };
    });
  const current = shared;
  current.catch(() => {
    if (shared === current) shared = null;
  });
  return current;
}
function release() {
  if (--users > 0) return;
  clearTimeout(idle);
  idle = setTimeout(() => closeRenderer().catch(() => {}), IDLE_MS);
  idle.unref?.();
}
export async function closeRenderer() {
  clearTimeout(idle);
  const pending = shared;
  shared = null;
  slots = [];
  while (waiting.length) waiting.shift()();
  if (pending) await (await pending.catch(() => null))?.browser.close();
}
// Lease a page, preferring one that already shows the wanted document.
async function lease(context, doc) {
  for (;;) {
    let slot =
      slots.find((s) => !s.busy && s.doc === doc) || slots.find((s) => !s.busy);
    if (!slot && slots.length < MAX_PAGES) {
      slot = { busy: true, doc: null, page: null };
      slots.push(slot);
      try {
        slot.page = await context.newPage();
      } catch (e) {
        slots = slots.filter((s) => s !== slot);
        throw e;
      }
      return slot;
    }
    if (slot) {
      slot.busy = true;
      return slot;
    }
    await new Promise((ok) => waiting.push(ok));
  }
}
function unlease(slot, keep) {
  slot.busy = false;
  if (!keep) {
    slots = slots.filter((s) => s !== slot);
    slot.page?.close().catch(() => {});
  }
  waiting.shift()?.();
}
const digest = (text) => createHash("sha1").update(text).digest("hex");
// Documents and node facts are captured before the first await: the workspace object is
// live and later edits must not change a render that is already running.
export async function renderTool(f, name, a, { dir, unpack = (s) => s } = {}) {
  const index = indexFile(f);
  const find = (id) => ensure(index.get(id), "Unknown node: " + id);
  if (a.pageId) getPage(f, a.pageId);
  const specs =
    name !== "export"
      ? null
      : a.nodes === "nodes-with-exports-only"
        ? Object.fromEntries(
            [...index.values()]
              .filter(
                (i) => i.n.exports && i.page.id === (a.pageId || f.activePage),
              )
              .map((i) => [i.n.id, structuredClone(i.n.exports)]),
          )
        : a.nodes;
  if (specs && a.nodes === "nodes-with-exports-only")
    ensure(Object.keys(specs).length, "No saved export settings on this page");
  const ids =
    name === "export"
      ? Object.keys(specs)
      : a.nodeIds
        ? a.nodeIds.filter((id) => name !== "get_computed_styles" || index.has(id))
        : [a.nodeId];
  const facts = new Map(),
    docs = new Map();
  // Render a positioned top-level layer on its own; flow content needs the whole page.
  function documentFor(item) {
    let top = item;
    while (top.parent && top.parent !== top.page.root) top = find(top.parent.id);
    const alone =
      top.parent && ["absolute", "fixed"].includes(top.n.styles.position);
    const root = alone
      ? { ...top.page.root, children: [top.n] }
      : top.page.root;
    const text = unpack(
      designDocument(
        html(root, { position: "relative", "min-height": "100vh" }),
        f.tokens,
        "",
        f.fonts,
      ),
    );
    const key = digest(text);
    docs.set(key, text);
    return key;
  }
  for (const id of ids) {
    const item = find(id);
    facts.set(id, {
      doc: documentFor(item),
      name: item.n.name,
      tag: item.n.tag,
      exports: structuredClone(item.n.exports || []),
    });
  }
  const tokens = JSON.parse(unpack(JSON.stringify(f.tokens || []))),
    fonts = JSON.parse(unpack(JSON.stringify(f.fonts || [])));
  let output,
    slot,
    onResponseRef,
    keep = true;
  try {
    const { context } = await acquire();
    slot = await lease(context, facts.get(ids[0])?.doc);
    const page = slot.page;
    const images = new Map();
    const onResponse = (response) => {
      if (response.request().resourceType() === "image" && response.ok())
        images.set(response.url(), response);
    };
    onResponseRef = onResponse;
    if (name === "get_fill_image") {
      page.on("response", onResponse);
      // Responses are only observed while loading.
      slot.doc = null;
    }
    async function locate(id) {
      const fact = ensure(facts.get(id), "Unknown node: " + id);
      if (slot.doc !== fact.doc) {
        slot.doc = null;
        await page.setContent(docs.get(fact.doc), {
          waitUntil: "load",
          timeout: 30000,
        });
        if (fonts.length) await page.evaluate(() => document.fonts.ready);
        if (await page.locator("[data-carton-shader]").count()) {
          await page.evaluate(
            (await shaderBundle()) +
              ";globalThis.cartonShaderScene=CartonShaders.mount(document,false);",
          );
          await page.evaluate(
            () =>
              new Promise((ok) =>
                requestAnimationFrame(() => requestAnimationFrame(ok)),
              ),
          );
        }
        slot.doc = fact.doc;
      }
      return page.locator('[data-node="' + id + '"]');
    }
    if (name === "measure") {
      const out = {};
      for (const id of a.nodeIds) {
        const loc = await locate(id);
        out[id] = await loc.evaluate((el) => {
          const rect = el.getBoundingClientRect(),
            parent = el.parentElement?.getBoundingClientRect();
          return {
            width: rect.width,
            height: rect.height,
            worldX: rect.x + scrollX,
            worldY: rect.y + scrollY,
            x: rect.x - (parent?.x || 0),
            y: rect.y - (parent?.y || 0),
          };
        });
      }
      return out;
    }
    if (name === "get_computed_styles") {
      const styles = {};
      for (const id of a.nodeIds) {
        if (!index.has(id)) {
          styles[id] = null;
          continue;
        }
        styles[id] = await (
          await locate(id)
        ).evaluate((el) => {
          const s = getComputedStyle(el);
          return Object.fromEntries(
            Array.from(s, (k) => [
              k.startsWith("--")
                ? k
                : k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
              s.getPropertyValue(k),
            ]),
          );
        });
      }
      return { styles };
    }
    if (name === "get_fill_image") {
      const loc = await locate(a.nodeId);
      const src = await loc.evaluate((el) =>
        el.tagName === "IMG"
          ? el.currentSrc
          : getComputedStyle(el).backgroundImage.match(
              /url\(["']?(.*?)["']?\)/,
            )?.[1],
      );
      if (!src) return "Layer has no image fill";
      let data;
      if (images.has(src)) {
        const source = await images.get(src).body();
        data = (
          await sharp(source, { limitInputPixels: 40000000 })
            .resize({
              width: 1600,
              height: 1600,
              fit: "inside",
              withoutEnlargement: true,
            })
            .flatten({ background: "white" })
            .jpeg({ quality: 88 })
            .toBuffer()
        ).toString("base64");
      } else {
        data = await page.evaluate(async (url) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.src = url;
          await img.decode();
          const k = Math.min(
              1,
              1600 / Math.max(img.naturalWidth, img.naturalHeight),
            ),
            c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(img.naturalWidth * k));
          c.height = Math.max(1, Math.round(img.naturalHeight * k));
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          return c.toDataURL("image/jpeg", 0.88).split(",")[1];
        }, src);
      }
      return {
        content: [
          { type: "image", mimeType: "image/jpeg", data },
          {
            type: "text",
            text: JSON.stringify({
              nodeId: a.nodeId,
              src: src.startsWith("data:") ? "embedded" : src,
            }),
          },
        ],
      };
    }
    async function prepare(id, scaleSetting) {
      const loc = await locate(id),
        box = ensure(await loc.boundingBox(), "Layer is hidden");
      ensure(box.width > 0 && box.height > 0, "Layer has no visible area");
      const scale = ratio(scaleSetting, box.width, box.height);
      ensure(scale > 0 && Number.isFinite(scale), "Invalid export scale");
      const w = Math.max(1, Math.round(box.width * scale)),
        h = Math.max(1, Math.round(box.height * scale));
      ensure(
        w * h <= 40000000 && Math.max(w, h) <= 16384,
        "Export exceeds 40 megapixels or 16384 pixels per side",
      );
      return { loc, box, w, h, scale, id };
    }
    async function pixels(target, fmt = "png") {
      const { loc, w, h, scale, region } = target;
      // Rasterize at output density so high-resolution exports retain glyph and vector detail.
      const cdp = await page.context().newCDPSession(page);
      try {
        await loc.scrollIntoViewIfNeeded();
        const rect = await loc.evaluate((el, region) => {
          const r = el.getBoundingClientRect();
          return region
            ? { x: r.x + scrollX + region.x, y: r.y + scrollY + region.y, width: region.width, height: region.height }
            : { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
        }, region || null);
        const data = await cdp.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { ...rect, scale },
        });
        let img = sharp(Buffer.from(data.data, "base64")).resize(w, h, {
          fit: "fill",
        });
        if (fmt === "jpg") img = img.flatten({ background: "white" }).jpeg();
        else img = img.toFormat(fmt);
        return img.toBuffer();
      } finally {
        await cdp.detach();
      }
    }
    if (name === "get_screenshot") {
      const loc = await locate(a.nodeId);
      const box = ensure(await loc.boundingBox(), "Layer is hidden");
      // A region crops part of the layer, in CSS pixels from its top-left corner.
      let region = null;
      if (a.region) {
        const x = Math.max(0, a.region.x),
          y = Math.max(0, a.region.y);
        region = {
          x,
          y,
          width: Math.min(a.region.width, box.width - x),
          height: Math.min(a.region.height, box.height - y),
        };
        ensure(region.width > 0 && region.height > 0, "The region lies outside the layer");
      }
      const area = region || box,
        requested = a.scale ?? 1;
      let scale = Math.min(requested, 2048 / Math.max(area.width, area.height));
      if (a.output !== "file")
        scale = Math.min(scale, Math.sqrt(INLINE_PIXELS / (area.width * area.height)));
      ensure(scale > 0, "Scale must be positive");
      const target = { ...(await prepare(a.nodeId, scale + "x")), region };
      if (region) {
        target.w = Math.max(1, Math.round(region.width * scale));
        target.h = Math.max(1, Math.round(region.height * scale));
      }
      const png = await pixels(target);
      if (a.output !== "file")
        return imageResult(
          png,
          "image/png",
          scale < requested - 1e-6
            ? { width: target.w, height: target.h, scale: Number(scale.toFixed(3)), note: "Inline images are capped near 1.15 MP. Use output: file or export for full resolution." }
            : null,
        );
      // Saving to disk keeps large images out of the agent's context.
      await mkdir(join(dir, "exports"), { recursive: true });
      const folder = await mkdtemp(join(dir, "exports", "screenshot-")),
        stem =
          facts
            .get(a.nodeId)
            .name.replace(/[^\p{L}\p{N}_-]+/gu, "-")
            .slice(0, 55) || "Layer",
        filePath = join(folder, stem + ".png");
      await writeFile(filePath, png);
      return { nodeId: a.nodeId, filePath, width: target.w, height: target.h };
    }
    await mkdir(join(dir, "exports"), { recursive: true });
    output = await mkdtemp(join(dir, "exports", "export-"));
    async function portableMarkup(target) {
      return target.loc.evaluate((el) => {
        const copy = el.cloneNode(true),
          src = [el, ...el.querySelectorAll("*")],
          dst = [copy, ...copy.querySelectorAll("*")];
        src.forEach((original, i) => {
          const style = getComputedStyle(original);
          dst[i].setAttribute(
            "style",
            Array.from(style, (k) => k + ":" + style.getPropertyValue(k)).join(
              ";",
            ),
          );
          if (original instanceof HTMLCanvasElement) {
            const img = document.createElement("img");
            img.src = original.toDataURL();
            img.style.cssText = dst[i].style.cssText;
            dst[i].replaceWith(img);
          }
        });
        Object.assign(copy.style, {
          position: "relative",
          top: "0",
          left: "0",
          right: "auto",
          bottom: "auto",
          margin: "0",
        });
        return new XMLSerializer().serializeToString(copy);
      });
    }
    async function addPdf(doc, target, quality = "high") {
      if (quality === "low") {
        const image = await doc.embedJpg(await pixels(target, "jpg")),
          w = target.w * 0.75,
          h = target.h * 0.75;
        doc
          .addPage([w, h])
          .drawImage(image, { x: 0, y: 0, width: w, height: h });
        return;
      }
      const print = await page.context().newPage();
      try {
        const wrapper =
          '<div style="width:' +
          target.box.width +
          "px;height:" +
          target.box.height +
          "px;transform-origin:0 0;transform:scale(" +
          target.scale +
          ')">' +
          (await portableMarkup(target)) +
          "</div>";
        await print.setContent(
          designDocument(
            wrapper,
            tokens,
            "@page{margin:0}*{-webkit-print-color-adjust:exact}html,body{overflow:hidden;width:" +
              target.w +
              "px;height:" +
              target.h +
              "px}",
            fonts,
          ),
          { waitUntil: "load", timeout: 15000 },
        );
        await print.emulateMedia({ media: "screen" });
        const pdf = await PDFDocument.load(
          await print.pdf({
            width: target.w + "px",
            height: target.h + "px",
            printBackground: true,
            pageRanges: "1",
          }),
        );
        const [sheet] = await doc.copyPages(pdf, [0]);
        doc.addPage(sheet);
      } finally {
        await print.close();
      }
    }
    if (name === "export_combined_pdf") {
      const targets = [];
      for (const id of a.nodeIds) targets.push(await prepare(id, "1x"));
      targets.sort((x, y) => x.box.y - y.box.y || x.box.x - y.box.x);
      const doc = await PDFDocument.create();
      for (const t of targets) await addPdf(doc, await prepare(t.id, "1x"));
      const filePath = join(output, "Artboards.pdf");
      await writeFile(filePath, await doc.save());
      return {
        filePath,
        exports: targets.map((t) => ({ nodeId: t.id, filePath })),
        nodeIds: targets.map((t) => t.id),
      };
    }
    const exports = [];
    for (const [id, settings] of Object.entries(specs)) {
      const saved = facts.get(id).exports.filter(
        (s) => ["mp4", "webm"].includes(s.format) === (a.type === "video"),
      );
      const fallback = saved.length
        ? saved
        : [{ format: a.type === "video" ? "mp4" : "png", scale: "1x" }];
      for (const setting of settings.length ? settings : fallback) {
        const video = ["mp4", "webm"].includes(setting.format);
        if (a.type && video !== (a.type === "video")) continue;
        const t = await prepare(id, setting.scale),
          ext = setting.format,
          stem =
            facts
              .get(id)
              .name.replace(/[^\p{L}\p{N}_-]+/gu, "-")
              .slice(0, 55) || "Layer";
        const filePath = join(
          output,
          exports.length + 1 + "-" + stem + "." + ext,
        );
        if (ext === "pdf") {
          const doc = await PDFDocument.create();
          await addPdf(doc, t, setting.pdfQuality);
          await writeFile(filePath, await doc.save());
        } else if (ext === "svg") {
          const markup = await portableMarkup(t);
          const body =
            facts.get(id).tag === "svg"
              ? markup
              : '<foreignObject width="100%" height="100%">' +
                markup +
                "</foreignObject>";
          await writeFile(
            filePath,
            '<svg xmlns="http://www.w3.org/2000/svg" width="' +
              t.w +
              '" height="' +
              t.h +
              '" viewBox="0 0 ' +
              t.box.width +
              " " +
              t.box.height +
              '">' +
              (fonts.length
                ? "<style>" + fontRules(fonts) + "</style>"
                : "") +
              body +
              "</svg>",
          );
        } else if (video) {
          // Frame stepping pauses the page's animations; do not reuse it.
          keep = false;
          const frames = await mkdtemp(join(output, "frames-")),
            fps = 15;
          try {
            for (
              let i = 0;
              i < Math.ceil((setting.durationSeconds ?? 10) * fps);
              i++
            ) {
              await page.evaluate(
                (ms) => {
                  globalThis.cartonShaderScene?.at(ms);
                  document.getAnimations().forEach((anim) => {
                    anim.pause();
                    anim.currentTime = ms;
                  });
                },
                (i * 1000) / fps,
              );
              await writeFile(
                join(frames, String(i).padStart(6, "0") + ".png"),
                await pixels(t),
              );
            }
            await exec("ffmpeg", [
              "-v",
              "error",
              "-framerate",
              String(fps),
              "-i",
              join(frames, "%06d.png"),
              "-vf",
              "pad=ceil(iw/2)*2:ceil(ih/2)*2",
              "-c:v",
              ext === "mp4" ? "libx264" : "libvpx-vp9",
              "-pix_fmt",
              "yuv420p",
              filePath,
            ]);
          } finally {
            await rm(frames, { recursive: true, force: true });
          }
        } else await writeFile(filePath, await pixels(t, ext));
        exports.push({ nodeId: id, filePath });
      }
    }
    return { exports };
  } catch (e) {
    keep = false;
    if (output) await rm(output, { recursive: true, force: true });
    throw e;
  } finally {
    if (slot) {
      if (name === "get_fill_image") slot.page?.off("response", onResponseRef);
      unlease(slot, keep);
    }
    release();
  }
}

const sizeOf = (v) => {
  const n = px(v);
  return n && n > 0 ? Math.min(4096, Math.round(n)) : null;
};
/**
 * Lint boards at their own viewport: each board renders alone at the page origin in a viewport
 * the size of the board. Returns issues per board and PNG crops of the flagged regions, drawn
 * at up to 2x with the flagged layers outlined.
 */
export async function lintBoards(f, boardIds, { unpack = (s) => s, crops = 4, cropDir = null } = {}) {
  const index = indexFile(f);
  const jobs = boardIds.map((id) => {
    const { n } = ensure(index.get(id), "Unknown node: " + id);
    const names = {};
    for (const { n: c } of walk(n)) names[c.id] = c.name;
    const doc = unpack(
      designDocument(
        html(n, { position: "relative", left: "0px", top: "0px", margin: "0px" }),
        f.tokens,
        "",
        f.fonts,
      ),
    );
    return { id, name: n.name, width: sizeOf(n.styles.width), height: sizeOf(n.styles.height), names, doc };
  });
  const results = [];
  let slot;
  try {
    const { context } = await acquire();
    slot = await lease(context, null);
    slot.doc = null;
    const page = slot.page;
    let budget = crops;
    for (const job of jobs) {
      const load = async (width, height) => {
        await page.setViewportSize({ width, height });
        await page.setContent(job.doc, { waitUntil: "load", timeout: 30000 });
        if (f.fonts?.length) await page.evaluate(() => document.fonts.ready);
      };
      let { width, height } = job;
      if (!width || !height) {
        // A board without a fixed size is measured first, then rendered at that size.
        await load(VIEWPORT.width, VIEWPORT.height);
        const r = await page.locator('[data-node="' + job.id + '"]').boundingBox();
        width ||= Math.max(1, Math.min(4096, Math.round(r?.width || VIEWPORT.width)));
        height ||= Math.max(1, Math.min(4096, Math.round(r?.height || VIEWPORT.height)));
      }
      await load(width, height);
      const lint = await page.evaluate(lintInPage, { boardId: job.id, names: job.names });
      const entry = { id: job.id, name: job.name, width, height, issues: lint.issues, crops: [] };
      // At most two crops per board, so one broken board does not use up the budget.
      const regions = budget > 0 ? cropRegions(lint.issues, { width, height }, { max: Math.min(2, budget) }) : [];
      budget -= regions.length;
      for (const [i, region] of regions.entries()) {
        await page.evaluate((rects) => {
          for (const r of rects) {
            const d = document.createElement("div");
            d.className = "carton-lint-mark";
            d.style.cssText =
              "position:absolute;pointer-events:none;z-index:2147483647;outline:2px solid #ff2d95;outline-offset:1px;" +
              "left:" + r.x + "px;top:" + r.y + "px;width:" + r.width + "px;height:" + r.height + "px";
            document.body.appendChild(d);
          }
        }, region.issues.map((x) => x.rect));
        const scale = Math.max(0.25, Math.min(2, Math.sqrt(INLINE_PIXELS / (region.width * region.height))));
        const cdp = await page.context().newCDPSession(page);
        let png;
        try {
          const shot = await cdp.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: true,
            clip: { x: region.x, y: region.y, width: region.width, height: region.height, scale },
          });
          png = Buffer.from(shot.data, "base64");
        } finally {
          await cdp.detach();
          await page.evaluate(() => document.querySelectorAll(".carton-lint-mark").forEach((d) => d.remove()));
        }
        const crop = {
          board: job.name,
          region: { x: region.x, y: region.y, width: region.width, height: region.height },
          rules: [...new Set(region.issues.map((x) => x.rule))],
          png,
        };
        if (cropDir) {
          await mkdir(cropDir, { recursive: true });
          const stem = job.name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 55) || "Board";
          crop.filePath = join(cropDir, stem + "-" + (i + 1) + ".png");
          await writeFile(crop.filePath, png);
        }
        entry.crops.push(crop);
      }
      results.push(entry);
    }
    return results;
  } finally {
    if (slot) {
      await slot.page?.setViewportSize(VIEWPORT).catch(() => {});
      slot.doc = null;
      unlease(slot, true);
    }
    release();
  }
}
