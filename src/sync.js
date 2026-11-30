// sync_boards: build a page of boards from a manifest on disk in one call. Unchanged boards are
// skipped, changed ones are updated in place (keeping layer IDs and comment threads), boards
// edited on the canvas are protected, and the result is checked at each board's own viewport.
import { copyFile, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ensure } from "./document.js";
import { getFile, getPage } from "./resources.js";
import { nodeTools } from "./nodes.js";
import { expandManifest, loadManifest } from "./templates.js";
import { lintBoards, renderTool } from "./render.js";
import { embedAssets } from "./assets.js";

export const syncBoardsTool = {
  name: "sync_boards",
  title: "Sync boards from a manifest",
  description:
    "Create or update a page of boards from a JSON manifest on disk: shared stylesheets, one HTML template per screen, data, patches and locale/state/viewport variants expand locally. Only boards whose source changed are rewritten; layer IDs and comment threads survive, and boards edited on the canvas are reported as conflicts instead of overwritten. Changed boards are linted at their own viewport (overflow, clipped text, overlap, contrast, RTL). Returns compact lint results with crops of flagged regions only, plus PNG and combined PDF exports.",
  inputSchema: {
    type: "object",
    properties: {
      fileId: { type: "string" },
      pageId: { type: "string", description: "Destination page. Defaults to the manifest's pageId, then the active page." },
      manifestPath: { type: "string", description: "Absolute path of the JSON manifest. Paths inside it are relative to its folder." },
      manifest: { type: "object", description: "The manifest itself, instead of manifestPath. Use absolute paths inside it or pass baseDir." },
      baseDir: { type: "string", description: "Folder for relative paths in an inline manifest." },
      only: { type: "array", items: { type: "string" }, description: "Sync only these expanded board names." },
      onConflict: {
        type: "string",
        enum: ["skip", "fork", "overwrite"],
        description: "For a board edited on the canvas since its last sync: skip (default) reports it, fork writes the new version beside it, overwrite replaces it while keeping layer IDs and comments.",
      },
      lint: {
        anyOf: [{ type: "boolean" }, { type: "string", enum: ["all"] }],
        description: "true (default) lints created and updated boards; all lints every board in the manifest; false skips.",
      },
      crops: {
        type: "string",
        enum: ["inline", "file", "none"],
        description: "inline (default) returns up to maxCrops crops of flagged regions as images; file saves them and returns paths.",
      },
      maxCrops: { type: "integer", minimum: 0, maximum: 12 },
      export: {
        anyOf: [
          { type: "boolean" },
          {
            type: "object",
            properties: {
              png: { anyOf: [{ type: "boolean" }, { type: "string", pattern: "^\\d+(\\.\\d+)?x$" }] },
              pdf: { type: "boolean" },
            },
            additionalProperties: false,
          },
        ],
        description: "PNG of every board (3x for boards up to 600px wide, else 2x, unless png gives a scale) and one combined PDF. Default true.",
      },
      dryRun: { type: "boolean", description: "Expand the manifest and report boards without writing." },
    },
    required: ["fileId"],
    additionalProperties: false,
  },
};

const stem = (name) => name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 55) || "Board";

export async function syncBoards(store, args, session = "") {
  const { manifest, baseDir } = loadManifest(args);
  const warnings = new Set();
  const { boards } = expandManifest(manifest, baseDir, { only: args.only, warnings });
  ensure(boards.length, "The manifest produced no boards");
  // Local images become data URIs; their bytes count toward the board's source hash.
  const local = /paper-asset:\/\/|file:\/\//;
  for (const b of boards) {
    if (!local.test(b.html) && !b.css.some((t) => local.test(t))) continue;
    b.html = await embedAssets(b.html);
    b.css = await Promise.all(b.css.map((t) => (local.test(t) ? embedAssets(t) : t)));
    b.hash = createHash("sha256").update(b.hash + b.html + b.css.join("")).digest("hex");
  }
  const state = store.read().state,
    file = getFile(state, args.fileId || manifest.fileId),
    pageId = getPage(file, args.pageId || manifest.pageId).id;
  if (args.dryRun)
    return {
      fileId: file.id,
      pageId,
      boards: boards.map((b) => ({ name: b.name, width: b.width, height: b.height, dir: b.dir, lang: b.lang, hash: b.hash.slice(0, 12) })),
      ...(warnings.size ? { warnings: [...warnings] } : {}),
    };
  // One transaction, so one undo step reverts the whole sync.
  const results = store.change(
    (s) => {
      const f = getFile(s, file.id),
        t = nodeTools(f, session);
      const out = boards.map((spec) => ({ name: spec.name, width: spec.width, height: spec.height, ...t.upsert_board(spec, { pageId, onConflict: args.onConflict }) }));
      if (out.some((r) => ["created", "updated", "forked"].includes(r.status))) f.updatedAt = Date.now();
      return out;
    },
    true,
    [file.id],
  );
  for (const r of results)
    if (r.warnings) {
      for (const w of r.warnings) warnings.add(r.name + ": " + w);
      delete r.warnings;
    }
  const f = getFile(store.read().state, file.id);
  const changed = results.filter((r) => ["created", "updated", "forked"].includes(r.status));
  const lintIds = args.lint === false ? [] : args.lint === "all" ? results.map((r) => r.id) : changed.map((r) => r.id);
  const cropMode = args.crops || "inline",
    maxCrops = cropMode === "none" ? 0 : args.maxCrops ?? 4;
  await mkdir(join(store.dir, "exports"), { recursive: true });
  const output = await mkdtemp(join(store.dir, "exports", "sync-"));
  const content = [];
  const lint = { linted: lintIds.length, errors: 0, warnings: 0, info: 0, issues: [] };
  const crops = [];
  try {
    if (lintIds.length) {
      const linted = await lintBoards(f, lintIds, {
        unpack: store.unpack,
        crops: maxCrops,
        cropDir: cropMode === "file" || cropMode === "inline" ? join(output, "crops") : null,
      });
      const full = [];
      for (const b of linted) {
        const row = results.find((r) => r.id === b.id);
        row.lint = { errors: 0, warnings: 0 };
        for (const i of b.issues) {
          lint[i.severity === "warn" ? "warnings" : i.severity === "error" ? "errors" : "info"]++;
          if (i.severity === "error") row.lint.errors++;
          if (i.severity === "warn") row.lint.warnings++;
          full.push({ board: b.name, ...i });
        }
        for (const c of b.crops) {
          crops.push({ board: c.board, rules: c.rules, region: c.region, filePath: c.filePath });
          if (cropMode === "inline") content.push({ type: "image", mimeType: "image/png", data: c.png.toString("base64") });
        }
      }
      // The response groups errors and warnings that differ only in their text, such as one
      // contrast ratio repeated across a list; the file holds every issue, info included.
      const groups = new Map();
      for (const i of full) {
        if (i.severity === "info") continue;
        const [, head, quoted] = i.message.match(/^(.*?)(?::\s*"(.*)")?$/s);
        const key = i.rule + "|" + i.severity + "|" + head;
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { rule: i.rule, severity: i.severity, message: head, count: 0, boards: [], layers: [] }));
        g.count++;
        if (!g.boards.includes(i.board)) g.boards.push(i.board);
        if (g.layers.length < 3) g.layers.push({ board: i.board, layer: quoted ?? i.layer, nodeId: i.nodeId });
      }
      lint.issues = [...groups.values()].slice(0, 30).map((g) => (g.count === 1 ? { rule: g.rule, severity: g.severity, message: g.message, ...g.layers[0] } : g));
      if (full.length) {
        lint.filePath = join(output, "lint.json");
        await writeFile(lint.filePath, JSON.stringify(full, null, 2));
      }
    }
    let exports = null;
    const spec = args.export === false ? null : args.export === true || args.export === undefined ? {} : args.export;
    if (spec && (spec.png !== false || spec.pdf !== false)) {
      exports = { dir: output, png: [] };
      const ids = results.map((r) => r.id);
      // Exports are cached by board content, so a sync that changed one board renders one board.
      const cache = join(store.dir, "exports", "sync-cache");
      await mkdir(cache, { recursive: true });
      const index = new Map(f.pages.flatMap((p) => (p.root ? p.root.children : [])).filter((n) => typeof n !== "string").map((n) => [n.id, n]));
      if (spec.png !== false) {
        for (const [i, r] of results.entries()) {
          const n = index.get(r.id);
          const scale = typeof spec.png === "string" ? spec.png : r.width <= 600 ? "3x" : "2x";
          const key = createHash("sha256").update(JSON.stringify([n.sync?.out ?? r.id, n.styles.width, n.styles.height, scale, f.tokens, f.fonts?.length ?? 0])).digest("hex");
          const cached = join(cache, key + ".png"),
            filePath = join(output, String(i + 1).padStart(2, "0") + "-" + stem(r.name) + ".png");
          if (!existsSync(cached)) {
            const made = await renderTool(f, "export", { nodes: { [r.id]: [{ format: "png", scale }] } }, { dir: store.dir, unpack: store.unpack });
            await copyFile(made.exports[0].filePath, cached);
            await rm(join(made.exports[0].filePath, ".."), { recursive: true, force: true });
          }
          await copyFile(cached, filePath);
          exports.png.push(filePath);
        }
      }
      if (spec.pdf !== false) {
        const key = createHash("sha256")
          .update(JSON.stringify([ids.map((id) => [index.get(id)?.sync?.out ?? id, index.get(id)?.styles.left, index.get(id)?.styles.top]), f.tokens, f.fonts?.length ?? 0]))
          .digest("hex");
        const cached = join(cache, key + ".pdf");
        if (!existsSync(cached)) {
          const made = await renderTool(f, "export_combined_pdf", { nodeIds: ids }, { dir: store.dir, unpack: store.unpack });
          await copyFile(made.filePath, cached);
          await rm(join(made.filePath, ".."), { recursive: true, force: true });
        }
        exports.pdf = join(output, "Boards.pdf");
        await copyFile(cached, exports.pdf);
      }
    }
    const summary = {
      fileId: f.id,
      pageId,
      boards: results.map(({ name, id, status, width, height, nodes, keptIds, reason, forkOf, editedOnCanvas, lint: l }) => ({
        name,
        id,
        status,
        size: width + "×" + height,
        ...(nodes !== undefined ? { nodes } : {}),
        ...(keptIds !== undefined ? { keptIds } : {}),
        ...(reason ? { reason } : {}),
        ...(forkOf ? { forkOf } : {}),
        ...(editedOnCanvas ? { editedOnCanvas } : {}),
        ...(l ? { lint: l } : {}),
      })),
      counts: Object.fromEntries(
        ["created", "updated", "unchanged", "conflict", "forked"].map((k) => [k, results.filter((r) => r.status === k).length]).filter(([, v]) => v),
      ),
      lint,
      ...(crops.length ? { crops } : {}),
      ...(exports ? { exports } : {}),
      ...(warnings.size ? { warnings: [...warnings].slice(0, 30) } : {}),
    };
    if (!lintIds.length) delete summary.lint;
    return { content: [{ type: "text", text: JSON.stringify(summary) }, ...content] };
  } catch (e) {
    await rm(output, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
