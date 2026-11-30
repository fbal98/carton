// Capture pages that a script or test already drives into the running Carton editor.
//
//   import { captureToCarton } from "/path/to/carton/src/capture.js";
//   await captureToCarton(page, { fileId, pageId, selector: "main", name: "Checkout" });
//
// `page` is a Playwright page from any recent Playwright version.
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { captureViewport, findTarget } from "./url-import.js";
import { chromePath } from "./render.js";
import { relay } from "./relay.js";
import { dataDirectory } from "./store.js";
import { html } from "./document.js";

const session = randomUUID();
let preview = null,
  idle;
// The headless browser that measures visual difference closes itself when captures stop.
function previewBrowser() {
  clearTimeout(idle);
  preview ??= chromium.launch({
    executablePath: chromePath(),
    headless: true,
    chromiumSandbox: true,
  });
  return preview;
}
export async function closeCapture() {
  clearTimeout(idle);
  const pending = preview;
  preview = null;
  if (pending) await (await pending.catch(() => null))?.close().catch(() => {});
}

/**
 * Capture the page's current state as one editable artboard.
 * @param page Playwright Page in the state to capture.
 * @param options.fileId Destination file. Defaults to the editor's active file.
 * @param options.pageId Destination page. Defaults to that file's active page.
 * @param options.selector CSS selector of the element. Defaults to the visible viewport.
 * @param options.name Artboard name. The viewport size is appended.
 * @param options.steps Interactions to run first, as for import_url.
 * @param options.compare Measure the visual difference (default true).
 * @returns {{fileId, pageId, boards: [{id, name, difference, warnings}]}}
 */
export async function captureToCarton(page, options = {}) {
  const { fileId, pageId, selector, readySelector, name, steps, compare = true } = options;
  const browser = compare ? await previewBrowser() : null;
  try {
    const capture = await captureViewport(
      null,
      { selector, readySelector, name, steps },
      null,
      page,
      browser,
    );
    return await relay(dataDirectory(), session, "save_capture", {
      fileId,
      pageId,
      name: capture.name,
      styles: capture.styles,
      html: html(capture.layer, {}, true, true),
      fonts: capture.fonts,
      difference: capture.difference,
      warnings: capture.warnings,
    });
  } finally {
    if (compare) {
      idle = setTimeout(() => closeCapture(), 3000);
      idle.unref?.();
    }
  }
}

// Capture a tab of a browser that exposes a DevTools endpoint, e.g. --remote-debugging-port.
export async function captureFromCDP({ endpoint, targetId, targetUrl, ...options }) {
  const remote = await chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 5000 });
  try {
    return await captureToCarton(await findTarget(remote, { targetId, targetUrl }), options);
  } finally {
    await remote.close();
    await closeCapture();
  }
}
