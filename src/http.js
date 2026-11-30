import { announce } from "./relay.js";
import { shaderBundle } from "./shader-bundle.js";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMCP } from "./protocol.js";
import { call, uiAction, snapshot, partText, saveCapture } from "./engine.js";
import { closeRenderer } from "./render.js";

const assets = new Map([
  ["/", ["../ui/index.html", "text/html"]],
  ["/app.js", ["../ui/app.js", "text/javascript"]],
  ["/app.css", ["../ui/app.css", "text/css"]],
  ["/icon.svg", ["../assets/icon.svg", "image/svg+xml"]],
  ["/mark.svg", ["../assets/mark.svg", "image/svg+xml"]],
]);
function requestClosed(res) {
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  return controller.signal;
}
export async function serve(store, port = 0) {
  const token = randomBytes(32).toString("hex"),
    stopping = new AbortController();
  let host,
    // The serialized state for the latest revision, shared by every request that asks for it.
    latest = null;
  // Part texts of recent revisions, so an editor that knows one gets only what changed since.
  const recent = new Map();
  function build() {
    if (latest?.rev === store.revision()) return latest;
    const { parts, ...head } = snapshot(store);
    latest = {
      rev: head.rev,
      head: JSON.stringify(head).slice(0, -1),
      parts: parts.map((p) => ({ id: p.id, text: partText(p) })),
    };
    recent.set(latest.rev, new Map(latest.parts.map((p) => [p.id, p.text])));
    while (recent.size > 12) recent.delete(recent.keys().next().value);
    return latest;
  }
  function stateBody(since) {
    const s = build(),
      old = since === null ? null : recent.get(Number(since)),
      sent = old ? s.parts.filter((p) => old.get(p.id) !== p.text) : s.parts;
    return (
      s.head +
      ',"base":' +
      (old ? Number(since) : "null") +
      ',"order":' +
      JSON.stringify(s.parts.map((p) => p.id)) +
      ',"parts":[' +
      sent.map((p) => p.text).join(",") +
      "]}"
    );
  }
  const server = createServer(async (req, res) => {
    const json = (status, value) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(value));
    };
    try {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== "http://" + host)
      )
        return json(403, { error: "Invalid origin" });
      const url = new URL(req.url, "http://" + host),
        path = url.pathname;
      if (req.method === "GET" && path === "/shaders.js") {
        res.writeHead(200, { "Content-Type": "text/javascript" });
        res.end(await shaderBundle());
        return;
      }
      if (req.method === "GET" && assets.has(path)) {
        const [file, type] = assets.get(path);
        res.writeHead(200, {
          "Content-Type": type,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; frame-src 'self' about:; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        });
        res.end(await readFile(new URL(file, import.meta.url)));
        return;
      }
      // Stored images and fonts, addressed by the SHA-256 of their content.
      const assetPath = path.match(/^\/asset\/([a-f0-9]{64})$/);
      if (req.method === "GET" && assetPath) {
        const parts = store
          .asset(assetPath[1])
          ?.match(/^data:([\w.+-]+\/[\w.+-]+)[^,]*;base64,(.*)$/s);
        if (!parts) return json(404, { error: "Unknown asset" });
        res.writeHead(200, {
          "Content-Type": parts[1],
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          // An SVG opened directly must not run with the editor's origin.
          "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
        });
        res.end(Buffer.from(parts[2], "base64"));
        return;
      }
      if (req.headers.authorization !== "Bearer " + token)
        return json(401, { error: "Carton access token required" });
      if (req.method === "GET" && path === "/api/state") {
        // Let the request that caused the change answer first, and wait briefly for a burst of
        // edits to finish so the editor downloads one state for it, not one per edit.
        const settle = async () => {
          await new Promise((ok) => setImmediate(ok));
          for (let i = 0, rev = store.revision(); i < 8; i++) {
            await new Promise((ok) => setTimeout(ok, 25));
            if (store.revision() === rev) break;
            rev = store.revision();
          }
        };
        const known = url.searchParams.get("rev");
        if (known !== null && known === String(store.revision())) {
          // Long poll: hold the request until the workspace changes.
          if (
            !url.searchParams.has("wait") ||
            !(await store.waitForChange(
              Number(known),
              25000,
              AbortSignal.any([stopping.signal, requestClosed(res)]),
            )) ||
            (await settle(), res.destroyed)
          ) {
            if (!res.destroyed)
              res.writeHead(204, { "Cache-Control": "no-store" }).end();
            return;
          }
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(stateBody(known));
        return;
      }
      if (req.method !== "POST") return json(405, { error: "Use POST" });
      if (!req.headers["content-type"]?.startsWith("application/json"))
        return json(415, { error: "JSON required" });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        // Captures carry their images; 32 MB of assets is about 43 MB of base64.
        if (size > 96 * 1024 * 1024)
          return json(413, { error: "Request too large" });
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (path === "/mcp") {
        const mcp = createMCP((name, args) => call(store, name, args, "http")),
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
        res.on("close", () => mcp.close());
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      if (path === "/api/relay") {
        if (!/^[a-f0-9-]{36}$/.test(body.session))
          return json(400, { error: "Invalid agent session" });
        if (body.name === "disconnect") {
          store.change((s) => {
            for (const f of s.resources)
              if (f.working) delete f.working[body.session];
          }, false);
          return json(200, {});
        }
        if (body.name === "save_capture") return json(200, saveCapture(store, body.args));
        return json(200, await call(store, body.name, body.args, body.session));
      }
      if (path === "/api/tool")
        return json(200, await call(store, body.name, body.args));
      if (path === "/api/editor")
        return json(200, await uiAction(store, body.name, body.args));
      return json(404, { error: "Unknown endpoint" });
    } catch (e) {
      if (!res.headersSent) json(400, { error: e.message });
      else res.end();
    }
  });
  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(port, "127.0.0.1", ok);
  });
  host = "127.0.0.1:" + server.address().port;
  const close = server.close.bind(server);
  server.close = (callback) => {
    stopping.abort();
    close(callback);
    server.closeIdleConnections();
    return server;
  };
  server.on("close", announce(store.dir, "http://" + host, token));
  server.on("close", () => closeRenderer().catch(() => {}));
  return { server, url: "http://" + host, token };
}
