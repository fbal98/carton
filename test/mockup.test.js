import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile, mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { openStore } from "../src/store.js";
import { call } from "../src/engine.js";
import { closeRenderer } from "../src/render.js";
import { walk, importHTML } from "../src/document.js";
import { relay, announce, DESKTOP_CLOSED } from "../src/relay.js";
import { expandManifest, renderTemplate, transformMarkup } from "../src/templates.js";

const entry = fileURLToPath(new URL("../bin/carton.js", import.meta.url));
const workspace = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "carton-mockup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const setup = async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  return { dir, store, fileId: store.read().state.active };
};
const fileOf = (store, fileId) => store.read().state.resources.find((r) => r.id === fileId);
const nodeOf = (store, fileId, id) => {
  for (const p of fileOf(store, fileId).pages) for (const { n } of walk(p.root)) if (n.id === id) return n;
  return null;
};
const parse = (result) => JSON.parse(result.content[0].text);
const strip = (jsx) => jsx.replace(/ id=\{"[^"]+"\}/g, "");

test("write_html returns a compact result by default and full layer info with verbose", async (t) => {
  const { store, fileId } = await setup(t);
  const board = await call(store, "create_artboard", { fileId, name: "List", styles: { width: "390px", height: "844px" } });
  const rows = Array.from({ length: 30 }, (_, i) => '<div layer-name="Row ' + i + '"><span>Item ' + i + "</span><span>OMR " + i + ".000</span></div>").join("");
  const html = '<section layer-name="Menu">' + rows + "</section>";
  const compact = await call(store, "write_html", { fileId, targetNodeId: board.id, mode: "insert-children", html });
  assert.equal(compact.createdNodeCount, 91);
  assert.equal(compact.rootIds.length, 1);
  assert.equal(compact.createdNodes, undefined);
  assert.equal(compact.layers["Row 7"], nodeOf(store, fileId, compact.rootIds[0]).children[7].id);
  const verbose = await call(store, "write_html", { fileId, targetNodeId: board.id, mode: "replace-children", html, verbose: true });
  assert.equal(verbose.createdNodes.length, 91);
  assert.ok("childIds" in verbose.createdNodes[0] && "artboardId" in verbose.createdNodes[0]);
  // The echo an agent reads shrinks by more than an order of magnitude.
  assert.ok(JSON.stringify(compact).length * 10 < JSON.stringify(verbose).length);
  const small = await call(store, "write_html", { fileId, targetNodeId: board.id, mode: "insert-children", html: '<p layer-name="Note">Hi</p>' });
  assert.deepEqual(Object.keys(small.createdNodes[0]).sort(), ["component", "id", "name", "parentId"]);
  assert.equal(small.createdNodes[0].parentId, board.id);
});

test("dir and lang survive import, rendering and get_jsx; RTL rows mirror once and LTR numbers stay in order", async (t) => {
  const { store, fileId } = await setup(t);
  const board = await call(store, "create_artboard", {
    fileId,
    name: "Arabic",
    dir: "rtl",
    lang: "ar",
    styles: { width: "390px", height: "300px" },
  });
  assert.equal(nodeOf(store, fileId, board.id).attrs.dir, "rtl");
  const made = await call(store, "write_html", {
    fileId,
    targetNodeId: board.id,
    mode: "insert-children",
    html:
      '<div layer-name="Body" dir="rtl" lang="ar"><div layer-name="Row" style="display:flex;gap:8px"><span layer-name="First">أول</span><span layer-name="Last">آخر</span></div>' +
      '<p layer-name="Phone line">للتواصل <span layer-name="Phone" dir="ltr">+968 9123 4567</span></p><p layer-name="English" lang="en" dir="ltr">Total 12.500 OMR</p></div>',
  });
  const ids = Object.fromEntries([...walk(nodeOf(store, fileId, made.rootIds[0]))].map(({ n }) => [n.name, n.id]));
  assert.equal(nodeOf(store, fileId, ids.Body).attrs.lang, "ar");
  assert.equal(nodeOf(store, fileId, ids.Phone).attrs.dir, "ltr");
  assert.equal(nodeOf(store, fileId, ids.Row).styles["flex-direction"], undefined);
  const jsx = await call(store, "get_jsx", { fileId, nodeId: board.id });
  assert.match(jsx, /dir=\{"rtl"\}/);
  assert.match(jsx, /lang=\{"ar"\}/);
  assert.match(jsx, /dir=\{"ltr"\}/);
  const first = await call(store, "get_node_info", { fileId, nodeId: ids.First }),
    last = await call(store, "get_node_info", { fileId, nodeId: ids.Last });
  // In an RTL flex row the first child sits on the right, once.
  assert.ok(first.worldX > last.worldX, "first " + first.worldX + " last " + last.worldX);
  const styles = (await call(store, "get_computed_styles", { fileId, nodeIds: [ids.Phone, ids.First, ids.English] })).styles;
  assert.equal(styles[ids.First].direction, "rtl");
  assert.equal(styles[ids.Phone].direction, "ltr");
  assert.equal(styles[ids.English].direction, "ltr");
  await closeRenderer();
});

test("<style> blocks, classes and shared stylesheets inline to the same layers, pixels and JSX as inline CSS", async (t) => {
  const { dir, store, fileId } = await setup(t);
  const inline =
    '<div layer-name="Card" style="display:flex;flex-direction:column;gap:8px;padding:16px;border-radius:12px;background:#ffffff;box-shadow:0 1px 0 #e5e5e5;color:var(--ink)">' +
    '<h2 layer-name="Title" style="margin:0;font:600 18px/1.3 Arial,sans-serif;color:#b3001b">Shuwa platter</h2>' +
    '<p layer-name="Body" style="margin:0;font-size:14px;color:#555555">Slow-cooked lamb with rice</p>' +
    '<div layer-name="Tags" style="display:flex;gap:6px"><span style="padding:2px 8px;border-radius:999px;background:#f2f2f2;font-size:12px">Spicy</span><span style="padding:2px 8px;border-radius:999px;background:#fde8ea;color:#b3001b;font-size:12px">New</span></div>' +
    '<button layer-name="Add" style="padding:10px 14px;border:0;border-radius:8px;background:#b3001b;color:#ffffff;font-weight:600">Add · OMR 4.500</button></div>';
  const pack = join(dir, "pack.css");
  await writeFile(
    pack,
    ":root{--brand:#b3001b;--unused:#000}*{box-sizing:border-box;margin:0}" +
      ".card{display:flex;flex-direction:column;gap:8px;padding:16px;border-radius:12px;background:#ffffff;box-shadow:0 1px 0 #e5e5e5;color:var(--ink)}" +
      ".title{font:600 18px/1.3 Arial,sans-serif;color:#b3001b}.muted{font-size:14px;color:#555555}" +
      ".tags{display:flex;gap:6px}.tag{padding:2px 8px;border-radius:999px;background:#f2f2f2;font-size:12px}.tag.new{background:#fde8ea;color:#b3001b}" +
      ".btn{padding:10px 14px;border:0;border-radius:8px;background:#b3001b;color:#ffffff;font-weight:600}",
  );
  const classed =
    '<style>.card .tags .tag:last-child{font-size:12px}</style><div layer-name="Card" class="card"><h2 layer-name="Title" class="title">Shuwa platter</h2>' +
    '<p layer-name="Body" class="muted">Slow-cooked lamb with rice</p><div layer-name="Tags" class="tags"><span class="tag">Spicy</span><span class="tag new">New</span></div>' +
    '<button layer-name="Add" class="btn">Add · OMR 4.500</button></div>';
  await call(store, "create_tokens", { fileId, tokens: [{ name: "--ink", type: "color", value: "#222222" }] });
  const a = await call(store, "create_artboard", { fileId, name: "Inline", styles: { width: "320px", height: "260px" }, html: inline });
  const b = await call(store, "create_artboard", { fileId, name: "Classes", styles: { width: "320px", height: "260px" }, html: classed, cssPath: pack });
  assert.equal(a.createdNodeCount, b.createdNodeCount);
  assert.equal(b.warnings, undefined);
  const card = (id) => nodeOf(store, fileId, id).children[0];
  // Same stored styles, apart from the unused root token being left out.
  assert.deepEqual(card(b.id).styles, card(a.id).styles);
  const ja = strip(await call(store, "get_jsx", { fileId, nodeId: card(a.id).id })),
    jb = strip(await call(store, "get_jsx", { fileId, nodeId: card(b.id).id }));
  assert.equal(jb, ja);
  assert.ok(!jb.includes("className"));
  // Glyph rasterization varies slightly with canvas position, so compare boards at the same spot.
  const pixels = async (id) => sharp(Buffer.from((await call(store, "get_screenshot", { fileId, nodeId: id, scale: 2 })).content[0].data, "base64")).raw().toBuffer();
  const ra = await pixels(a.id);
  await call(store, "delete_nodes", { fileId, nodeIds: [a.id, b.id] });
  const again = await call(store, "create_artboard", { fileId, name: "Classes", styles: { width: "320px", height: "260px" }, html: classed, cssPath: pack });
  assert.ok(ra.equals(await pixels(again.id)), "class-based board renders pixel-identical");
  // The cascade: specificity, !important over inline, media queries at the board's width.
  const cascade = await call(store, "create_artboard", {
    fileId,
    name: "Cascade",
    styles: { width: "390px", height: "200px" },
    html:
      '<style>#hero{color:red}.x{color:blue;padding:4px!important}div.x{color:green}@media (max-width:500px){.x{margin:3px}}@media (min-width:900px){.x{margin:9px}}.x:hover{color:pink}.x::before{content:"a"}</style>' +
      '<div id="hero" class="x" style="padding:1px">A</div><div class="x" style="color:black">B</div>',
  });
  const [hero, plain] = nodeOf(store, fileId, cascade.id).children;
  assert.equal(hero.styles.color, "red");
  assert.equal(hero.styles.padding, "4px");
  assert.equal(hero.styles.margin, "3px");
  assert.equal(plain.styles.color, "black");
  assert.match(cascade.warnings.join(), /:hover/);
  assert.match(cascade.warnings.join(), /::before/);
  const wide = await call(store, "create_artboard", {
    fileId,
    name: "Wide",
    styles: { width: "1440px", height: "200px" },
    html: '<style>@media (max-width:500px){.x{margin:3px}}@media (min-width:900px){.x{margin:9px}}</style><div class="x">C</div>',
  });
  assert.equal(nodeOf(store, fileId, wide.id).children[0].styles.margin, "9px");
  await closeRenderer();
});

test("templates render data, lists and partials; patches and variants expand deterministically", () => {
  const warnings = new Set();
  assert.equal(
    renderTemplate("{{#items}}<li>{{@number}} {{name}}</li>{{/items}}{{^items}}none{{/items}}{{> foot}}{{nope}}", { items: [{ name: "<b>" }, { name: "Tea" }] }, { partials: { foot: "<i>{{items.length}}</i>" }, warnings }),
    "<li>1 &lt;b&gt;</li><li>2 Tea</li><i>2</i>",
  );
  assert.deepEqual([...warnings], ["Template value not found: nope"]);
  assert.equal(
    transformMarkup('<div layer-name="A"><p class="x">1</p><p>2</p></div>', {
      patches: [{ layer: "A", attrs: { dir: "rtl" } }, { select: "p", nth: 1, text: "٢" }, { select: ".x", style: { marginTop: 4 }, addClass: "y" }],
      rootClasses: ["is-empty"],
    }),
    '<div layer-name="A" class="is-empty" dir="rtl"><p class="x y" style="margin-top:4px">1</p><p>٢</p></div>',
  );
  const manifest = {
    viewports: { phone: { width: 390, height: 844 }, tablet: { width: 768, height: 1024, label: "Tablet" } },
    locales: { en: { lang: "en", label: "EN" }, ar: { lang: "ar", label: "AR", data: { title: "السلة" } } },
    data: { title: "Cart" },
    boards: [
      {
        name: "Cart · {locale} · {state}",
        html: "<h1>{{title}}</h1>",
        viewport: "phone",
        expand: { locale: ["en", "ar"], state: ["full", "empty"] },
        states: { full: { label: "Full" }, empty: { label: "Empty", classes: "is-empty", patch: [{ select: "h1", after: "<p>{{title}} is empty</p>" }] } },
        variants: [{ suffix: "Tablet", viewport: "tablet" }],
      },
    ],
  };
  const { boards } = expandManifest(manifest, null);
  assert.deepEqual(
    boards.map((b) => [b.name, b.width, b.dir, b.lang]),
    [
      ["Cart · EN · Full", 390, null, "en"],
      ["Cart · EN · Empty", 390, null, "en"],
      ["Cart · AR · Full", 390, "rtl", "ar"],
      ["Cart · AR · Empty", 390, "rtl", "ar"],
      ["Cart · Tablet", 768, null, null],
    ],
  );
  assert.equal(boards[3].html, '<h1 class="is-empty">السلة</h1><p>السلة is empty</p>');
  assert.deepEqual(expandManifest(manifest, null).boards.map((b) => b.hash), boards.map((b) => b.hash));
  assert.throws(() => expandManifest({ boards: [{ name: "A", html: "x", width: 1, height: 1 }, { name: "A", html: "y", width: 1, height: 1 }] }, null), /Duplicate board name/);
});

test("inline screenshots stay near 1.15 MP while files and regions keep full resolution", async (t) => {
  const { store, fileId } = await setup(t);
  const b = await call(store, "create_artboard", { fileId, name: "Tall", styles: { width: "600px", height: "800px", background: "#dde" }, html: "<p>Hi</p>" });
  const inline = await call(store, "get_screenshot", { fileId, nodeId: b.id, scale: 2 });
  const meta = await sharp(Buffer.from(inline.content[0].data, "base64")).metadata();
  assert.ok(meta.width * meta.height <= 1150000 * 1.01, meta.width + "×" + meta.height);
  assert.match(inline.content[1].text, /1\.15 MP/);
  const file = await call(store, "get_screenshot", { fileId, nodeId: b.id, scale: 2, output: "file" });
  assert.deepEqual([file.width, file.height], [1200, 1600]);
  const crop = await call(store, "get_screenshot", { fileId, nodeId: b.id, scale: 2, region: { x: 10, y: 10, width: 100, height: 50 } });
  const cropMeta = await sharp(Buffer.from(crop.content[0].data, "base64")).metadata();
  assert.deepEqual([cropMeta.width, cropMeta.height], [200, 100]);
  assert.equal(crop.content.length, 1);
  await closeRenderer();
});

test("the MCP server works on the workspace directly when no editor is open", { timeout: 60000 }, async (t) => {
  const dir = await workspace(t);
  // A stale session file from an editor that exited is skipped.
  await mkdir(join(dir, "sessions"), { recursive: true });
  const closed = createServer();
  await new Promise((ok) => closed.listen(0, "127.0.0.1", ok));
  const port = closed.address().port;
  await new Promise((ok) => closed.close(ok));
  await writeFile(join(dir, "sessions", "1-stale.json"), JSON.stringify({ url: "http://127.0.0.1:" + port, token: "x" }));
  const client = new Client({ name: "headless", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "mcp"], env: { ...process.env, CARTON_HOME: dir } }));
  t.after(() => client.close());
  const info = JSON.parse((await client.callTool({ name: "get_basic_info", arguments: {} })).content[0].text);
  const board = JSON.parse(
    (await client.callTool({ name: "create_artboard", arguments: { fileId: info.fileId, name: "Offline", styles: { width: "200px", height: "100px" }, html: "<p>Saved</p>" } })).content[0].text,
  );
  assert.equal(board.createdNodeCount, 1);
  const shot = await client.callTool({ name: "get_screenshot", arguments: { fileId: info.fileId, nodeId: board.id } });
  assert.equal(shot.content[0].type, "image");
  await client.close();
  const store = openStore(dir);
  t.after(() => store.close());
  assert.equal(nodeOf(store, info.fileId, board.id).name, "Offline");
  assert.deepEqual(fileOf(store, info.fileId).working, {});
});

test("relay falls back only when no editor received the request", async (t) => {
  const dir = await workspace(t);
  await assert.rejects(relay(dir, "00000000-0000-0000-0000-000000000000", "get_basic_info", {}), (e) => e.code === DESKTOP_CLOSED);
  // An editor that accepts the request and then fails is not retried elsewhere.
  const server = createServer((req) => req.socket.destroy());
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const remove = announce(dir, "http://127.0.0.1:" + server.address().port, "token");
  t.after(remove);
  await assert.rejects(relay(dir, "00000000-0000-0000-0000-000000000000", "write_html", {}), (e) => e.code !== DESKTOP_CLOSED);
});

async function project(dir) {
  await mkdir(join(dir, "mock", "partials"), { recursive: true });
  await writeFile(
    join(dir, "mock", "pack.css"),
    ":root{--brand:#b3001b;--ink:#1d1d1f;--muted:#6e6e73}*{box-sizing:border-box;margin:0}" +
      ".screen{display:flex;flex-direction:column;width:100%;height:100%;font:14px/1.4 Arial,sans-serif;color:var(--ink);background:#fff}" +
      ".bar{display:flex;align-items:center;justify-content:space-between;height:56px;padding:0 16px;border-bottom:1px solid #eee}" +
      ".title{font-weight:700;font-size:17px}.list{display:flex;flex-direction:column;gap:8px;padding:16px}" +
      ".row{display:flex;justify-content:space-between;padding:12px;border-radius:10px;background:#f5f5f7}.price{color:var(--brand);font-weight:600}" +
      ".empty .list{display:none}.empty-note{display:none;padding:32px 16px;color:var(--muted);text-align:center}.empty .empty-note{display:block}" +
      ".cta{margin:auto 16px 16px;padding:14px;border-radius:12px;background:var(--brand);color:#fff;text-align:center;font-weight:700}",
  );
  await writeFile(join(dir, "mock", "partials", "bar.html"), '<header layer-name="Top bar" class="bar"><span layer-name="Title" class="title">{{title}}</span><span layer-name="Count">{{count}}</span></header>');
  await writeFile(
    join(dir, "mock", "cart.html"),
    '<div layer-name="Screen" class="screen">{{> bar}}<div layer-name="Items" class="list">{{#items}}<div layer-name="Item {{@number}}" class="row"><span layer-name="Name">{{name}}</span><span layer-name="Price" class="price">{{price}}</span></div>{{/items}}</div>' +
      '<p layer-name="Empty note" class="empty-note">{{emptyText}}</p><div layer-name="Checkout" class="cta">{{cta}}</div></div>',
  );
  const manifest = {
    css: "pack.css",
    viewports: { phone: { width: 390, height: 844 } },
    locales: {
      en: { lang: "en", label: "EN" },
      ar: { lang: "ar", label: "AR", data: { title: "السلة", cta: "إتمام الطلب", emptyText: "السلة فارغة", items: [{ name: "شواء", price: "٤٫٥٠٠ ر.ع." }, { name: "هريس", price: "٢٫٠٠٠ ر.ع." }] } },
    },
    data: { title: "Cart", count: "2", cta: "Checkout", emptyText: "Your cart is empty", items: [{ name: "Shuwa", price: "OMR 4.500" }, { name: "Harees", price: "OMR 2.000" }] },
    boards: [
      {
        name: "Cart · {locale} · {state}",
        template: "cart.html",
        viewport: "phone",
        expand: { locale: ["en", "ar"], state: ["full", "empty"] },
        states: { full: { label: "Full" }, empty: { label: "Empty", classes: "empty" } },
      },
    ],
  };
  const manifestPath = join(dir, "mock", "boards.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { manifestPath, manifest };
}

test("sync_boards upserts only changed boards, keeps layer IDs and comments, and protects canvas edits", { timeout: 120000 }, async (t) => {
  const { dir, store, fileId } = await setup(t);
  const { manifestPath, manifest } = await project(dir);
  const pageId = fileOf(store, fileId).activePage;
  const sync = async (extra = {}) => parse(await call(store, "sync_boards", { fileId, pageId, manifestPath, export: false, crops: "none", ...extra }));
  const first = await sync();
  assert.deepEqual(first.counts, { created: 4 });
  const byName = Object.fromEntries(first.boards.map((b) => [b.name, b]));
  const arFull = nodeOf(store, fileId, byName["Cart · AR · Full"].id);
  assert.equal(arFull.attrs.dir, "rtl");
  assert.equal(arFull.attrs.lang, "ar");
  assert.equal(first.lint.errors, 0, JSON.stringify(first.lint.issues));
  // Nothing changed: no writes at all.
  const rev = store.revision();
  const again = await sync();
  assert.deepEqual(again.counts, { unchanged: 4 });
  assert.equal(again.lint, undefined);
  assert.equal(store.revision(), rev);
  // Comments on layers.
  const enFull = byName["Cart · EN · Full"].id;
  const layer = (boardId, name) => [...walk(nodeOf(store, fileId, boardId))].find(({ n }) => n.name === name).n;
  const { uiAction } = await import("../src/engine.js");
  const priceId = layer(enFull, "Price").id,
    countId = layer(enFull, "Count").id;
  await uiAction(store, "comment", { fileId, nodeId: priceId, text: "Make the price bolder" });
  await uiAction(store, "comment", { fileId, nodeId: countId, text: "Is this needed?" });
  // The template drops the count and renames a CTA; only English boards' data changes.
  await writeFile(join(dir, "mock", "partials", "bar.html"), '<header layer-name="Top bar" class="bar"><span layer-name="Title" class="title">{{title}}</span></header>');
  manifest.data.cta = "Go to checkout";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const second = await sync();
  assert.deepEqual(second.counts, { updated: 4 });
  assert.ok(second.boards.every((b) => b.keptIds > 5));
  assert.equal(layer(enFull, "Price").id, priceId);
  const threads = fileOf(store, fileId).threads;
  assert.equal(threads.length, 2);
  assert.equal(threads.find((x) => x.messages[0].text.startsWith("Make")).nodeId, priceId);
  // The removed layer's thread moves to its closest kept ancestor.
  assert.equal(threads.find((x) => x.messages[0].text.startsWith("Is")).nodeId, layer(enFull, "Top bar").id);
  // A designer edits one board on the canvas; the next sync leaves it alone.
  await call(store, "update_styles", { fileId, updates: [{ nodeIds: [priceId], styles: { fontWeight: "800" } }] });
  manifest.data.cta = "Pay now";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const third = await sync();
  const conflict = third.boards.find((b) => b.id === enFull);
  assert.equal(conflict.status, "conflict");
  assert.equal(nodeOf(store, fileId, priceId).styles["font-weight"], "800");
  assert.equal(third.counts.updated, 1);
  const fork = await sync({ onConflict: "fork", only: ["Cart · EN · Full"] });
  assert.equal(fork.boards[0].status, "forked");
  assert.match(fork.boards[0].name, /Cart · EN · Full/);
  assert.ok(fileOf(store, fileId).pages[0].root.children.some((n) => n.name === "Cart · EN · Full (synced)"));
  const forced = await sync({ onConflict: "overwrite", only: ["Cart · EN · Full"] });
  assert.equal(forced.boards[0].status, "updated");
  assert.equal(layer(enFull, "Price").id, priceId);
  assert.equal(fileOf(store, fileId).threads.length, 2);
  // One undo reverts the whole sync.
  store.undo(false, fileId);
  assert.equal(nodeOf(store, fileId, priceId).styles["font-weight"], "800");
  await closeRenderer();
});

test("sync_boards lints at each board's own viewport, returns crops of flagged regions and exports PNG and PDF", { timeout: 120000 }, async (t) => {
  const { dir, store, fileId } = await setup(t);
  const { manifestPath, manifest } = await project(dir);
  manifest.boards.push({
    name: "Broken",
    viewport: "phone",
    html:
      '<div layer-name="Screen" style="position:relative;width:100vw;height:100%;padding:16px;font:14px Arial">' +
      '<span layer-name="Chip" style="display:inline-block;width:60px;white-space:nowrap;background:#eee">Extraordinarily long label</span>' +
      '<p layer-name="Faint" style="color:#cccccc">Hard to read</p>' +
      '<p layer-name="A" style="position:absolute;top:120px;left:16px">Overlapping words</p><p layer-name="B" style="position:absolute;top:124px;left:30px">Collide here</p>' +
      '<div layer-name="Box" style="width:80px;height:20px;overflow:hidden"><p style="width:200px">Clipped sentence that runs on</p></div>' +
      '<div layer-name="Arabic" dir="rtl" style="text-align:left">نص عربي <span>+968 9123 4567</span> للتواصل</div></div>',
  });
  await writeFile(manifestPath, JSON.stringify(manifest));
  const result = await call(store, "sync_boards", { fileId, manifestPath, export: { png: true, pdf: true } });
  const summary = parse(result);
  const onBroken = (i) => i.board === "Broken" || i.boards?.includes("Broken");
  const rules = new Set(summary.lint.issues.filter(onBroken).map((i) => i.rule));
  for (const rule of ["text-overflow", "contrast", "overlap", "text-clipped", "rtl-physical-align", "rtl-number-isolation"]) assert.ok(rules.has(rule), rule + " in " + [...rules]);
  // 100vw resolves to the board's 390px width, so the screen fits.
  assert.ok(!summary.lint.issues.some((i) => onBroken(i) && (i.layer === "Screen" || i.layers?.some((l) => l.layer === "Screen"))));
  assert.equal(summary.boards.filter((b) => b.name !== "Broken").reduce((n, b) => n + b.lint.errors, 0), 0);
  // Crops: inline images for flagged regions only, also saved as files.
  const images = result.content.filter((c) => c.type === "image");
  assert.ok(images.length >= 1 && images.length <= 4);
  assert.equal(images.length, summary.crops.length);
  assert.ok(summary.crops.every((c) => c.board === "Broken"));
  for (const c of summary.crops) {
    const meta = await sharp(c.filePath).metadata();
    assert.ok(meta.width * meta.height <= 1150000 * 1.01);
  }
  assert.ok((await stat(summary.lint.filePath)).size > 100);
  // Exports: 3x PNG for each phone board and one combined PDF.
  assert.equal(summary.exports.png.length, 5);
  const png = await sharp(summary.exports.png[0]).metadata();
  assert.deepEqual([png.width, png.height], [1170, 2532]);
  const pdf = await PDFDocument.load(await readFile(summary.exports.pdf));
  assert.equal(pdf.getPageCount(), 5);
  // Cached PNGs are reused on the next sync.
  const next = parse(await call(store, "sync_boards", { fileId, manifestPath, crops: "none" }));
  assert.equal(next.lint, undefined);
  assert.equal(next.exports.png.length, 5);
  await closeRenderer();
});

test("importHTML keeps markup without stylesheets on the original path", () => {
  const index = new Map();
  const [n] = importHTML('<div class="a" style="color:red" dir="rtl"><span>x</span></div>', index);
  assert.deepEqual({ ...n.styles }, { color: "red" });
  assert.deepEqual({ ...n.attrs }, { dir: "rtl" });
});
