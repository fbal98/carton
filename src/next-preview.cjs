// Run the project's own Next.js in a disposable project copy.
const { createRequire } = require("node:module");
const { createServer } = require("node:http");
const { join } = require("node:path");
// The parent starts this preview in its own process group.
process.once("disconnect", () => process.kill(-process.pid, "SIGTERM"));
async function start() {
  const next = createRequire(join(process.cwd(), "package.json"))("next");
  let handler;
  const server = createServer((req, res) =>
    handler ? handler(req, res) : res.writeHead(503).end(),
  );
  await new Promise((ok, bad) =>
    server.once("error", bad).listen(0, "127.0.0.1", ok),
  );
  const port = server.address().port;
  const app = next({
    dev: true,
    webpack: true,
    dir: process.cwd(),
    hostname: "127.0.0.1",
    port,
  });
  await app.prepare();
  handler = app.getRequestHandler();
  process.send({ port });
}
start().catch((error) => process.send({ error: error.message }));
