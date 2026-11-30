import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { chromium } from "playwright-core";
import { chromePath } from "../src/render.js";
import { openStore } from "../src/store.js";
import { serve } from "../src/http.js";
import { call, uiAction } from "../src/engine.js";
import { walk } from "../src/document.js";

test("URL import from the editor creates portable, editable viewport variants as one undo step", async () => {
  const dir = await mkdtemp(join(tmpdir(), "carton-url-import-"));
  const store = openStore(dir);
  const font = await readFile(
    execFileSync("fc-match", ["-f", "%{file}", "sans-serif"]).toString(),
  );
  const photo = await sharp({
    create: { width: 12, height: 12, channels: 3, background: "#e6947d" },
  })
    .png()
    .toBuffer();
  let visits = 0;
  const source = createServer((req, res) => {
    if (req.url === "/variants" && ++visits === 2)
      return res
        .writeHead(503, { "content-type": "text/html" })
        .end("<h1>Temporarily unavailable</h1>");
    if (req.url === "/tall")
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          "<!doctype html><style>body{margin:0;background:#374354}header{height:500px}section{height:600px;width:200px;background:linear-gradient(#fed,#639)}canvas{width:50px;height:60px;margin-top:420px;background:#369}</style><header></header><section><canvas></canvas></section>",
        );
    if (req.url === "/font.ttf")
      return res.writeHead(200, { "content-type": "font/ttf" }).end(font);
    if (req.url === "/photo.png")
      return res.writeHead(200, { "content-type": "image/png" }).end(photo);
    res.writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html><title>Inbox</title>
      <style>@font-face{font-family:Fixture;src:url('/font.ttf')} *{box-sizing:border-box}
      body{margin:0;font:16px Fixture,sans-serif}main{display:flex;padding:16px;gap:12px}
      main:before{content:"Today"} h2{margin:0;background-image:url('/photo.png')}
      @media(max-width:500px){main{flex-direction:column}}</style>
      <main><h2>Loading</h2><img src="/photo.png" alt="Photo"><canvas width="10" height="10"></canvas>
      <input value="Draft"><svg viewBox="0 0 8 8" width="8" height="8"><defs><linearGradient id="g"><stop stop-color="red"/></linearGradient></defs><rect width="8" height="8" fill="url(#g)"/></svg></main>
      <script>document.querySelector('canvas').getContext('2d').fillRect(0,0,10,10);
      setTimeout(()=>{const title=document.querySelector('h2');title.textContent='Messages';title.id='ready'},100)</script>`);
  });
  await new Promise((ok) => source.listen(0, "127.0.0.1", ok));
  const address = "http://127.0.0.1:" + source.address().port;
  const { server, url, token } = await serve(store);
  const browser = await chromium.launch({
    executablePath: chromePath(),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage();
    await page.goto(url + "/#" + token);
    await page.getByRole("button", { name: "Import URL" }).click();
    await page.getByLabel("Page URL").fill(address);
    await page
      .getByLabel("Viewport sizes", { exact: false })
      .fill("680x420, 360×520");
    await page.getByLabel("Capture element", { exact: false }).fill("main");
    await page.getByLabel("Wait for element", { exact: false }).fill("#ready");
    await page.locator("#submit").click();
    await page
      .getByRole("heading", { name: "Imported artboards" })
      .waitFor({ timeout: 30000 });
    await page.getByRole("button", { name: "Done" }).click();
    const f = store.inline(store.read().state.resources[0]),
      boards = f.pages[0].root.children;
    assert.equal(boards.length, 2);
    assert.ok(f.fonts?.length, "custom font is stored");
    assert.ok(f.fonts[0].src.startsWith("data:"));
    const gradientIds = [];
    for (const [i, board] of boards.entries()) {
      const [root] = board.children;
      assert.equal(root.styles["flex-direction"], i === 0 ? "row" : "column");
      const layers = [...walk(root)].map((obj) => obj.n);
      const title = layers.find((n) => n.tag === "h2");
      assert.deepEqual(title.children, ["Messages"]);
      assert.match(title.styles["background-image"], /data:image\/png/);
      assert.match(title.styles["font-family"], /CartonFont_/);
      assert.match(
        layers.find((n) => n.name === "Photo").attrs.src,
        /^data:image\/png/,
      );
      assert.match(
        layers.find((n) => n.name === "canvas").attrs.src,
        /^data:image\/png/,
      );
      assert.ok(layers.some((n) => n.children.includes("Draft")));
      assert.ok(layers.some((n) => n.children.includes("Today")));
      const gradient = layers.find((n) => n.tag === "linearGradient");
      gradientIds.push(gradient.attrs.id);
      assert.ok(
        layers
          .find((n) => n.tag === "rect")
          .styles.fill.includes(gradient.attrs.id),
      );
      assert.ok(!JSON.stringify(board).includes(address));
    }
    assert.notEqual(...gradientIds);
    assert.deepEqual(
      f.selection,
      boards.map((b) => b.id),
    );
    const tall = await uiAction(store, "import-url", {
      url: address + "/tall",
      selector: "section",
      viewports: [{ width: 320, height: 250 }],
    });
    assert.ok(
      tall.boards[0].difference < 0.1,
      "offscreen component and its raster layer retain their document coordinates",
    );
    uiAction(store, "undo", {});
    const beforeFailure = store.revision();
    await assert.rejects(
      uiAction(store, "import-url", {
        url: address + "/variants",
        viewports: [
          { width: 400, height: 300 },
          { width: 800, height: 600 },
        ],
      }),
      /503/,
    );
    assert.equal(store.revision(), beforeFailure);
    const sourceClosed = new Promise((ok) => source.close(ok));
    source.closeAllConnections();
    await sourceClosed;
    const heading = [...walk(boards[0])].find(({ n }) => n.tag === "h2").n;
    await call(store, "set_text_content", {
      fileId: f.id,
      updates: [{ nodeId: heading.id, html: "Edited" }],
    });
    assert.deepEqual(
      [...walk(store.read().state.resources[0].pages[0].root)].find(
        ({ n }) => n.id === heading.id,
      ).n.children,
      ["Edited"],
    );
    const shot = await call(store, "get_screenshot", {
      fileId: f.id,
      nodeId: boards[1].id,
    });
    assert.equal(
      (await sharp(Buffer.from(shot.content[0].data, "base64")).metadata())
        .width,
      360,
    );
    uiAction(store, "undo", {});
    uiAction(store, "undo", {});
    assert.equal(
      store.read().state.resources[0].pages[0].root.children.length,
      0,
    );
    uiAction(store, "redo", {});
    assert.equal(
      store.read().state.resources[0].pages[0].root.children.length,
      2,
    );
    const rev = store.revision();
    await assert.rejects(
      uiAction(store, "import-url", { url: "file:///tmp", viewports: [] }),
      /HTTP/,
    );
    assert.equal(store.revision(), rev);
  } finally {
    await browser.close();
    source.closeAllConnections();
    if (source.listening) await new Promise((ok) => source.close(ok));
    await new Promise((ok) => server.close(ok));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
