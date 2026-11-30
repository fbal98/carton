import { existsSync } from "node:fs";
import {
  cp,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensure } from "./document.js";
import { getFile, getPage } from "./resources.js";
import { importURL, importURLTool } from "./url-import.js";

const common = importURLTool.inputSchema.properties;
const pathField = (description) => ({
  type: "string",
  minLength: 1,
  description,
});
export const importComponentTool = {
  ...importURLTool,
  name: "import_component",
  title: "Import a React component from project files",
  description:
    "Render a trusted local React source file with its installed project dependencies and capture editable Carton artboards. Supports Vite, React previews and stories, and Next.js page routes. Supply an absolute componentPath or a projectDir and relative componentPath. Returns the same board IDs and fidelity report as import_url.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["componentPath"],
    properties: {
      componentPath: pathField(
        "JS, JSX, TS or TSX component, story, preview, or Next.js page file on the Carton host.",
      ),
      projectDir: pathField(
        "Absolute project root. Inferred from the nearest package.json for an absolute componentPath.",
      ),
      exportName: pathField(
        "React component export. Defaults to default or the filename's named export. Setting this explicitly mounts the component directly.",
      ),
      story: pathField(
        "Story export in a sibling .stories file, or story ID or export from a local storybook-static build.",
      ),
      props: {
        type: "object",
        description:
          "JSON props for the component, or overrides for a source story's args.",
      },
      wrapperPath: pathField(
        "Project-relative React provider or decorator component with a default export that accepts children.",
      ),
      styles: {
        type: "array",
        items: pathField("Project-relative stylesheet"),
        description:
          "Global stylesheet entry points. Defaults to CSS imports found in the app entry or layout.",
      },
      route: pathField(
        "Local Next.js route path, e.g. /products/42. Use for dynamic routes or components that rely on server data and layouts. For a non-page component also supply selector.",
      ),
      selector: {
        ...common.selector,
        description:
          "Optional CSS selector within the preview. Defaults to the rendered component or story; a Next.js page route defaults to the viewport.",
      },
      readySelector: common.readySelector,
      viewports: common.viewports,
      fileId: common.fileId,
      pageId: common.pageId,
    },
  },
};

function nearestProject(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    ensure(
      dirname(dir) !== dir,
      "Could not find package.json. Supply projectDir.",
    );
  }
}

async function projectFile(root, name) {
  const file = await realpath(resolve(root, name));
  const rel = relative(root, file);
  ensure(
    rel &&
      !rel.startsWith(".." + sep) &&
      rel !== ".." &&
      !isAbsolute(rel) &&
      (await stat(file)).isFile(),
    "Choose a file inside the project",
  );
  return rel.split(sep).join("/");
}
const jsExtensions = [".tsx", ".jsx", ".ts", ".js", ".mjs"];
function nextPageRoute(file) {
  const name = file.replace(/^src\//, "").slice(0, -extname(file).length);
  if (name.startsWith("app/") && name.endsWith("/page"))
    return (
      "/" +
      name
        .split("/")
        .slice(1, -1)
        .filter((s) => !/^\(.*\)$/.test(s))
        .join("/")
    );
  if (name.startsWith("pages/") && !/^pages\/(?:api\/|_)/.test(name))
    return (
      "/" +
      name
        .slice(6)
        .split("/")
        .filter((s, i, a) => s !== "index" || i !== a.length - 1)
        .join("/")
    );
}

async function globalStyles(root, provided) {
  if (provided)
    return Promise.all(provided.map((name) => projectFile(root, name)));
  const result = new Set();
  for (const base of [
    "main",
    "index",
    "src/main",
    "src/index",
    "app/layout",
    "src/app/layout",
    "pages/_app",
    "src/pages/_app",
  ]) {
    const entry = jsExtensions
      .map((ext) => join(root, base + ext))
      .find(existsSync);
    if (!entry) continue;
    const source = await readFile(entry, "utf8");
    for (const [, spec] of source.matchAll(
      /\bimport\s*["'](\.[^"']+\.(?:css|scss|sass|less))["']/gm,
    )) {
      result.add(await projectFile(root, resolve(dirname(entry), spec)));
    }
  }
  return [...result];
}

async function viteForProject(root) {
  const req = createRequire(join(root, "package.json"));
  let file;
  try {
    file = req.resolve("vite/package.json");
  } catch {
    return import("vite");
  }
  // Resolve the ESM entry rather than an older version's CommonJS shim.
  const pkg = JSON.parse(await readFile(file, "utf8"));
  const entry = pkg.exports?.["."];
  const esm =
    typeof entry === "string" ? entry : entry?.import?.default || entry?.import;
  return typeof esm === "string"
    ? import(pathToFileURL(resolve(dirname(file), esm)).href)
    : import("vite");
}

function previewEntry({
  file,
  storyFile,
  args,
  styles,
  wrapper,
  annotations,
  storyPackage,
}) {
  const asset = (path) => JSON.stringify("/" + path);
  const imports = styles
    .map((path) => "import " + asset(path) + ";")
    .join("\n");
  const load = storyFile
    ? `
    const stories = await import(${asset(storyFile)});
    const { composeStories, setProjectAnnotations } = await import(${JSON.stringify(storyPackage)});
    ${annotations ? "const config = await import(" + asset(annotations) + "); setProjectAnnotations(config.default || config);" : ""}
    const variants = composeStories(stories);
    const names = Object.keys(variants);
    const name = ${JSON.stringify(args.story || "")} || (names.length === 1 && names[0]);
    if (!name || !names.includes(name)) throw Error("Choose a story export: " + names.join(", "));
    const Component = variants[name];
  `
    : `
    const module = await import(${asset(file)});
    const exportName = ${JSON.stringify(args.exportName || "")} || ('default' in module ? 'default' : ${JSON.stringify(basename(file, extname(file)))});
    const Component = module[exportName];
    if (!Component) throw Error("Choose a component export: " + Object.keys(module).join(", "));
  `;
  return `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    ${imports}
    const root = document.getElementById('carton-root');
    function fail(message) { root.dataset.error = String(message); }
    class Boundary extends React.Component {
      state = {failed:false};
      static getDerivedStateFromError() { return {failed:true}; }
      componentDidCatch(error) { fail(error.message); }
      render() { return this.state.failed ? null : this.props.children; }
    }
    async function start() {
      ${load}
      const Wrapper = ${wrapper ? "(await import(" + asset(wrapper) + ")).default" : "React.Fragment"};
      function Preview() {
        React.useLayoutEffect(() => { root.dataset.mounted = 'yes'; }, []);
        return React.createElement(Wrapper, null, React.createElement(Component, ${JSON.stringify(args.props || {})}));
      }
      createRoot(root).render(React.createElement(Boundary, null, React.createElement(Preview)));
    }
    start().catch(e => fail(e.message));
  `;
}

async function checkReactPreview(page) {
  try {
    await page.waitForFunction(
      () => {
        const root = document.getElementById("carton-root");
        return (
          root?.dataset.error ||
          root?.dataset.mounted ||
          document.querySelector("vite-error-overlay")
        );
      },
      null,
      { timeout: 15000 },
    );
  } catch {
    throw new Error(
      "React preview did not mount. Check the project's dependencies, styles and provider wrapper.",
    );
  }
  const error = await page.evaluate(
    () =>
      document.getElementById("carton-root")?.dataset.error ||
      document
        .querySelector("vite-error-overlay")
        ?.shadowRoot?.textContent?.slice(0, 800),
  );
  ensure(
    !error,
    "Component preview failed: " +
      error +
      ". For a Next.js server component, supply its owning route and selector.",
  );
}

async function sourcePreview(root, file, args, temp) {
  const vite = await viteForProject(root);
  const stem = file.slice(0, -extname(file).length);
  const storyFile = stem.endsWith(".stories")
    ? file
    : !args.exportName &&
      jsExtensions
        .map((ext) => stem + ".stories" + ext)
        .find((path) => existsSync(join(root, path)));
  ensure(
    !args.story || storyFile,
    "No matching source story or built Storybook entry",
  );
  const req = createRequire(join(root, "package.json"));
  let storyPackage;
  if (storyFile) {
    storyPackage = [
      "@storybook/react",
      "@storybook/react-vite",
      "@storybook/nextjs-vite",
      "@storybook/nextjs",
    ].find((name) => {
      try {
        req.resolve(name);
        return true;
      } catch {
        return false;
      }
    });
    ensure(
      storyPackage,
      "Install the project's React Storybook dependencies, build its Storybook, or select a component export with exportName.",
    );
  }

  const wrapper =
    args.wrapperPath && (await projectFile(root, args.wrapperPath));
  const annotations =
    storyFile &&
    jsExtensions
      .map((ext) => ".storybook/preview" + ext)
      .find((path) => existsSync(join(root, path)));
  const script = previewEntry({
    file,
    storyFile,
    args,
    styles: await globalStyles(root, args.styles),
    wrapper,
    annotations,
    storyPackage,
  });
  const mount = "/__carton_component__";
  const entry = mount + "/entry.js";
  const entryId = join(root, "__carton_virtual_entry__.js");
  const server = await vite.createServer({
    root,
    base: "/",
    cacheDir: join(temp, "vite"),
    clearScreen: false,
    logLevel: "error",
    appType: "custom",
    resolve: { dedupe: ["react", "react-dom"], tsconfigPaths: true },
    optimizeDeps: {
      entries: [file, storyFile, wrapper, annotations].filter(Boolean),
      include: [
        "react",
        "react-dom/client",
        "react/jsx-runtime",
        ...(storyPackage ? [storyPackage] : []),
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: true,
      open: false,
      hmr: false,
    },
    plugins: [
      {
        name: "carton-component-preview",
        enforce: "pre",
        resolveId(id) {
          if (id === entry) return entryId;
        },
        load(id) {
          if (id === entryId) return script;
        },
        configureServer(dev) {
          dev.middlewares.use(async (request, response, next) => {
            if (request.url?.split("?")[0] !== mount) return next();
            try {
              const document = await dev.transformIndexHtml(
                mount,
                '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"><div id="carton-root"></div><script type="module" src="' +
                  entry +
                  '"></script></body></html>',
              );
              response.setHeader("Content-Type", "text/html");
              response.end(document);
            } catch (error) {
              next(error);
            }
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    return {
      url: "http://127.0.0.1:" + server.httpServer.address().port + mount,
      selector:
        args.selector ||
        "#carton-root > :only-child, #carton-root:not(:has(> :only-child))",
      checkPreview: checkReactPreview,
      close: () => server.close(),
    };
  } catch (error) {
    await server.close();
    throw error;
  }
}

async function builtStory(root, file, args) {
  const output = join(root, "storybook-static");
  const index = join(output, "index.json");
  if (
    !existsSync(index) ||
    args.exportName ||
    args.props ||
    args.styles ||
    args.wrapperPath
  )
    return;
  const { entries } = JSON.parse(await readFile(index, "utf8"));
  const stem = file.replace(/(?:\.stories)?\.[^.]+$/, "");
  const matches = Object.values(entries || {}).filter(
    (e) =>
      e.type === "story" &&
      (e.componentPath?.replace(/^\.\//, "") === file ||
        e.importPath?.replace(/^\.\//, "").replace(/\.stories\.[^.]+$/, "") ===
          stem),
  );
  if (!matches.length) return;
  const entry = args.story
    ? matches.find(
        (e) =>
          e.id === args.story ||
          e.exportName === args.story ||
          e.name === args.story,
      )
    : matches.length === 1 && matches[0];
  ensure(
    entry,
    "Choose a Storybook story ID: " + matches.map((e) => e.id).join(", "),
  );
  const { preview } = await import("vite");
  const server = await preview({
    root,
    configFile: false,
    logLevel: "error",
    build: { outDir: output },
    preview: { host: "127.0.0.1", port: 0, open: false },
  });
  return {
    url:
      "http://127.0.0.1:" +
      server.httpServer.address().port +
      "/iframe.html?id=" +
      encodeURIComponent(entry.id) +
      "&viewMode=story",
    selector: args.selector || "#storybook-root",
    readySelector: args.readySelector || "#storybook-root > *",
    close: () => server.close(),
  };
}

async function nextPreview(root, route, temp) {
  const copy = join(temp, "app");
  const skip = new Set([
    "node_modules",
    ".git",
    ".next",
    ".turbo",
    "dist",
    "coverage",
    "storybook-static",
  ]);
  const req = createRequire(join(root, "package.json"));
  const deps = req.resolve
    .paths("next")
    .find((path) => existsSync(join(path, "next/package.json")));
  ensure(
    deps,
    "Install this project's Next.js dependencies before importing a route",
  );
  await cp(root, copy, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) =>
      !skip.has(basename(path)) &&
      !resolve(path).startsWith(temp + sep) &&
      resolve(path) !== temp,
  });
  await symlink(deps, join(copy, "node_modules"), "dir");
  const child = fork(
    fileURLToPath(new URL("./next-preview.cjs", import.meta.url)),
    [],
    {
      cwd: copy,
      detached: true,
      execArgv: [],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        NODE_ENV: "development",
        NEXT_TELEMETRY_DISABLED: "1",
      },
    },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      log = (log + chunk).slice(-3000);
    });
  async function close() {
    if (!child.pid) return;
    const exited = new Promise((ok) => child.once("exit", ok));
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    let timer;
    try {
      await Promise.race([
        exited,
        new Promise((ok) => {
          timer = setTimeout(() => {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {}
            ok();
          }, 2500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const port = await new Promise((ok, bad) => {
      const timer = setTimeout(
        () => bad(Error("Next.js preview startup timed out. " + log)),
        60000,
      );
      child.once("error", (err) => {
        clearTimeout(timer);
        bad(err);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        bad(Error("Next.js preview exited. " + log));
      });
      child.once("message", (message) => {
        clearTimeout(timer);
        message.error ? bad(Error(message.error)) : ok(message.port);
      });
    });
    const origin = "http://127.0.0.1:" + port;
    const target = new URL(route, origin);
    ensure(target.origin === origin, "Use a local Next.js route path");
    return { url: target.href, navigationTimeout: 60000, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function importComponent(store, args, session) {
  ensure(
    args.projectDir
      ? isAbsolute(args.projectDir)
      : isAbsolute(args.componentPath),
    "Supply an absolute componentPath or an absolute projectDir with a relative componentPath",
  );
  const root = await realpath(
    args.projectDir || nearestProject(args.componentPath),
  );
  ensure(
    existsSync(join(root, "package.json")),
    "Choose the project directory containing package.json",
  );
  const file = await projectFile(root, args.componentPath);
  ensure(
    jsExtensions.includes(extname(file)),
    "Choose a JS, JSX, TS or TSX component file",
  );
  const dest = getFile(store.read().state, args.fileId);
  const pageId = getPage(dest, args.pageId).id;
  const routeFile = nextPageRoute(file);
  const req = createRequire(join(root, "package.json"));
  let hasNext = false;
  try {
    req.resolve("next/package.json");
    hasNext = true;
  } catch {}
  const route = args.route || (hasNext && routeFile);
  if (route) {
    ensure(
      route.startsWith("/") &&
        !route.startsWith("//") &&
        !route.includes("\\") &&
        !route.includes("["),
      "Supply a concrete local route such as /products/42",
    );
    ensure(
      routeFile || args.selector,
      "Supply selector to capture a component inside its owning route",
    );
    ensure(
      !args.props &&
        !args.story &&
        !args.exportName &&
        !args.wrapperPath &&
        !args.styles,
      "A route uses its own props, styles and providers",
    );
  }
  const temp = await mkdtemp(join(tmpdir(), "carton-component-"));
  let preview;
  try {
    preview = route
      ? await nextPreview(root, route, temp)
      : (await builtStory(root, file, args)) ||
        (await sourcePreview(root, file, args, temp));
    return await importURL(
      store,
      {
        ...args,
        fileId: dest.id,
        pageId,
        ...preview,
        boardName:
          args.story ||
          args.exportName ||
          (route ? route : basename(file, extname(file))),
      },
      session,
    );
  } finally {
    try {
      await preview?.close();
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}
