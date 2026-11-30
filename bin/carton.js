#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { relay, DESKTOP_CLOSED } from "../src/relay.js";
import { openStore, dataDirectory } from "../src/store.js";
import { createMCP } from "../src/protocol.js";
import { serve } from "../src/http.js";
import { uid } from "../src/document.js";

const mode = process.argv[2] || "app";
const usage = `Usage: carton app | carton serve | carton mcp | carton capture [options]

carton capture copies a tab of a browser with a DevTools port into the open editor:
  --cdp <url|port>    DevTools endpoint, e.g. 9222 or http://127.0.0.1:9222 (required)
  --target <id>       Exact page target ID
  --url <text>        Part of the tab's URL, when --target is omitted
  --selector <css>    Element to capture (default: the visible viewport)
  --name <text>       Artboard name
  --file <id>         Destination file (default: the active file)
  --page <id>         Destination page (default: that file's active page)
  --no-compare        Skip measuring the visual difference
Prints the created artboards as JSON.`;
if (!["app", "serve", "mcp", "capture"].includes(mode)) {
  console.log(usage);
  process.exit(mode === "--help" ? 0 : 1);
}
if (mode === "capture") {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      cdp: { type: "string" },
      target: { type: "string" },
      url: { type: "string" },
      selector: { type: "string" },
      name: { type: "string" },
      file: { type: "string" },
      page: { type: "string" },
      "no-compare": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help || !values.cdp) {
    console.log(usage);
    process.exit(values.help ? 0 : 1);
  }
  const { captureFromCDP } = await import("../src/capture.js");
  try {
    const result = await captureFromCDP({
      endpoint: /^\d+$/.test(values.cdp) ? "http://127.0.0.1:" + values.cdp : values.cdp,
      targetId: values.target,
      targetUrl: values.url,
      selector: values.selector,
      name: values.name,
      fileId: values.file,
      pageId: values.page,
      compare: !values["no-compare"],
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
} else if (mode === "mcp") {
  const id = uid(),
    dir = dataDirectory();
  // Calls go to the open editor. With none open, they run on the workspace database directly;
  // SQLite serializes them with an editor that opens later, which then shows the result.
  let local = null;
  const headless = async () => {
    local ??= Promise.all([import("../src/engine.js"), import("../src/render.js")]).then(([engine, render]) => ({
      engine,
      render,
      store: openStore(dir),
    }));
    return local;
  };
  async function invoke(name, args) {
    try {
      return await relay(dir, id, name, args);
    } catch (e) {
      if (e.code !== DESKTOP_CLOSED || process.env.CARTON_HEADLESS === "0") throw e;
    }
    if (name === "disconnect") return {};
    const { engine, store } = await headless();
    // Without an editor nobody sees editing indicators, and none may outlive this process.
    return engine.call(store, name, args, "");
  }
  const server = createMCP(invoke);
  server.onclose = async () => {
    await relay(dir, id, "disconnect", {}).catch(() => {});
    if (local) {
      const { store, render } = await local;
      await render.closeRenderer().catch(() => {});
      store.close();
    }
  };
  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => server.close());
} else {
  const store = openStore();
  const { server, url, token } = await serve(
    store,
    Number(process.env.CARTON_PORT || 0),
  );
  const address = url + "/#" + token;
  if (mode === "serve") {
    console.log(
      "Editor: " +
        address +
        "\nMCP: " +
        url +
        "/mcp (use the editor fragment as a bearer token)",
    );
  } else {
    const electron =
      process.env.CARTON_ELECTRON ||
      (process.env.CARTON_CHROMIUM
        ? null
        : ["/usr/bin/electron43", "/usr/bin/electron"].find(existsSync));
    const chrome =
      process.env.CARTON_CHROMIUM ||
      ["/usr/bin/chromium", "/usr/bin/google-chrome"].find(existsSync);
    const cmd = electron || chrome || "electron";
    const isChrome = !electron && Boolean(chrome);
    const args = isChrome
      ? ["--user-data-dir=" + store.dir + "/chromium", "--app=" + address]
      : [fileURLToPath(new URL("../src/desktop.cjs", import.meta.url))];
    const env = {
      ...process.env,
      NO_AT_BRIDGE: "0",
      CARTON_WINDOW: address,
      CARTON_PROFILE: store.dir + "/desktop",
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(cmd, args, { env, stdio: "inherit" });
    child.once("error", (e) => {
      console.error(e.message);
      server.close();
      process.exitCode = 1;
    });
    child.once("exit", (code) => {
      server.close();
      process.exitCode = code ?? 0;
    });
    process.once("SIGTERM", () => child.kill());
    process.once("SIGINT", () => child.kill());
  }
  server.on("close", () => store.close());
}
