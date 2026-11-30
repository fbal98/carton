import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { chromium } from "playwright-core";
import { chromePath, closeRenderer } from "../src/render.js";
import { openStore } from "../src/store.js";
import { serve } from "../src/http.js";
import { call, uiAction } from "../src/engine.js";
import { walk } from "../src/document.js";
import { captureToCarton, closeCapture } from "../src/capture.js";

const run = promisify(execFile);
const workspace = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "carton-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const nodesOf = (store, id) =>
  [...walk(store.read().state.resources[0].pages[0].root)].find(({ n }) => n.id === id).n;

test("write_html accepts real-world markup and fewer calls build an artboard", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const fileId = store.read().state.active;
  // A vendor-prefixed property is kept; an unknown tag keeps its text and is reported.
  const board = await call(store, "create_artboard", {
    fileId,
    name: "Form",
    styles: { width: "300px", height: "200px" },
    html: '<div style="-webkit-line-clamp:2"><label>Email</label><input placeholder="you@example.com"><script>x()</script></div>',
  });
  assert.equal(board.createdNodeCount, 3);
  assert.match(board.warnings.join(), /<label> to <span>/);
  assert.match(board.warnings.join(), /<script>/);
  const [wrapper] = board.childIds;
  const tree = nodesOf(store, wrapper);
  assert.equal(tree.styles["-webkit-line-clamp"], "2");
  assert.deepEqual(tree.children.map((c) => c.children[0]), ["Email", "you@example.com"]);
  await assert.rejects(
    call(store, "update_styles", {
      fileId,
      updates: [{ nodeIds: [board.id], styles: { "1bad": "2px" } }],
    }),
    /Invalid CSS property "1bad"/,
  );
  // htmlPath and file:// images keep large payloads out of the call.
  const image = join(dir, "dot.png"),
    markup = join(dir, "board.html");
  await writeFile(
    image,
    await sharp({ create: { width: 64, height: 64, channels: 3, background: "#123" } })
      .png({ compressionLevel: 0 })
      .toBuffer(),
  );
  await writeFile(markup, '<img src="file://' + image + '" style="width:64px"><p>From disk</p>');
  const replaced = await call(store, "write_html", {
    fileId,
    targetNodeId: board.id,
    mode: "replace-children",
    htmlPath: markup,
  });
  assert.deepEqual(
    nodesOf(store, board.id).children.map((c) => c.tag),
    ["img", "p"],
  );
  assert.match(nodesOf(store, replaced.createdNodes[0].id).attrs.src, /^carton-asset:/);
  const shot = await call(store, "get_screenshot", { fileId, nodeId: board.id, output: "file" });
  assert.equal(shot.width, 300);
  assert.ok((await stat(shot.filePath)).size > 100);
  await closeRenderer();
});

test("large files stay fast: small edits, diff history and per-artboard renders", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const fileId = store.read().state.active;
  const photo = await sharp({
    create: { width: 400, height: 400, channels: 3, background: "#5a8" },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  const rows = Array.from(
    { length: 400 },
    (_, i) => '<div style="height:20px;color:#333">Row ' + i + "</div>",
  ).join("");
  const boards = [];
  for (let i = 0; i < 12; i++)
    boards.push(
      await call(store, "create_artboard", {
        fileId,
        name: "Board " + i,
        styles: { width: "400px", height: "800px" },
        html:
          '<img src="data:image/png;base64,' +
          photo.toString("base64") +
          '" style="width:400px;height:400px">' +
          rows,
      }),
    );
  const db = async (sql) =>
    JSON.parse(
      (await run("sqlite3", ["-json", join(dir, "workspace.sqlite"), sql])).stdout || "[]",
    );
  const before = (await db("SELECT max(edit) AS e FROM edit_rows"))[0]?.e ?? 0;
  const started = performance.now();
  for (let i = 0; i < 20; i++) {
    await call(store, "update_styles", {
      fileId,
      updates: [{ nodeIds: [boards[i % 12].id], styles: { opacity: String(0.5 + i / 100) } }],
    });
    // Selection changes between edits rewrite the file's viewer state without history.
    uiAction(store, "select", { fileId, ids: [boards[(i + 1) % 12].id] });
  }
  t.diagnostic("small edit on a 4800-layer file " + ((performance.now() - started) / 20).toFixed(1) + " ms");
  const history = await db(
    "SELECT length(data) AS size FROM edit_rows WHERE edit > " + before + " AND data IS NOT NULL",
  );
  assert.ok(history.length >= 20);
  assert.ok(
    history.every((r) => r.size < 2000),
    "history rows hold diffs: " + history.map((r) => r.size),
  );
  assert.deepEqual(store.verify(), []);
  for (let i = 0; i < 20; i++) store.undo(false, fileId);
  for (const b of boards) assert.equal(nodesOf(store, b.id).styles.opacity, undefined);
  for (let i = 0; i < 20; i++) store.undo(true, fileId);
  assert.equal(nodesOf(store, boards[7].id).styles.opacity, "0.69");
  // Concurrent screenshots of different artboards render each one alone.
  const shots = await Promise.all(
    boards.slice(0, 5).map((b) => call(store, "get_screenshot", { fileId, nodeId: b.id, scale: 0.25 })),
  );
  for (const shot of shots)
    assert.equal(
      (await sharp(Buffer.from(shot.content[0].data, "base64")).metadata()).width,
      100,
    );
  const repeat = performance.now();
  await call(store, "get_screenshot", { fileId, nodeId: boards[0].id, scale: 0.25 });
  t.diagnostic("repeat screenshot " + Math.round(performance.now() - repeat) + " ms");
  await closeRenderer();
});

test("import_url captures several states in one call and scripts capture their own pages", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const fileId = store.read().state.active;
  const source = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Shop</title>
      <style>body{margin:0;font:16px sans-serif} dialog{border:0;background:#fde}</style>
      <main><h1 id="greeting"></h1><button id="checkout">Checkout</button>
      <dialog id="sheet"><p>Pay now</p><input id="card"></dialog></main>
      <script>
        greeting.textContent = (document.cookie.match(/name=(\\w+)/)||[])[1] || "Guest";
        greeting.textContent += " " + navigator.language;
        checkout.onclick = () => sheet.showModal();
      </script>`);
  });
  await new Promise((ok) => source.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => source.close(ok)));
  const address = "http://127.0.0.1:" + source.address().port + "/";
  const result = await call(store, "import_url", {
    fileId,
    url: address,
    name: "Shop",
    locale: "ar-OM",
    cookies: [{ name: "name", value: "Sara" }],
    viewports: [{ width: 400, height: 300 }],
    states: [
      { name: "Closed" },
      {
        name: "Paying",
        steps: [
          { action: "click", selector: "#checkout" },
          { action: "fill", selector: "#card", value: "4242" },
        ],
      },
    ],
  });
  assert.deepEqual(
    result.boards.map((b) => b.name),
    ["Shop · Closed · 400×300", "Shop · Paying · 400×300"],
  );
  const texts = (id) =>
    [...walk(nodesOf(store, id))].flatMap(({ n }) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.match(texts(result.boards[0].id), /Sara ar-OM/);
  assert.doesNotMatch(texts(result.boards[0].id), /4242/);
  assert.match(texts(result.boards[1].id), /4242/);
  await assert.rejects(
    call(store, "import_url", {
      fileId,
      url: address,
      steps: [{ action: "click", selector: "#missing", timeout: 300 }],
    }),
    /Step 1 \(click\) failed/,
  );

  // A script's own Playwright page is captured into the running editor.
  process.env.CARTON_HOME = dir;
  t.after(() => delete process.env.CARTON_HOME);
  const { server } = await serve(store);
  t.after(() => new Promise((ok) => server.close(ok)));
  const port = 9300 + Math.floor(Math.random() * 500);
  const browser = await chromium.launch({
    executablePath: chromePath(),
    args: ["--remote-debugging-port=" + port],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 280 } });
  await page.goto(address);
  await page.click("#checkout");
  const own = await captureToCarton(page, { fileId, selector: "dialog", name: "Sheet" });
  await closeCapture();
  assert.equal(own.boards[0].name, "Sheet · 360×280");
  assert.ok(own.boards[0].difference < 5, "difference " + own.boards[0].difference);
  assert.match(texts(own.boards[0].id), /Pay now/);
  // The same capture from a shell, selecting the tab by URL.
  const cli = fileURLToPath(new URL("../bin/carton.js", import.meta.url));
  const { stdout } = await run(
    process.execPath,
    [cli, "capture", "--cdp", String(port), "--url", "127.0.0.1", "--selector", "h1", "--no-compare"],
    { env: { ...process.env, CARTON_HOME: dir } },
  );
  const shell = JSON.parse(stdout);
  assert.match(texts(shell.boards[0].id), /Sara|Guest/);
  assert.equal(shell.boards[0].difference, null);
});
