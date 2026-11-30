import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright-core";
import { chromePath } from "../src/render.js";
import { openStore } from "../src/store.js";
import { serve } from "../src/http.js";

test("an MCP agent imports a React component and an open dialog without a source URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "carton-component-test-"));
  const store = openStore(dir);
  const { server } = await serve(store);
  const source = createServer((_req, res) =>
    res
      .writeHead(200, { "Content-Type": "text/html" })
      .end("<!doctype html><title>Checkout</title>"),
  );
  await new Promise((ok) => source.listen(0, "127.0.0.1", ok));
  const sourceUrl = "http://127.0.0.1:" + source.address().port;
  const client = new Client({ name: "agent-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../bin/carton.js", import.meta.url)),
          "mcp",
        ],
        env: { ...process.env, CARTON_HOME: dir },
      }),
    );
    const { tools } = await client.listTools();
    assert.ok(
      ["import_component", "capture_element"].every((name) =>
        tools.some((tool) => tool.name === name && tool.outputSchema),
      ),
    );
    const fileId = store.read().state.active;
    async function local(name, args = {}) {
      const result = await client.callTool({
        name,
        arguments: { fileId, ...args },
      });
      assert.ok(!result.isError, result.content[0]?.text);
      if (name === "get_jsx") return result.content[0].text;
      return result.structuredContent || JSON.parse(result.content[0].text);
    }
    const project = join(dir, "component-fixture");
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      '{"name":"capture-fixture","type":"module"}',
    );
    await symlink(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(project, "node_modules"),
      "dir",
    );
    await writeFile(
      join(project, "context.js"),
      'import {createContext} from "react"; export const Currency = createContext("?");',
    );
    await writeFile(
      join(project, "Provider.jsx"),
      'import React from "react"; import {Currency} from "./context"; export default function Provider({children}) { return <Currency.Provider value="USD">{children}</Currency.Provider>; }',
    );
    await writeFile(
      join(project, "card.css"),
      ".card{display:flex;padding:8px}@media(max-width:500px){.card{flex-direction:column}}",
    );
    await writeFile(
      join(project, "Card.tsx"),
      'import React, {useContext} from "react"; import {Currency} from "./context"; export function Card({price}: {price:number}) {return <section className="card"><h2>Price {price} {useContext(Currency)}</h2></section>}',
    );
    const component = await local("import_component", {
      projectDir: project,
      componentPath: "Card.tsx",
      exportName: "Card",
      wrapperPath: "Provider.jsx",
      props: { price: 35 },
      styles: ["card.css"],
      viewports: [
        { width: 900, height: 500 },
        { width: 390, height: 500 },
      ],
    });
    assert.equal(component.boards.length, 2);
    for (const [i, board] of component.boards.entries()) {
      assert.match(
        (await local("get_tree_summary", { nodeId: board.id })).summary,
        /Price 35 USD/,
      );
      const root = (await local("get_children", { nodeId: board.id }))
        .children[0];
      const { styles } = await local("get_computed_styles", {
        nodeIds: [root.id],
      });
      assert.equal(styles[root.id].flexDirection, i ? "column" : "row");
    }

    const profile = join(dir, "agent-browser");
    const live = await chromium.launchPersistentContext(profile, {
      executablePath: chromePath(),
      chromiumSandbox: true,
      args: ["--remote-debugging-port=0"],
    });
    try {
      const tab = live.pages()[0];
      await tab.goto(sourceUrl);
      await tab.evaluate(() => {
        const dialog = document.createElement("dialog");
        dialog.innerHTML = "<h2>Confirm order</h2><input>";
        document.body.append(dialog);
        dialog.showModal();
        dialog.querySelector("input").value = "Unsaved choice";
      });
      const cdp = await live.newCDPSession(tab);
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      await cdp.detach();
      const debugPort = Number(
        (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(
          "\n",
        )[0],
      );
      const captured = await local("capture_element", {
        debugPort,
        targetId: targetInfo.targetId,
        selector: "dialog",
      });
      const summary = (
        await local("get_tree_summary", {
          nodeId: captured.boards[0].id,
          depth: 5,
        })
      ).summary;
      assert.match(summary, /Confirm order/);
      const markup = await local("get_jsx", { nodeId: captured.boards[0].id });
      assert.ok(markup.includes("Unsaved choice"));
      assert.equal(
        await tab.locator("dialog[open] input").inputValue(),
        "Unsaved choice",
      );
      assert.equal(live.pages().length, 1);
    } finally {
      await live.close();
    }
  } finally {
    await client.close();
    await new Promise((ok) => server.close(ok));
    await new Promise((ok) => source.close(ok));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
