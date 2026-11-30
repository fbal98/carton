import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { chromium } from "playwright-core";
import { openStore } from "../src/store.js";
import { serve } from "../src/http.js";
import { chromePath } from "../src/render.js";
import { uiAction } from "../src/engine.js";
import baseTools from "../src/catalog.json" with { type: "json" };
const entry = fileURLToPath(new URL("../bin/carton.js", import.meta.url));

test(
  "MCP tools, URL import and vector editing through stdio, HTTP interoperability, visible edits and restart",
  { timeout: 150000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "carton-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = openStore(dir);
    t.after(() => store.close());
    const { server, url, token } = await serve(store);
    t.after(() => new Promise((ok) => server.close(ok)));
    const connect = async () => {
      const c = new Client({ name: "carton-test", version: "1" });
      await c.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [entry, "mcp"],
          env: { ...process.env, CARTON_HOME: dir },
        }),
      );
      return c;
    };
    const client = await connect();
    t.after(() => client.close());
    const catalog = (await client.listTools()).tools;
    assert.equal(baseTools.length, 41);
    assert.equal(catalog.length, baseTools.length + 6);
    assert.ok(
      catalog.some((tool) => tool.name === "import_url" && tool.outputSchema),
    );
    // The server may add optional fields or relax requirements in the base catalog.
    for (const { name, inputSchema } of baseTools) {
      const tool = catalog.find((entry) => entry.name === name);
      assert.ok(tool, name);
      for (const [key, schema] of Object.entries(inputSchema.properties || {})) {
        assert.deepEqual(tool.inputSchema.properties[key], schema, `${name}.${key}`);
      }
      assert.deepEqual(
        (tool.inputSchema.required || []).filter((key) => !inputSchema.required?.includes(key)),
        [],
        name,
      );
    }
    const used = new Set();
    async function tool(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, name + ": " + result.content[0]?.text);
      used.add(name);
      if (result.content[0].type === "image")
        return Buffer.from(result.content[0].data, "base64");
      const text = result.content[0].text;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    const home = await tool("get_basic_info"),
      fileId = home.fileId;
    const local = (name, args) => tool(name, { fileId, ...args });
    const folder = (await tool("create_folder", { name: "Studio" })).folderId;
    const other = (await tool("create_file", { name: "Draft" })).fileId;
    await tool("rename_resource", { resourceId: other, name: "Proof" });
    await tool("move_resources", { resourceIds: [other], parentId: folder });
    await tool("archive_resources", { resourceIds: [folder] });
    assert.equal((await tool("list_resources")).resources.length, 1);
    await tool("unarchive_resources", { resourceIds: [folder] });
    assert.equal(
      (await tool("list_resources", { parentId: folder })).resources[0].name,
      "Proof",
    );
    assert.equal(
      (await tool("open_file", { fileId: other })).fileName,
      "Proof",
    );
    await tool("open_file", { fileId });
    const p = (await local("create_page", { name: "Detail" })).pageId;
    await local("update_pages", { updates: [{ pageId: p, name: "Back" }] });
    await local("arrange_pages", {
      order: [p, { type: "divider" }, home.pageId],
    });
    assert.equal((await local("get_basic_info")).pageId, home.pageId);
    const a = (
      await local("create_artboard", {
        name: "Front",
        styles: { width: "240px", height: "120px" },
      })
    ).id;
    const b = (
      await local("create_artboard", {
        name: "Back",
        pageId: p,
        styles: { width: "100px", height: "50px" },
      })
    ).id;
    await local("create_tokens", {
      tokens: [{ name: "--ink", type: "color", value: "#123456" }],
    });
    const tree = await local("write_html", {
      mode: "insert-children",
      targetNodeId: a,
      html: '<section layer-name="Group"><span style="color:var(--ink)">Edition one</span></section>',
    });
    const [group, text] = tree.createdNodes.map((t) => t.id);
    await local("set_tokens", {
      tokens: [{ name: "--ink", newName: "--color-ink" }],
    });
    assert.match(await local("get_tokens", { format: "css" }), /--color-ink/);
    assert.equal(
      (await local("get_node_info", { nodeId: text })).parentId,
      group,
    );
    assert.equal(
      (await local("get_children", { nodeId: a })).children[0].id,
      group,
    );
    assert.match(
      (await local("get_tree_summary", { nodeId: a })).summary,
      /Edition one/,
    );
    await local("set_text_content", {
      updates: [{ nodeId: text, html: "Second <b>edition</b>" }],
    });
    await local("rename_nodes", {
      updates: [{ nodeId: group, name: "Title group" }],
    });
    await local("update_styles", {
      updates: [{ nodeIds: [text], styles: { fontSize: "22px" } }],
    });
    assert.match(await local("get_jsx", { nodeId: a }), /Second/);
    assert.equal(
      (await local("find_nodes", { textValue: "Second*" })).nodes[0].id,
      text,
    );
    const copy = (await local("duplicate_nodes", { nodes: [{ id: group }] }))
      .duplicatedNodes[0];
    assert.ok(copy.descendantIdMap[text]);
    await local("move_nodes", { moves: [{ nodeId: copy.newId, parentId: b }] });
    await local("delete_nodes", { nodeIds: [copy.newId] });
    const bad = await client.callTool({
      name: "move_nodes",
      arguments: { fileId, moves: [{ nodeId: a, parentId: group }] },
    });
    assert.ok(bad.isError);
    const c = (await local("get_computed_styles", { nodeIds: [text] })).styles[
      text
    ];
    assert.equal(c.color, "rgb(18, 52, 86)");
    assert.equal(c.fontSize, "22px");
    const png = await local("get_screenshot", { nodeId: a, scale: 2 });
    assert.equal((await sharp(png).metadata()).width, 480);
    const img = await sharp({
      create: { width: 5, height: 8, channels: 3, background: "#dd3322" },
    })
      .png()
      .toBuffer();
    const imageId = (
      await local("write_html", {
        mode: "insert-children",
        targetNodeId: a,
        html:
          '<img src="data:image/png;base64,' + img.toString("base64") + '">',
      })
    ).createdNodes[0].id;
    assert.equal(
      (
        await sharp(
          await local("get_fill_image", { nodeId: imageId }),
        ).metadata()
      ).height,
      8,
    );
    const photo = join(dir, "photo.png");
    await writeFile(
      photo,
      await sharp({ create: { width: 300, height: 200, channels: 3, background: "#2255aa" } })
        .png()
        .toBuffer(),
    );
    const inserted = await local("insert_image", { path: photo, width: 150 });
    assert.equal(inserted.height, 100);
    assert.equal((await local("get_node_info", { nodeId: inserted.boardId })).width, 150);
    const formats = ["png", "jpg", "webp", "avif", "pdf", "svg", "mp4", "webm"];
    const outputs = await local("export", {
      nodes: {
        [a]: formats.map((format) => ({
          format,
          scale: "1x",
          durationSeconds: 1,
        })),
      },
    });
    assert.equal(outputs.exports.length, formats.length);
    for (const out of outputs.exports)
      assert.ok((await readFile(out.filePath)).length > 100);
    const combined = await local("export_combined_pdf", { nodeIds: [b, a] });
    assert.equal(
      (
        await PDFDocument.load(await readFile(combined.filePath))
      ).getPageCount(),
      2,
    );
    assert.match(
      await local("get_font_family_info", {
        familyNames: ["DejaVu Sans"],
      }).then(JSON.stringify),
      /DejaVu/,
    );
    assert.match(
      await tool("get_guide", { topic: "paper-mcp-instructions" }),
      /artboard/,
    );
    const browser = await chromium.launch({
      executablePath: chromePath(),
      headless: true,
      chromiumSandbox: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(url + "/#" + token);
    await page.locator('[data-layer="' + a + '"]').click();
    await page
      .getByRole("combobox", { name: "Shader", exact: true })
      .selectOption("mesh");
    await page.frameLocator("#canvas").locator("canvas").waitFor();
    await page
      .getByRole("combobox", { name: "Shader", exact: true })
      .selectOption("none");
    await page
      .frameLocator("#canvas")
      .locator("canvas")
      .waitFor({ state: "detached" });
    // Layers start collapsed; expand the artboard and its group from the keyboard.
    const layers = page.getByRole("tree", { name: "Layers", exact: true });
    await layers.locator('[data-layer="' + a + '"]').press("ArrowRight");
    await layers.locator('[data-layer="' + group + '"]').press("ArrowRight");
    await page.locator('[data-layer="' + text + '"]').click();
    await page
      .locator('#inspector[data-selection="' + text + '"]:not([inert])')
      .waitFor();
    await page
      .getByLabel("Layer name", { exact: true })
      .fill("Edited on canvas");
    await page.getByLabel("Layer name", { exact: true }).press("Enter");
    await page.getByLabel("Layer name", { exact: true }).press("Tab");
    await page
      .locator('[data-layer="' + text + '"]')
      .filter({ hasText: "Edited on canvas" })
      .waitFor();
    assert.equal(
      (await local("get_selection")).selectedNodes[0].name,
      "Edited on canvas",
    );
    await page
      .frameLocator("#canvas")
      .locator('[data-node="' + text + '"]')
      .waitFor();
    await page.getByRole("button", { name: "Comments", exact: true }).click();
    await page.getByRole("button", { name: "+ Add", exact: true }).click();
    await page
      .getByLabel("Message", { exact: true })
      .fill("Please adjust the heading.");
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page
      .locator(".comment")
      .filter({ hasText: "adjust the heading" })
      .waitFor();
    const thread = (await local("list_comment_threads", { nodeId: text }))
      .threads[0];
    assert.equal(
      (await local("get_comment_thread", { commentThreadId: thread.id }))
        .messages.length,
      1,
    );
    assert.equal(
      (await local("list_comment_thread_authors")).authors.length,
      1,
    );
    await local("set_comment_thread_status", {
      commentThreadId: thread.id,
      status: "resolved",
    });
    const source = createServer((req, res) => {
      res
        .writeHead(200, { "Content-Type": "text/html" })
        .end(
          '<!doctype html><title>Plans</title><header>Site header</header><main id="pricing"><h2>Plans</h2><script>setTimeout(() => document.querySelector("h2").id = "ready", 30)</script></main>',
        );
    });
    await new Promise((ok) => source.listen(0, "127.0.0.1", ok));
    t.after(() => new Promise((ok) => source.close(ok)));
    const sourceUrl = "http://127.0.0.1:" + source.address().port;
    const capture = await local("import_url", {
      url: sourceUrl,
      pageId: p,
      selector: "#pricing",
      readySelector: "#ready",
      viewports: [
        { width: 1024, height: 768 },
        { width: 390, height: 844 },
      ],
    });
    assert.equal(capture.fileId, fileId);
    assert.equal(capture.pageId, p);
    assert.equal(capture.boards.length, 2);
    for (const board of capture.boards) {
      const tree = await local("get_tree_summary", { nodeId: board.id });
      assert.match(tree.summary, /Plans/);
      assert.doesNotMatch(tree.summary, /Site header/);
    }
    const capturedLayer = (
      await local("find_nodes", {
        nodeId: capture.boards[0].id,
        textValue: "Plans",
      })
    ).nodes[0];
    await local("set_text_content", {
      updates: [{ nodeId: capturedLayer.id, html: "Updated plans" }],
    });
    assert.equal(
      (await local("get_node_info", { nodeId: capturedLayer.id })).textContent,
      "Updated plans",
    );
    const icon = await local("write_html", {
      targetNodeId: a, mode: "insert-children",
      html: '<svg width="24" height="24" viewBox="0 0 24 24"><path layer-name="Checkmark" d="M2 12L8 18" stroke="black" fill="none"/></svg>',
    });
    const path = icon.createdNodes.find(n => n.name === "Checkmark");
    const attrs = {d:"M2 12L8 18L22 3", stroke:"#237960"};
    await local("update_vector_attributes", {nodeId:path.id,attrs});
    const svg = await local("get_jsx",{nodeId:icon.createdNodes[0].id});
    assert.ok(svg.includes(path.id) && svg.includes(attrs.d) && svg.includes(attrs.stroke));
    await page.frameLocator("#canvas").locator('[data-node="'+path.id+'"][stroke="#237960"]').waitFor();
    const current = store.read().state.resources.find((f) => f.id === fileId);
    assert.ok(
      capture.boards.every((b) =>
        Object.values(current.working).flat().includes(b.id),
      ),
    );
    assert.deepEqual(current.selection, [text]);
    await local("finish_working_on_nodes");
    assert.deepEqual([...used].sort(), catalog.map((t) => t.name).filter(name => !["import_component", "capture_element", "sync_boards"].includes(name)).sort());
    assert.deepEqual(pageErrors, []);
    // No tool mutated the live workspace outside a write.
    assert.deepEqual(store.verify(), []);
    assert.equal((await fetch(url + "/api/state")).status, 401);
    const httpClient = new Client({ name: "carton-http", version: "1" });
    await httpClient.connect(
      new StreamableHTTPClientTransport(new URL(url + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }),
    );
    assert.deepEqual((await httpClient.listTools()).tools, catalog);
    const beforeInvalidImport = store.revision();
    const invalid = await httpClient.callTool({
      name: "import_url",
      arguments: { url: sourceUrl, viewports: [] },
    });
    assert.ok(invalid.isError);
    assert.match(invalid.content[0].text, /viewports/);
    assert.equal(store.revision(), beforeInvalidImport);
    const full = await httpClient.callTool({
      name: "import_url",
      arguments: { url: sourceUrl },
    });
    assert.ok(!full.isError, full.content[0].text);
    assert.deepEqual(full.structuredContent, JSON.parse(full.content[0].text));
    assert.equal(full.structuredContent.pageId, home.pageId);
    const [fullBoard] = full.structuredContent.boards;
    assert.match(fullBoard.name, /1440×900/);
    assert.match(
      (await local("get_tree_summary", { nodeId: fullBoard.id, depth: 8 }))
        .summary,
      /Site header/,
    );
    await httpClient.close();
    const reopened = await connect();
    try {
      const read = await reopened.callTool({
        name: "get_node_info",
        arguments: { fileId, nodeId: text },
      });
      assert.match(read.content[0].text, /Edited on canvas/);
    } finally {
      await reopened.close();
    }
  },
);

test(
  "closed editor discovery, atomic edits, restart, local assets, shaders and vector PDFs",
  { timeout: 45000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "carton-restart-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const client = new Client({ name: "lifecycle", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry, "mcp"],
        // Without an editor the server works on the store directly; this opts out of that.
        env: { ...process.env, CARTON_HOME: dir, CARTON_HEADLESS: "0" },
      }),
    );
    t.after(() => client.close());
    assert.ok(
      (await client.listTools()).tools.some((t) => t.name === "import_url"),
    );
    assert.match(
      (await client.callTool({ name: "get_basic_info", arguments: {} }))
        .content[0].text,
      /closed/,
    );
    const { call } = await import("../src/engine.js");
    const { closeRenderer } = await import("../src/render.js");
    t.after(() => closeRenderer());
    let store = openStore(dir);
    const f = store.read().state.active;
    const run = (name, a = {}) => call(store, name, { fileId: f, ...a });
    const b = await run("create_artboard", {
      name: "Ink proof",
      styles: { width: "200px", height: "100px" },
    });
    const base = store.revision();
    await assert.rejects(
      run("update_styles", {
        updates: [
          { nodeIds: [b.id, "invalid"], styles: { background: "red" } },
        ],
      }),
      /not found/,
    );
    assert.equal(store.revision(), base);
    const path = join(dir, "swatch.png");
    await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#0088aa" },
    })
      .png()
      .toFile(path);
    const {
      createdNodes: [{ id: textId }],
    } = await run("write_html", {
      targetNodeId: b.id,
      mode: "insert-children",
      html: '<span>Printable text</span><img src="paper-asset://' + path + '">',
    });
    await run("rename_nodes", {
      updates: [{ nodeId: textId, name: "Changed" }],
    });
    store.undo();
    assert.equal(
      (await run("get_node_info", { nodeId: textId })).name,
      "Printable text",
    );
    store.undo(true);
    assert.equal(
      (await run("get_node_info", { nodeId: textId })).name,
      "Changed",
    );
    uiAction(store, "shader", { fileId: f, nodeId: b.id, effect: "mesh" });
    const image = await run("get_screenshot", { nodeId: b.id });
    const stats = await sharp(
      Buffer.from(image.content[0].data, "base64"),
    ).stats();
    assert.ok(stats.channels[0].stdev > 8);
    assert.match(await run("get_jsx", { nodeId: b.id }), /<MeshGradient /);
    const rendered = await run("export", {
      nodes: { [b.id]: [{ format: "pdf", scale: "1x" }] },
    });
    const { execFileSync } = await import("node:child_process");
    assert.match(
      execFileSync("pdftotext", [rendered.exports[0].filePath, "-"], {
        encoding: "utf8",
      }),
      /Printable text/,
    );
    store.close();
    store = openStore(dir);
    try {
      assert.equal(
        (await run("get_node_info", { nodeId: textId })).name,
        "Changed",
      );
    } finally {
      store.close();
    }
  },
);
