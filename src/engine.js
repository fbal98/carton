import { importComponent, importComponentTool } from "./component-import.js";
import { captureElement, captureElementTool, importURL, importURLTool } from "./url-import.js";
import { embedAssets, localImage } from "./assets.js";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv/dist/2020.js";
import catalog from "./catalog.json" with { type: "json" };
import { ensure, indexFile, html, designDocument, esc, walk } from "./document.js";
import {
  resources,
  getFile,
  getPage,
  basic,
  pageList,
  publicResource,
} from "./resources.js";
import { library, comment, guide } from "./library.js";
import { nodeTools, vectorAttributes } from "./nodes.js";
import { renderTool, renderTools } from "./render.js";
import { syncBoards, syncBoardsTool } from "./sync.js";

const help = {
  create_file:
    "Create a local design file in an optional folder. cloneFileId copies an existing file. Open the returned fileId to switch to it.",
  create_folder:
    "Create a folder under parentId or at workspace level. Returns folderId.",
  rename_resource: "Rename a file or folder by its resource ID.",
  archive_resources:
    "Archive the selected files and folders and their descendants. Use list_resources with includeArchived to inspect the archive.",
  unarchive_resources:
    "Restore archived items. A restored item whose parent remains archived returns to workspace level.",
  move_resources:
    "Move files or folders to the destination folder. Pass either a folder or its descendants in a batch.",
  create_page:
    "Add a page after the active page. Use the returned pageId to edit it independently.",
  update_pages: "Update page names and icons in one batch.",
  arrange_pages:
    "Supply the complete page and divider order. Add dividers with {type:'divider'} and remove existing dividers by ID.",
  get_selection:
    "Read the layers currently selected by the designer, including their IDs and dimensions.",
  get_node_info:
    "Inspect a layer's component, parent, children, text, layout bounds, visibility and lock state.",
  get_children: "List a layer's direct children in paint order.",
  get_screenshot:
    "Capture one layer as a PNG image. Scale defaults to 1. Inline images are capped near 1.15 megapixels; output: file saves the PNG at the requested scale (longest edge up to 2048 pixels) and returns its path. region crops part of the layer.",
  get_tree_summary: "Print a compact indented subtree. The default depth is 3.",
  get_computed_styles:
    "Read Chromium's computed CSS values for each node ID. Missing IDs return null.",
  get_fill_image:
    "Return the underlying image of an image layer or CSS image fill as JPEG.",
  find_nodes:
    "Search by text and authored style properties. Use * for a wildcard. Filters are ANDed. An explicit nodeId limits the search to its subtree.",
  list_comment_threads:
    "List matching comment threads and previews. By default the list includes open threads.",
  get_comment_thread:
    "Read the pinned layer, all messages and status of a thread.",
  list_comment_thread_authors:
    "List local authors with message counts and activity timestamps.",
  set_comment_thread_status: "Resolve or reopen the specified comment thread.",
  get_font_family_info:
    "Look up installed font families, their style names and CSS weights.",
  export_combined_pdf:
    "Save a combined PDF with one page per node sorted by canvas position.",
  delete_nodes: "Remove the specified layers and their descendants.",
  set_text_content:
    "Replace the inner HTML of text layers, preserving their outer layer IDs.",
  rename_nodes:
    "Rename layers in a batch. Layer names are limited to 50 characters.",
  update_styles:
    "Apply CSS properties to one or more layers. Use an empty string to clear a property. CSS variables reference file tokens.",
  duplicate_nodes:
    "Deep-copy layers. Each result includes newId and descendantIdMap.",
  move_nodes:
    "Reparent or reorder layers while preserving IDs. Use before, after, or parentId with optional index.",
  finish_working_on_nodes:
    "Release the current agent's artboard editing indicators. Omit nodeIds to release all.",
  create_tokens:
    "Create named CSS variable tokens. Names start with --. Check each returned entry for errors.",
  set_tokens:
    "Rename, edit or delete existing tokens by CSS name. Renames update references.",

  open_file: "Open a file by ID or Carton URL. Returns the page and artboards.",
  list_resources:
    "List local files and folders. Use parentId to inspect a folder.",
  write_html:
    "Insert editable HTML, replace the target in place, or replace its children. Style with inline CSS, or with classes from <style> blocks, css text or cssPath stylesheets; rules are resolved into inline styles at the board's size. Use layer-name labels and x-paper-clone with node-id to duplicate an existing layer. Pass htmlPath for a large local file and src=\"file:///abs/path.png\" for local images. Returns createdNodeCount and rootIds; small inserts list createdNodes, larger ones map layer-name labels to IDs in layers (verbose: true lists every layer). Tags without a design equivalent are converted and listed in warnings.",
  create_artboard:
    "Create a top-level frame. Specify CSS width and height in styles. Pass html or htmlPath to fill it in the same call, with css or cssPath for class-based styles; otherwise use the returned id as targetNodeId for write_html. dir and lang set the board's text direction and language. For several boards from templates, use sync_boards.",
  get_basic_info:
    "Inspect the active file or a specific page. Returns rootNodeId, artboards, fonts, tokens and page order.",
  get_jsx:
    "Export the node subtree as React JSX with inline CSS or Tailwind arbitrary properties. Stored images appear as carton-asset:<sha256> references.",
  get_guide:
    "Read paper-mcp-instructions, mobile-status-bar, figma-import or image-generation.",
  export:
    "Write selected nodes to files. Map node IDs to arrays of format and scale settings such as png and 2x.",
  get_tokens:
    "List or filter CSS design tokens. Supports JSON, CSS and Tailwind output.",
};
// Optional parameters Carton adds to Paper's tools.
const stylesheetProps = {
  css: { type: "string", description: "Stylesheet text whose rules apply to the markup's classes, tags and ids." },
  cssPath: {
    anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
    description: "Absolute path(s) of stylesheets applied before css, such as a shared design pack.",
  },
};
const extraProps = {
  write_html: {
    ...stylesheetProps,
    verbose: { type: "boolean", description: "List full layer info for every created layer." },
  },
  create_artboard: {
    ...stylesheetProps,
    dir: { type: "string", enum: ["ltr", "rtl", "auto"] },
    lang: { type: "string", maxLength: 35 },
  },
  get_screenshot: {
    region: {
      type: "object",
      description: "Crop to this rectangle, in CSS pixels from the layer's top-left corner.",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number", exclusiveMinimum: 0 },
        height: { type: "number", exclusiveMinimum: 0 },
      },
      required: ["x", "y", "width", "height"],
      additionalProperties: false,
    },
  },
};
const extend = (t) =>
  extraProps[t.name]
    ? { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, ...extraProps[t.name] } } }
    : t;
export const tools = [
  ...catalog.map((t) => extend({ ...t, description: help[t.name] })),
  importURLTool, importComponentTool, captureElementTool, syncBoardsTool,
  {
    name: "insert_image",
    title: "Insert a local image",
    description:
      "Insert an image file from the Carton host as an image layer, without sending its bytes through the agent. Without targetNodeId it creates an artboard sized to the image. Returns the image layer id and its size.",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string" },
        path: { type: "string", minLength: 1, description: "Absolute path of a PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG file." },
        targetNodeId: { type: "string", description: "Append the image to this layer instead of creating an artboard." },
        pageId: { type: "string", description: "Page for the new artboard. Defaults to the active page." },
        name: { type: "string", maxLength: 80 },
        width: { type: "number", exclusiveMinimum: 0, description: "CSS width in px. Height follows the aspect ratio unless given." },
        height: { type: "number", exclusiveMinimum: 0 },
      },
      required: ["fileId", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "update_vector_attributes",
    title: "Edit an SVG layer",
    description: "Edit SVG geometry or paint in place. Pass a layer ID from write_html or get_children. Use d for path data, fill or stroke for paint, and an empty value to remove an attribute.",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string" },
        nodeId: { type: "string" },
        attrs: { type: "object", propertyNames: {enum: vectorAttributes}, additionalProperties: {type: "string"} },
      },
      required: ["fileId", "nodeId", "attrs"],
      additionalProperties: false,
    },
  },
];
const ajv = new Ajv({ strict: false, allowUnionTypes: true });
const validators = new Map(
  tools.map((t) => [t.name, ajv.compile(t.inputSchema)]),
);
const writes = new Set([
  "create_file",
  "create_folder",
  "rename_resource",
  "archive_resources",
  "unarchive_resources",
  "move_resources",
  "create_page",
  "update_pages",
  "arrange_pages",
  "write_html",
  "create_artboard",
  "delete_nodes",
  "set_text_content",
  "rename_nodes",
  "update_styles",
  "update_vector_attributes",
  "duplicate_nodes",
  "move_nodes",
  "create_tokens",
  "set_tokens",
  "set_comment_thread_status",
]);
const resourceNames = new Set([
  "list_resources",
  "create_file",
  "create_folder",
  "rename_resource",
  "archive_resources",
  "unarchive_resources",
  "move_resources",
]);
function navigate(state, a) {
  const [id, urlPage] = a.fileId.replace(/^carton:\/\/file\//, "").split("/"),
    f = getFile(state, id),
    pageId = a.pageId || urlPage;
  if (pageId) {
    getPage(f, pageId);
    if (f.activePage !== pageId) {
      f.activePage = pageId;
      f.selection = [];
    }
  }
  state.active = id;
  if (!state.opened.includes(id)) state.opened.push(id);
  return basic(f);
}
// Read htmlPath and stylesheets, and inline local image references, before the edit runs.
async function prepareMarkup(args, required) {
  if (args.cssPath !== undefined || args.css !== undefined) {
    const texts = [];
    for (const path of [].concat(args.cssPath ?? [])) {
      ensure(isAbsolute(path), "cssPath must be absolute");
      const stat = statSync(path);
      ensure(stat.isFile() && stat.size <= 8 * 1024 * 1024, "cssPath must be a file under 8 MB");
      texts.push(readFileSync(path, "utf8"));
    }
    if (args.css !== undefined) texts.push(args.css);
    const { cssPath, ...rest } = args;
    args = { ...rest, css: await Promise.all(texts.map((t) => (/file:\/\/|paper-asset:\/\//.test(t) ? embedAssets(t) : t))) };
  }
  if (args.htmlPath !== undefined) {
    ensure(args.html === undefined, "Pass html or htmlPath, not both");
    ensure(isAbsolute(args.htmlPath), "htmlPath must be absolute");
    const stat = statSync(args.htmlPath);
    ensure(stat.isFile() && stat.size <= 32 * 1024 * 1024, "htmlPath must be a file under 32 MB");
    const { htmlPath, ...rest } = args;
    args = { ...rest, html: readFileSync(htmlPath, "utf8") };
  }
  if (required) ensure(typeof args.html === "string", "Pass html or htmlPath");
  if (args.html && /paper-asset:\/\/|file:\/\//.test(args.html))
    args = { ...args, html: await embedAssets(args.html) };
  return args;
}
async function insertImage(store, args, session) {
  const image = await localImage(args.path);
  const width = args.width ?? image.width ?? 100,
    height =
      args.height ??
      (image.width && image.height
        ? Math.round((width * image.height) / image.width)
        : width);
  const label = (args.name || basename(args.path)).slice(0, 80),
    markup =
      '<img layer-name="' +
      esc(label) +
      '" alt="' +
      esc(label) +
      '" src="' +
      image.src +
      '" style="display:block;width:' +
      width +
      "px;height:" +
      height +
      'px">';
  return store.change((s) => {
    const f = getFile(s, args.fileId),
      t = nodeTools(f, session);
    let boardId = null,
      targetNodeId = args.targetNodeId;
    if (!targetNodeId) {
      boardId = targetNodeId = t.create_artboard({
        pageId: args.pageId,
        name: label,
        styles: { width: width + "px", height: height + "px" },
      }).id;
    }
    const { rootIds } = t.write_html({ targetNodeId, mode: "insert-children", html: markup });
    f.updatedAt = Date.now();
    return { id: rootIds[0], boardId, width, height };
  });
}
// Save a capture sent by captureToCarton() or `carton capture`. The markup goes through the
// same sanitizer as write_html; fonts must be embedded aliases.
export function saveCapture(store, a) {
  ensure(a && typeof a.html === "string" && typeof a.name === "string", "Invalid capture");
  ensure(a.styles && typeof a.styles === "object", "Invalid capture");
  const descriptor = /^[\w .%+,\-]+$/;
  const fonts = (Array.isArray(a.fonts) ? a.fonts : []).map((font) => {
    ensure(
      /^CartonFont_[a-f0-9]{16}$/.test(font?.family) &&
        /^data:[\w.+/-]+;base64,[\w+/=]+$/.test(font.src) &&
        ["weight", "style", "stretch", "range"].every((k) => descriptor.test(font[k])),
      "Invalid captured font",
    );
    const { family, src, weight, style, stretch, range } = font;
    return { family, src, weight, style, stretch, range };
  });
  return store.change((s) => {
    const f = getFile(s, a.fileId),
      pageId = getPage(f, a.pageId).id;
    const board = nodeTools(f, "").create_artboard({
      pageId,
      name: a.name.slice(0, 80),
      styles: a.styles,
      html: a.html,
    });
    for (const font of fonts) {
      f.fonts ||= [];
      if (!f.fonts.some((x) => ["family", "src", "weight", "style", "stretch", "range"].every((k) => x[k] === font[k])))
        f.fonts.push(font);
    }
    f.updatedAt = Date.now();
    return {
      fileId: f.id,
      pageId,
      boards: [
        {
          id: board.id,
          name: board.name,
          difference: typeof a.difference === "number" ? a.difference : null,
          warnings: [
            ...(Array.isArray(a.warnings) ? a.warnings.map(String) : []),
            ...(board.warnings || []),
          ],
        },
      ],
    };
  });
}
export async function call(store, name, args = {}, session = "") {
  const validate = ensure(validators.get(name), "Unknown tool: " + name);
  if (!validate(args)) throw new Error(ajv.errorsText(validate.errors));
  if (name === "import_component") return importComponent(store, args, session);
  if (name === "capture_element") return captureElement(store, args, session);
  if (name === "import_url") return importURL(store, args, session);
  if (name === "sync_boards") return syncBoards(store, args, session);
  if (name === "write_html" || name === "create_artboard")
    args = await prepareMarkup(args, name === "write_html");
  if (name === "insert_image") return insertImage(store, args, session);
  if (name === "get_guide") return guide(args.topic);
  if (renderTools.has(name))
    return renderTool(getFile(store.read().state, args.fileId), name, args, {
      dir: store.dir,
      unpack: store.unpack,
    });
  const run = (s) => {
    if (name === "open_file") return navigate(s, args);
    if (resourceNames.has(name)) return resources[name](s, args);
    const f = getFile(s, args.fileId);
    if (name === "get_basic_info") return basic(f, args.pageId);
    const action = resources[name] || library[name];
    const result = action ? action(f, args) : nodeTools(f, session)[name](args);
    if (writes.has(name)) f.updatedAt = Date.now();
    return result;
  };
  if (["get_node_info", "get_children", "get_selection"].includes(name)) {
    const state = store.read().state,
      f = getFile(state, args.fileId),
      result = run(state);
    const rows =
      name === "get_node_info"
        ? [result]
        : result.children || result.selectedNodes;
    const index = indexFile(f),
      ids = rows
        .filter((r) => index.get(r.id)?.page.id === f.activePage)
        .map((r) => r.id);
    if (ids.length) {
      const measurements = await renderTool(
        f,
        "measure",
        { nodeIds: ids },
        { dir: store.dir, unpack: store.unpack },
      );
      for (const row of rows) Object.assign(row, measurements[row.id]);
    }
    return result;
  }
  if (!writes.has(name) && name !== "open_file" && name !== "finish_working_on_nodes")
    return run(store.read().state);
  // Layer and page tools change only their own file.
  const scope =
    resourceNames.has(name) || name === "open_file"
      ? undefined
      : [getFile(store.read().state, args.fileId).id];
  return store.change(run, writes.has(name), scope);
}
export function uiAction(store, name, a) {
  if (name === "vector") return call(store, "update_vector_attributes", a);
  if (name === "import-url") return importURL(store, a);
  if (name === "undo" || name === "redo") {
    store.undo(name === "redo", a?.fileId);
    return {};
  }
  if (name === "select" && a?.fileId) {
    // Selecting happens on every click; rewrite only the file's row, not the whole workspace.
    store.changeView(a.fileId, (f) => {
      ensure(f.type === "file", "Unknown file");
      const map = indexFile(f);
      ensure(
        Array.isArray(a.ids) &&
          a.ids.every((id) => map.get(id)?.page.id === f.activePage),
        "Invalid selection",
      );
      f.selection = a.ids;
    });
    return {};
  }
  return store.change((s) => {
    if (name === "navigate") return navigate(s, a);
    const f = getFile(s, a.fileId);
    if (name === "select") {
      const map = indexFile(f);
      ensure(
        Array.isArray(a.ids) &&
          a.ids.every((id) => map.get(id)?.page.id === f.activePage),
        "Invalid selection",
      );
      f.selection = a.ids;
      return {};
    }
    if (name === "comment") return comment(f, a);
    if (name === "lock") {
      const n = ensure(indexFile(f).get(a.nodeId), "Unknown layer").n;
      n.locked = !!a.locked;
      return {};
    }
    if (name === "shader") {
      const n = ensure(indexFile(f).get(a.nodeId), "Unknown node").n;
      ensure(
        n.tag === "div" || n.tag === "section",
        "Choose a frame or artboard",
      );
      ensure(
        ["none", "mesh", "waves", "neuro"].includes(a.effect),
        "Unknown shader",
      );
      if (a.effect === "none") delete n.attrs["data-carton-shader"];
      else n.attrs["data-carton-shader"] = a.effect;
      return {};
    }
    if (name === "export-setting") {
      const n = ensure(indexFile(f).get(a.nodeId), "Unknown node").n;
      ensure(
        ["png", "jpg", "svg", "pdf", "webp", "avif", "webm", "mp4"].includes(
          a.format,
        ),
        "Invalid format",
      );
      ensure(/^\d+(?:\.\d+)?[xwhp]$/.test(a.scale), "Invalid scale");
      n.exports = [{ format: a.format, scale: a.scale }];
      return {};
    }
    throw new Error("Unknown editor command");
  }, !["navigate", "select"].includes(name));
}
export const CANVAS_BODY = "<!--carton-canvas-->";
// The editor loads stored images from the server instead of receiving them inline.
const assetURLs = (text) => text.replaceAll("carton-asset:", "/asset/");
const nodeEntry = (n, parent) => ({
  id: n.id,
  name: n.name,
  tag: n.tag,
  locked: !!n.locked,
  board: !!n.board,
  shader: n.attrs["data-carton-shader"],
  attrs: { ...n.attrs },
  styles: { ...n.styles },
  parentId: parent?.id,
  children: n.children.filter((c) => typeof c !== "string").map((c) => c.id),
  text:
    n.children.length && n.children.every((c) => typeof c === "string")
      ? n.children.join("")
      : null,
  exports: n.exports,
});
// Each top-level layer's markup and layer rows, rebuilt only when its content changes.
const partCache = new Map(),
  partTexts = new WeakMap();
function part(n, root) {
  const key = root.id + JSON.stringify(n),
    hit = partCache.get(n.id);
  if (hit?.key === key) return hit.value;
  const value = {
    id: n.id,
    html: assetURLs(html(n)),
    nodes: [...walk(n, root)].map(({ n, parent }) => nodeEntry(n, parent)),
  };
  partCache.set(n.id, { key, value });
  return value;
}
// The serialized form of a part from snapshot(), computed once per content version.
export function partText(value) {
  let text = partTexts.get(value);
  if (text === undefined) partTexts.set(value, (text = JSON.stringify(value)));
  return text;
}
export function snapshot(store) {
  const { rev, state } = store.read(),
    f = getFile(state),
    p = getPage(f);
  const parts = p.root.children
    .filter((n) => typeof n !== "string")
    .map((n) => part(n, p.root));
  if (partCache.size > parts.length * 2 + 64) {
    const live = new Set(parts.map((x) => x.id));
    for (const id of partCache.keys()) if (!live.has(id)) partCache.delete(id);
  }
  return {
    rev,
    cliPath: fileURLToPath(new URL("../bin/carton.js", import.meta.url)),
    fileId: f.id,
    name: f.name,
    resources: state.resources.map(publicResource),
    pages: pageList(f),
    pageId: p.id,
    rootId: p.root.id,
    root: nodeEntry(p.root, null),
    selection: [...f.selection],
    tokens: structuredClone(f.tokens),
    threads: structuredClone(f.threads),
    working: [...new Set(Object.values(f.working).flat())],
    // The editor patches changed top-level layers and reloads only when the shell changes.
    shell: assetURLs(designDocument(CANVAS_BODY, f.tokens, "", f.fonts)),
    parts,
  };
}
