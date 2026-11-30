import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";
import * as css from "css-tree";
import { captureDOM } from "./capture-dom.js";
import { chromePath } from "./render.js";
import {
  designDocument,
  designTags,
  designAttributes,
  ensure,
  html,
  node,
  uid,
} from "./document.js";
import { getFile, getPage } from "./resources.js";
import { nodeTools } from "./nodes.js";

const defaultViewports = [{ width: 1440, height: 900 }];
const dimension = { type: "integer", minimum: 1, maximum: 4096 };
const stepActions = [
  "click",
  "fill",
  "press",
  "select",
  "check",
  "uncheck",
  "hover",
  "waitFor",
  "wait",
  "goto",
  "scroll",
  "evaluate",
];
const stepsSchema = {
  type: "array",
  maxItems: 50,
  description:
    "Interactions to run after the page is ready and before capture, such as opening a dialog or filling a form. Selectors use Playwright syntax, e.g. 'button:has-text(\"Checkout\")' or 'role=button[name=\"Pay\"]'.",
  items: {
    type: "object",
    properties: {
      action: { type: "string", enum: stepActions },
      selector: { type: "string", maxLength: 2048 },
      value: { type: "string", maxLength: 10000, description: "Text for fill, option value for select." },
      key: { type: "string", maxLength: 64, description: "Key for press, e.g. Enter." },
      url: { type: "string", maxLength: 4096, description: "URL for goto, absolute or relative to the page." },
      state: { type: "string", enum: ["visible", "hidden", "attached", "detached"] },
      ms: { type: "integer", minimum: 0, maximum: 10000, description: "Milliseconds for wait." },
      script: { type: "string", maxLength: 20000, description: "JavaScript expression for evaluate." },
      timeout: { type: "integer", minimum: 100, maximum: 30000, description: "Milliseconds to wait for the selector. Default 10000." },
    },
    required: ["action"],
    additionalProperties: false,
  },
};
export const importURLTool = {
  name: "import_url",
  title: "Import a web page or component",
  description:
    "Open a running HTTP(S) route in a fresh Chromium session on the Carton host. Capture its visible viewport or a CSS-selected element as editable layers. Each viewport creates one artboard. Use boards[].id with get_tree_summary, get_screenshot, or other node tools. All boards are added in a single undo step.",
  inputSchema: {
    type: "object",
    properties: {
      url: {
        type: "string",
        minLength: 1,
        description:
          "Page URL reachable from Carton, including a local Next.js or Vite dev server.",
      },
      fileId: {
        type: "string",
        minLength: 1,
        description: "Destination file. Defaults to the active file.",
      },
      pageId: {
        type: "string",
        minLength: 1,
        description:
          "Destination page. Defaults to the active page in that file.",
      },
      selector: {
        type: "string",
        maxLength: 2048,
        description:
          "CSS selector for the element to capture. Omit to capture the visible viewport.",
      },
      readySelector: {
        type: "string",
        maxLength: 2048,
        description:
          "Wait for this CSS selector to become visible before capture.",
      },
      viewports: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        default: defaultViewports,
        description: "Viewport dimensions in CSS pixels, in capture order.",
        items: {
          type: "object",
          properties: { width: dimension, height: dimension },
          required: ["width", "height"],
          additionalProperties: false,
        },
      },
      name: {
        type: "string",
        maxLength: 64,
        description: "Artboard name. Defaults to the page title. The viewport size is appended.",
      },
      steps: stepsSchema,
      states: {
        type: "array",
        minItems: 1,
        maxItems: 24,
        description:
          "Capture several states of the route in one call. Each state loads the page in a fresh session, runs its steps, and makes one artboard per viewport. At most 48 artboards.",
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 64 },
            steps: stepsSchema,
            selector: { type: "string", maxLength: 2048 },
            readySelector: { type: "string", maxLength: 2048 },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      storageState: {
        type: "string",
        description:
          "Absolute path of a Playwright storageState JSON file with cookies and localStorage, e.g. from a signed-in test run.",
      },
      cookies: {
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            value: { type: "string" },
            url: { type: "string" },
            domain: { type: "string" },
            path: { type: "string" },
          },
          required: ["name", "value"],
          additionalProperties: false,
        },
      },
      headers: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Extra HTTP request headers.",
      },
      locale: { type: "string", maxLength: 35, description: "Browser locale, e.g. ar-OM." },
      timezoneId: { type: "string", maxLength: 64 },
      colorScheme: { type: "string", enum: ["light", "dark", "no-preference"] },
    },
    required: ["url"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      fileId: { type: "string" },
      pageId: { type: "string" },
      boards: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            difference: {
              type: "number",
              description:
                "Percentage of sampled pixels whose color changed materially in the imported artboard.",
            },
            warnings: { type: "array", items: { type: "string" } },
          },
          required: ["id", "name", "difference", "warnings"],
        },
      },
    },
    required: ["fileId", "pageId", "boards"],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

const maxBytes = 32 * 1024 * 1024;
const boardStyles = (width, height, backdrop) => ({
  display: "block",
  width: width + "px",
  height: height + "px",
  overflow: "hidden",
  contain: "layout paint",
  background: backdrop,
});

function imageSize(box) {
  const width = Math.ceil(box.width),
    height = Math.ceil(box.height);
  ensure(
    width > 0 &&
      height > 0 &&
      width <= 16384 &&
      height <= 16384 &&
      width * height <= 16000000,
    "Choose a visible region under 16 megapixels and 16,384 px per side",
  );
  return { width, height };
}

function assetReader(responses) {
  const cache = new Map();
  let bytes = 0;
  return async function read(url, kind) {
    if (!url) return null;
    if (cache.has(url)) return cache.get(url);
    let src;
    if (url.startsWith("data:")) {
      if (
        kind === "image" &&
        /^data:image\/(png|webp|jpeg|gif|avif|svg\+xml)[;,]/i.test(url)
      )
        src = url;
      if (
        kind === "font" &&
        /^data:(?:font\/[-\w]+|application\/(?:font-woff|octet-stream));base64,[\w+/=]+$/i.test(
          url,
        )
      )
        src = url;
    } else {
      const response = responses.get(url.split("#")[0]);
      if (!response?.ok() || response.request().resourceType() !== kind)
        return null;
      const headers = response.headers();
      const mime = headers["content-type"]?.split(";")[0].toLowerCase();
      if (
        kind === "image" &&
        !/^image\/(png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon|bmp)$/.test(
          mime,
        )
      )
        return null;
      ensure(
        Number(headers["content-length"] || 0) <= maxBytes,
        "Source asset is too large",
      );
      let body;
      try {
        body = await response.body();
      } catch {
        return null;
      }
      ensure(body.length <= maxBytes, "Source asset is too large");
      src =
        "data:" +
        (kind === "font" ? "application/octet-stream" : mime) +
        ";base64," +
        body.toString("base64");
    }
    if (!src) return null;
    bytes += src.length;
    ensure(
      bytes <= maxBytes,
      "Capture exceeds 32 MB of embedded assets. Choose a smaller element.",
    );
    cache.set(url, src);
    return src;
  };
}

async function captureFonts(faces, read, warnings, usedFamilies) {
  const fonts = [],
    aliases = new Map();
  for (const face of faces) {
    const family = face.fontFamily.replace(/^["']|["']$/g, "");
    if (!usedFamilies.has(family.toLowerCase())) continue;
    // Chromium reports the resolved URL for the loaded face.
    const urls = [
      face.src,
      ...Array.from(
        face.src.matchAll(/url\(["']?([^"')]+)["']?\)/gi),
        (m) => m[1],
      ),
    ];
    let src;
    for (const url of urls) if ((src = await read(url, "font"))) break;
    if (!src) {
      warnings.add("Could not embed font " + family);
      continue;
    }
    const descriptor = (value, fallback) =>
      /^[\w .%+,\-]+$/.test(value) ? value : fallback;
    fonts.push({
      original: family,
      src,
      weight: descriptor(face.fontWeight, "normal"),
      style: descriptor(face.fontStyle, "normal"),
      stretch: descriptor(face.fontStretch, "normal"),
      range: descriptor(face.unicodeRange, "U+0-10FFFF"),
    });
  }
  for (const family of new Set(fonts.map((f) => f.original))) {
    const group = fonts.filter((f) => f.original === family);
    const digest = createHash("sha256")
      .update(JSON.stringify(group))
      .digest("hex")
      .slice(0, 16);
    aliases.set(family.toLowerCase(), "CartonFont_" + digest);
  }
  return {
    aliases,
    fonts: fonts.map(({ original, ...f }) => ({
      family: aliases.get(original.toLowerCase()),
      ...f,
    })),
  };
}

function families(value = "") {
  return (
    value
      .match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,]+/g)
      ?.map((v) => v.trim()) || []
  );
}
const familyKey = (name) => name.replace(/^["']|["']$/g, "").toLowerCase();

// Run agent-supplied interactions in order. Errors name the failing step.
async function runSteps(page, steps = []) {
  for (const [i, step] of steps.entries()) {
    const target = () =>
      page.locator(ensure(step.selector, "Step " + (i + 1) + " needs a selector")).first();
    const options = { timeout: step.timeout ?? 10000 };
    try {
      switch (step.action) {
        case "click":
          await target().click(options);
          break;
        case "fill":
          await target().fill(step.value ?? "", options);
          break;
        case "press":
          if (step.selector) await target().press(step.key, options);
          else await page.keyboard.press(step.key);
          break;
        case "select":
          await target().selectOption(step.value ?? "", options);
          break;
        case "check":
          await target().check(options);
          break;
        case "uncheck":
          await target().uncheck(options);
          break;
        case "hover":
          await target().hover(options);
          break;
        case "waitFor":
          await target().waitFor({ ...options, state: step.state || "visible" });
          break;
        case "wait":
          await page.waitForTimeout(Math.min(step.ms ?? 500, 10000));
          break;
        case "goto": {
          const url = new URL(ensure(step.url, "goto needs a url"), page.url());
          ensure(["http:", "https:"].includes(url.protocol), "goto needs an HTTP(S) URL");
          await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20000 });
          break;
        }
        case "scroll":
          if (step.selector) await target().scrollIntoViewIfNeeded(options);
          else await page.evaluate((y) => scrollTo(0, y), Number(step.value) || 0);
          break;
        case "evaluate":
          await page.evaluate(ensure(step.script, "evaluate needs a script"));
          break;
        default:
          throw new Error("Unknown action");
      }
    } catch (e) {
      throw new Error(
        "Step " + (i + 1) + " (" + step.action + ") failed: " + e.message.split("\n")[0],
      );
    }
  }
  // Let transitions started by the last step settle.
  if (steps.length) await page.waitForTimeout(150);
}

async function newSession(browser, options, viewport) {
  let storageState;
  if (options.storageState) {
    ensure(isAbsolute(options.storageState), "storageState must be an absolute path");
    storageState = JSON.parse(await readFile(options.storageState, "utf8"));
  }
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    reducedMotion: "reduce",
    ...(storageState ? { storageState } : {}),
    ...(options.headers ? { extraHTTPHeaders: options.headers } : {}),
    ...(options.locale ? { locale: options.locale } : {}),
    ...(options.timezoneId ? { timezoneId: options.timezoneId } : {}),
    ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
  });
  if (options.cookies?.length)
    await context.addCookies(
      options.cookies.map((c) => (c.url || c.domain ? c : { ...c, url: options.url })),
    );
  return context.newPage();
}

// Capture a page as an editable layer tree. With existingPage, capture that page as it is;
// otherwise open options.url in a new session. Without a preview browser the visual
// difference is not measured.
export async function captureViewport(browser, options, viewport, existingPage, preview = browser) {
  const page = existingPage || (await newSession(browser, options, viewport));
  const cdp = await page.context().newCDPSession(page);
  const timeout = setTimeout(() => cdp.detach().catch(() => {}), 60000);
  const responses = new Map(),
    faces = [];
  const read = assetReader(responses);
  const recordResponse = (r) => {
    if (!r.ok() || !["image", "font"].includes(r.request().resourceType()))
      return;
    for (let request = r.request(); request; request = request.redirectedFrom())
      responses.set(request.url(), r);
  };
  try {
    page.on("response", recordResponse);
    cdp.on("CSS.fontsUpdated", ({ font }) => {
      if (font) faces.push(font);
    });
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    if (existingPage) {
      // Already-loaded resources predate our Playwright response listener.
      const { frameTree } = await cdp.send("Page.getResourceTree");
      for (const resource of frameTree.resources) {
        const kind = resource.type.toLowerCase();
        if (!["image", "font"].includes(kind)) continue;
        responses.set(resource.url, {
          ok: () => true,
          request: () => ({ resourceType: () => kind }),
          headers: () => ({ "content-type": resource.mimeType }),
          body: async () => {
            const { content, base64Encoded } = await cdp.send(
              "Page.getResourceContent",
              {
                frameId: frameTree.frame.id,
                url: resource.url,
              },
            );
            return Buffer.from(content, base64Encoded ? "base64" : "utf8");
          },
        });
      }
    } else {
      const response = await page.goto(options.url, {
        waitUntil: "domcontentloaded",
        timeout: options.navigationTimeout ?? 20000,
      });
      ensure(
        response?.ok(),
        "Page returned HTTP " + (response?.status() || "error"),
      );
      if (options.checkPreview) await options.checkPreview(page);
    }
    const waitVisible = async (selector) => {
      if (!selector) return;
      await page
        .locator("css=" + selector)
        .first()
        .waitFor({ state: "visible", timeout: 10000 });
    };
    await waitVisible(options.readySelector);
    await runSteps(page, options.steps);
    await waitVisible(options.selector);
    await page.waitForLoadState("load", { timeout: 4000 }).catch(() => {});
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "carton-capture",
    });
    const run = async (fn, argument) => {
      const { result, exceptionDetails } = await cdp.send(
        "Runtime.callFunctionOn",
        {
          functionDeclaration: fn.toString(),
          executionContextId,
          arguments: [{ value: argument }],
          returnByValue: true,
          awaitPromise: true,
        },
      );
      if (exceptionDetails)
        throw new Error(
          exceptionDetails.exception?.description?.split("\n")[0] ||
            exceptionDetails.text,
        );
      return result.value;
    };
    if (!existingPage)
      await run(async function (selector) {
        const root = selector
          ? document.querySelector(selector)
          : document.documentElement;
        if (selector)
          root?.scrollIntoView({ block: "start", behavior: "instant" });
        for (const img of root?.querySelectorAll('img[loading="lazy"]') || [])
          img.loading = "eager";
        const images = root
          ? [
              ...root.querySelectorAll("img"),
              ...(root.matches("img") ? [root] : []),
            ]
          : [];
        await Promise.race([
          Promise.allSettled([
            document.fonts.ready,
            ...images.map((img) => img.decode()),
          ]),
          new Promise((ok) => setTimeout(ok, 4000)),
        ]);
        for (const a of document.getAnimations()) a.pause();
        await new Promise((ok) =>
          requestAnimationFrame(() => requestAnimationFrame(ok)),
        );
      }, options.selector);
    const {
      tree,
      bounds,
      backdrop,
      title,
      warnings: initialWarnings,
    } = await run(captureDOM, {
      selector: options.selector,
      prefix: "c" + uid() + "-",
      tags: [...designTags],
      attributes: [...designAttributes],
    });
    const { width, height } = imageSize(bounds);
    viewport ||= await run(function () {
      return { width: innerWidth, height: innerHeight };
    });
    // CDP clips use document coordinates and also cover elements taller than the viewport.
    async function screenshot(box) {
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { ...box, scale: 1 },
      });
      return Buffer.from(data, "base64");
    }
    const original = await screenshot(bounds);
    const warnings = new Set(initialWarnings);
    const usedFamilies = new Set();
    function collect(n) {
      for (const family of families(n.styles["font-family"]))
        usedFamilies.add(familyKey(family));
      for (const child of n.children)
        if (typeof child !== "string") collect(child);
    }
    collect(tree);
    const { fonts, aliases } = await captureFonts(
      faces,
      read,
      warnings,
      usedFamilies,
    );
    async function localPaint(value) {
      const ast = css.parse(value, { context: "value" });
      const urls = [];
      css.walk(ast, (n) => {
        if (n.type === "Url" && !n.value.startsWith("#")) urls.push(n);
      });
      for (const item of urls) {
        const src = await read(item.value, "image");
        if (!src) {
          warnings.add(
            "An external paint or background image could not be embedded",
          );
          return "none";
        }
        item.value = src;
      }
      return css.generate(ast);
    }
    let storedBytes = 0;
    async function convert(raw) {
      const { tag, styles, attrs, children } = raw;
      if (aliases.size)
        styles["font-family"] = families(styles["font-family"])
          .map((f) => aliases.get(familyKey(f)) || f)
          .join(", ");
      for (const [key, value] of Object.entries(styles))
        if (value.includes("url(")) styles[key] = await localPaint(value);
      for (const key of ["fill", "stroke", "clip-path", "mask"])
        if (attrs[key]?.includes("url("))
          attrs[key] = await localPaint(attrs[key]);
      if (raw.raster) {
        attrs.src = await read(raw.image, "image");
        if (!attrs.src && raw.raster.width > 0 && raw.raster.height > 0) {
          imageSize(raw.raster);
          const image = await screenshot(raw.raster);
          attrs.src = "data:image/png;base64," + image.toString("base64");
          Object.assign(styles, {
            width: raw.raster.width + "px",
            height: raw.raster.height + "px",
            "box-sizing": "border-box",
            padding: "0",
            border: "none",
            background: "none",
            "object-fit": "fill",
          });
          if (raw.image)
            warnings.add(
              raw.name.slice(0, 64) + " captured as an image from the screen",
            );
        }
        if (!attrs.src) delete attrs.src;
      }
      storedBytes += Buffer.byteLength(JSON.stringify([styles, attrs]));
      ensure(
        storedBytes <= maxBytes,
        "Captured artboard exceeds 32 MB. Choose a smaller element.",
      );
      const items = [];
      const mixed = children.some((child) => typeof child !== "string");
      for (const child of children) {
        if (typeof child !== "string") items.push(await convert(child));
        else if (mixed && child.trim() && !["text", "tspan"].includes(tag))
          items.push(node("span", child.trim().slice(0, 50), {}, [child]));
        else items.push(child);
      }
      return node(tag, raw.name.slice(0, 80), styles, items, attrs);
    }
    const layer = await convert(tree);
    const styles = boardStyles(width, height, backdrop);
    const sample = node("div", "Capture", styles, [layer]);
    const markup = designDocument(html(sample), [], "", fonts);
    ensure(
      Buffer.byteLength(markup) <= maxBytes,
      "Captured artboard exceeds 32 MB. Choose a smaller element.",
    );
    let difference = null;
    const previewPage = preview && (await preview.newPage({ viewport: { width, height } }));
    if (previewPage) try {
      await previewPage.setContent(markup, { timeout: 10000 });
      await previewPage.evaluate(() => document.fonts.ready);
      const rendered = await previewPage.screenshot({ timeout: 10000 });
      const pixels = (buffer) =>
        sharp(buffer)
          .resize(
            Math.min(width, 1000),
            Math.min(height, Math.round((1000 * height) / width)) || 1,
            { fit: "fill" },
          )
          .removeAlpha()
          .raw()
          .toBuffer();
      const a = await pixels(original),
        b = await pixels(rendered);
      let changed = 0;
      for (let i = 0; i < a.length; i += 3)
        if (
          Math.max(
            Math.abs(a[i] - b[i]),
            Math.abs(a[i + 1] - b[i + 1]),
            Math.abs(a[i + 2] - b[i + 2]),
          ) > 16
        )
          changed++;
      difference = Number(((changed * 300) / a.length).toFixed(2));
    } finally {
      await previewPage.close();
    }
    return {
      layer,
      fonts,
      styles,
      name:
        (options.name || options.boardName || title || new URL(page.url()).hostname).slice(
          0,
          64,
        ) +
        (options.stateName ? " · " + options.stateName : "") +
        " · " +
        viewport.width +
        "×" +
        viewport.height,
      difference,
      warnings: [...warnings],
    };
  } finally {
    clearTimeout(timeout);
    page.off("response", recordResponse);
    await cdp.detach().catch(() => {});
    if (!existingPage) await page.context().close();
  }
}

export async function importURL(store, args, session = "") {
  const url = new URL(args.url);
  ensure(
    ["http:", "https:"].includes(url.protocol),
    "Enter an HTTP or HTTPS URL",
  );
  const { viewports = defaultViewports } = args;
  ensure(
    Array.isArray(viewports) && viewports.length > 0 && viewports.length <= 4,
    "Choose one to four viewport sizes",
  );
  for (const size of viewports)
    ensure(
      [size?.width, size?.height].every(
        (v) => Number.isInteger(v) && v > 0 && v <= 4096,
      ),
      "Viewport dimensions must be between 1 and 4096 px",
    );
  for (const selector of [args.selector, args.readySelector])
    ensure(
      selector == null ||
        (typeof selector === "string" && selector.length <= 2048),
      "Enter a valid CSS selector",
    );
  const file = getFile(store.read().state, args.fileId);
  const pageId = getPage(file, args.pageId).id;
  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    chromiumSandbox: true,
  });
  const states = args.states?.length ? args.states : [null];
  ensure(states.length * viewports.length <= 48, "Capture at most 48 artboards per call");
  const jobs = states.flatMap((state) =>
    viewports.map((viewport) => [
      state
        ? {
            ...args,
            steps: [...(args.steps || []), ...(state.steps || [])],
            selector: state.selector ?? args.selector,
            readySelector: state.readySelector ?? args.readySelector,
            stateName: state.name,
          }
        : args,
      viewport,
    ]),
  );
  // A few sessions at a time keeps a local dev server responsive.
  const captures = new Array(jobs.length);
  let next = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(3, jobs.length) }, async () => {
        while (next < jobs.length) {
          const i = next++;
          captures[i] = await captureViewport(browser, ...jobs[i]);
        }
      }),
    );
  } finally {
    await browser.close();
  }

  return saveCaptures(store, file.id, pageId, captures, session);
}

function saveCaptures(store, fileId, pageId, captures, session) {
  return store.change((state) => {
    const f = getFile(state, fileId),
      dest = getPage(f, pageId);
    const boards = [];
    for (const capture of captures) {
      const { id } = nodeTools(f, session).create_artboard({
        name: capture.name,
        styles: capture.styles,
        pageId,
      });
      dest.root.children.at(-1).children.push(capture.layer);
      for (const font of capture.fonts) {
        f.fonts ||= [];
        if (
          !f.fonts.some(
            (existing) =>
              existing.family === font.family &&
              existing.src === font.src &&
              existing.weight === font.weight &&
              existing.style === font.style &&
              existing.stretch === font.stretch &&
              existing.range === font.range,
          )
        )
          f.fonts.push(font);
      }
      boards.push({
        id,
        name: capture.name,
        difference: capture.difference,
        warnings: capture.warnings,
      });
    }
    if (!session && f.activePage === pageId)
      f.selection = boards.map((b) => b.id);
    f.updatedAt = Date.now();
    return { fileId: f.id, pageId, boards };
  });
}

export const captureElementTool = {
  ...importURLTool,
  name: "capture_element",
  title: "Capture an element from an open browser tab",
  description:
    "Capture a CSS-selected element in its current state from an agent-controlled Chromium tab on the Carton host. Uses the tab's existing viewport and session. Supply the browser's DevTools port and pick the tab by targetId or targetUrl. Returns editable artboard IDs. Scripts can use captureToCarton() or `carton capture` instead.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["debugPort", "selector"],
    properties: {
      debugPort: {
        type: "integer",
        minimum: 1,
        maximum: 65535,
        description:
          "Loopback DevTools port of the browser controlled by the agent.",
      },
      targetId: {
        type: "string",
        minLength: 1,
        description:
          "Exact Chromium page target ID from /json/list on that port.",
      },
      targetUrl: {
        type: "string",
        minLength: 1,
        description:
          "Part of the tab's URL, used when targetId is omitted. With neither, the only open HTTP(S) tab is used.",
      },
      selector: {
        ...importURLTool.inputSchema.properties.selector,
        minLength: 1,
        description: "CSS selector of the element in this tab.",
      },
      name: importURLTool.inputSchema.properties.name,
      fileId: importURLTool.inputSchema.properties.fileId,
      pageId: importURLTool.inputSchema.properties.pageId,
    },
  },
};

// Find the tab to capture in a browser reached over CDP.
export async function findTarget(remote, { targetId, targetUrl } = {}) {
  const matches = [];
  for (const page of remote.contexts().flatMap((context) => context.pages())) {
    if (targetId) {
      const cdp = await page.context().newCDPSession(page);
      let targetInfo;
      try {
        ({ targetInfo } = await cdp.send("Target.getTargetInfo"));
      } finally {
        await cdp.detach();
      }
      if (targetInfo.targetId === targetId) return page;
    } else if (/^https?:/.test(page.url()) && (!targetUrl || page.url().includes(targetUrl)))
      matches.push(page);
  }
  ensure(!targetId && matches.length, "Page target not found on the supplied browser port");
  ensure(
    matches.length === 1,
    "Several tabs match: " +
      matches.map((p) => p.url()).join(", ") +
      ". Pass targetId or a more specific targetUrl.",
  );
  return matches[0];
}

export async function captureElement(store, args, session) {
  const file = getFile(store.read().state, args.fileId);
  const pageId = getPage(file, args.pageId).id;
  const remote = await chromium.connectOverCDP(
    "http://127.0.0.1:" + args.debugPort,
    { noDefaults: true, timeout: 5000 },
  );
  try {
    const page = await findTarget(remote, args);
    ensure(/^https?:/.test(page.url()), "Select an HTTP or HTTPS application tab");
    const preview = await chromium.launch({
      executablePath: chromePath(),
      headless: true,
      chromiumSandbox: true,
    });
    try {
      const capture = await captureViewport(preview, args, null, page);
      return saveCaptures(store, file.id, pageId, [capture], session);
    } finally {
      await preview.close();
    }
  } finally {
    // For a connectOverCDP client this disconnects our transport.
    await remote.close();
  }
}
