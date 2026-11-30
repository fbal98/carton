import { randomUUID } from "node:crypto";
import { parseFragment } from "parse5";
import * as css from "css-tree";
import { applyCSS } from "./stylesheet.js";

export const uid = () => randomUUID();
export function ensure(value, message) {
  if (!value) throw new Error(message);
  return value;
}
export const esc = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
export const kebab = (key) =>
  key.startsWith("--")
    ? key
    : key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
export const camel = (key) =>
  key.startsWith("--")
    ? key
    : key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
export const designTags = new Set(
  "div section header footer article main aside nav span p pre code strong b em i u s small sub sup h1 h2 h3 h4 h5 h6 ol ul li img br hr a button figure figcaption blockquote svg g path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask text tspan use".split(
    " ",
  ),
);
export const designAttributes = new Set(
  "data-carton-shader id dir lang alt title src viewBox preserveAspectRatio d x y width height rx ry cx cy r x1 x2 y1 y2 points fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-opacity fill-opacity fill-rule clip-rule clip-path mask transform opacity offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod href text-anchor dominant-baseline xmlns".split(
    " ",
  ),
);
const voidTags = new Set(["img", "hr", "br"]);
const unitless = new Set(
  "opacity z-index font-weight line-height flex flex-grow flex-shrink order aspect-ratio scale zoom fill-opacity stroke-width".split(
    " ",
  ),
);
export function styleMap(input) {
  const out = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    const prop = kebab(key);
    ensure(
      /^(--[\w-]+|-?[a-z][\w-]*)$/.test(prop),
      'Invalid CSS property "' + key + '"',
    );
    let v = String(value).trim();
    if (
      typeof value === "number" &&
      value !== 0 &&
      !unitless.has(prop) &&
      !prop.startsWith("--")
    )
      v += "px";
    ensure(
      !/[;{}<>]/.test(v.replace(/url\((?:"[^"]*"|'[^']*'|[^)]*)\)/gi, "")),
      "Invalid CSS value for " + prop,
    );
    out[prop] = v;
  }
  return out;
}
function parseStyle(s) {
  const result = Object.create(null);
  const tree = css.parse(s || "", {
    context: "declarationList",
    parseCustomProperty: false,
  });
  for (const decl of tree.children)
    if (decl.type === "Declaration")
      result[decl.property] = css.generate(decl.value);
  return styleMap(result);
}
export function node(tag, name, styles = {}, children = [], attrs = {}) {
  return { id: uid(), tag, name, styles, attrs, children };
}
export function newPage(name = "Page 1", icon = null) {
  return {
    type: "page",
    id: uid(),
    name,
    icon,
    root: node("div", "Page root"),
  };
}
export function newFile(name = "Untitled", parentId = null) {
  const page = newPage(),
    now = Date.now();
  return {
    id: uid(),
    type: "file",
    name,
    parentId,
    createdAt: now,
    updatedAt: now,
    pages: [page],
    activePage: page.id,
    selection: [],
    tokens: [],
    threads: [],
    working: {},
  };
}
export function* walk(n, parent = null) {
  yield { n, parent };
  for (const child of n.children)
    if (typeof child !== "string") yield* walk(child, n);
}
export function indexFile(f) {
  const map = new Map();
  for (const page of f.pages)
    if (page.root)
      for (const item of walk(page.root)) map.set(item.n.id, { ...item, page });
  return map;
}
export function cloneTree(n, map = {}) {
  const copy = structuredClone(n);
  for (const { n: child } of walk(copy)) {
    const id = uid();
    map[child.id] = id;
    child.id = id;
  }
  return copy;
}
export const textOf = (n) =>
  typeof n === "string" ? n : n.children.map(textOf).join("");
export function component(n) {
  if (n.tag === "svg") return "SVG";
  if (n.tag === "img") return "Image";
  if (
    n.children.some((c) => typeof c === "string") ||
    /^(span|p|h[1-6]|strong|em|pre|code)$/.test(n.tag)
  )
    return "Text";
  return "Frame";
}
// Inline elements without a design equivalent become spans; other containers become divs.
const inlineFallback = new Set(
  "label abbr cite q mark time kbd samp var dfn del ins bdi bdo data output font big tt".split(" "),
);
const tableDisplay = {
  table: "table",
  caption: "table-caption",
  thead: "table-header-group",
  tbody: "table-row-group",
  tfoot: "table-footer-group",
  tr: "table-row",
  td: "table-cell",
  th: "table-cell",
  col: "table-column",
  colgroup: "table-column-group",
};
// Content that has no static design form is left out.
const droppedTags = new Set(
  "script style template noscript iframe object embed source track meta link base head title slot audio param".split(" "),
);
export const assetRef = /^carton-asset:[a-f0-9]{64}$/;
// `options.css` lists stylesheet texts whose rules, like <style> blocks in the markup, are
// resolved into inline styles for `options.viewport`. `options.tokens` are the file's tokens.
export function importHTML(source, index, warnings = new Set(), options = {}) {
  const ast = parseFragment(
    source.replace(
      /<x-paper-clone\b([^>]*?)\/>/gi,
      "<x-paper-clone$1></x-paper-clone>",
    ),
  );
  if (options.css?.length || /<style[\s>]/i.test(source))
    applyCSS(ast, options.css || [], {
      viewport: options.viewport,
      tokens: options.tokens,
      warnings,
    });
  function parse(el) {
    if (el.nodeName === "#text") return [el.value];
    if (!el.tagName) return [];
    const props = Object.fromEntries(el.attrs.map((a) => [a.name, a.value]));
    if (el.tagName === "x-paper-clone") {
      const ref = ensure(index.get(props["node-id"]), "Unknown clone source");
      const n = cloneTree(ref.n);
      Object.assign(n.styles, parseStyle(props.style));
      return [n];
    }
    let tag = el.tagName,
      extra = {},
      inner = el.childNodes || [];
    if (droppedTags.has(tag)) {
      warnings.add("Left out <" + tag + "> elements");
      return [];
    }
    if (!designTags.has(tag)) {
      if (["input", "textarea", "select"].includes(tag)) {
        // A form control becomes a box showing its current value or placeholder.
        const value =
          tag === "select"
            ? (el.childNodes || [])
                .filter((o) => o.tagName === "option")
                .map((o) => ({
                  selected: o.attrs.some((a) => a.name === "selected"),
                  text: (o.childNodes || []).map((c) => c.value || "").join(""),
                }))
                .reduce((pick, o, i) => (o.selected || i === 0 ? o.text : pick), "")
            : tag === "textarea"
              ? inner.map((c) => c.value || "").join("")
              : props.type === "password"
                ? "•".repeat((props.value || "").length)
                : props.value || props.placeholder || "";
        inner = value ? [{ nodeName: "#text", value }] : [];
        extra = { display: "inline-block" };
        tag = "div";
      } else if (tableDisplay[tag]) {
        extra = { display: tableDisplay[tag] };
        tag = "div";
      } else tag = inlineFallback.has(tag) ? "span" : "div";
      warnings.add("Converted <" + el.tagName + "> to <" + tag + ">");
    }
    const a = Object.create(null);
    for (const [key, v] of Object.entries(props)) {
      if (!designAttributes.has(key)) continue;
      if (
        key === "src" &&
        !/^(https:\/\/|data:image\/)/i.test(v) &&
        !assetRef.test(v)
      )
        continue;
      if (key === "href" && !v.startsWith("#")) continue;
      a[key] = v;
    }
    const children = inner.flatMap(parse);
    const name =
      props["layer-name"] ||
      (children.every((c) => typeof c === "string") &&
        children.join("").trim().slice(0, 50)) ||
      el.tagName;
    const result = node(tag, name, { ...extra, ...parseStyle(props.style) }, children, a);
    if (props["layer-name"]) options.named?.push(result);
    return [result];
  }
  return ast.childNodes
    .flatMap(parse)
    .filter((c) => typeof c !== "string" || c.trim())
    .map((c) =>
      typeof c === "string" ? node("span", c.slice(0, 50), {}, [c]) : c,
    );
}
export const styleText = (styles) =>
  Object.entries(styles)
    .map(([k, v]) => k + ":" + v)
    .join(";");
// Markup for a layer. `portable` writes layer-name labels instead of node IDs, as write_html reads.
export function html(n, rootStyles = {}, top = true, portable = false) {
  if (typeof n === "string") return esc(n);
  const props = {
    ...n.attrs,
    ...(portable ? { "layer-name": n.name } : { "data-node": n.id }),
    style: styleText({ ...n.styles, ...(top ? rootStyles : {}) }),
  };
  const start =
    "<" +
    n.tag +
    Object.entries(props)
      .map(([k, v]) => " " + k + '="' + esc(v) + '"')
      .join("") +
    ">";
  return voidTags.has(n.tag)
    ? start
    : start +
        n.children.map((c) => html(c, {}, false, portable)).join("") +
        "</" +
        n.tag +
        ">";
}
export function fontRules(fonts = []) {
  return fonts
    .map(
      (f) =>
        "@font-face{font-family:" +
        f.family +
        ";src:url(" +
        f.src +
        ");font-style:" +
        f.style +
        ";font-weight:" +
        f.weight +
        ";font-stretch:" +
        f.stretch +
        ";unicode-range:" +
        f.range +
        "}",
    )
    .join("");
}
export function designDocument(body, tokens = [], extra = "", fonts = []) {
  const policy =
    "default-src 'none'; img-src data: https: 'self'; style-src 'unsafe-inline'; font-src data: 'self'; base-uri 'none'; form-action 'none'";
  return (
    '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '"><style>*{box-sizing:border-box}html,body{margin:0}body{font:16px Arial,sans-serif}' +
    fontRules(fonts) +
    extra +
    '</style></head><body style="' +
    esc(styleText(Object.fromEntries(tokens.map((t) => [t.name, t.value])))) +
    '">' +
    body +
    "</body></html>"
  );
}
const reactAttrs = {
  class: "className",
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "fill-rule": "fillRule",
  "clip-path": "clipPath",
};
export function jsx(n, options = {}, root = true) {
  if (typeof n === "string") return "{" + JSON.stringify(n) + "}";
  const styles = { ...n.styles };
  if (root && !options.includeRootPositioning)
    for (const key of ["position", "top", "left", "right", "bottom"])
      delete styles[key];
  const props = { ...n.attrs };
  const shaderName = {
    mesh: "MeshGradient",
    neuro: "NeuroNoise",
    waves: "Waves",
  }[props["data-carton-shader"]];
  delete props["data-carton-shader"];
  if (shaderName) {
    styles.position ||= "relative";
    styles.isolation = "isolate";
  }
  if (options.includeNodeIds !== false && !props.id) props.id = n.id;
  const parts = Object.entries(props).map(
    ([k, v]) => (reactAttrs[k] || camel(k)) + "={" + JSON.stringify(v) + "}",
  );
  if (options.format === "tailwind") {
    const classes = [];
    for (const [k, v] of Object.entries(styles))
      if (/^[\w#().,% -]+$/.test(v)) {
        classes.push("[" + k + ":" + v.replaceAll(" ", "_") + "]");
        delete styles[k];
      }
    if (classes.length) parts.push('className="' + classes.join(" ") + '"');
  }
  if (Object.keys(styles).length)
    parts.push(
      "style={" +
        JSON.stringify(
          Object.fromEntries(
            Object.entries(styles).map(([k, v]) => [camel(k), v]),
          ),
        ) +
        "}",
    );
  const start = "<" + [n.tag, ...parts].join(" ");
  let inside = n.children.map((c) => jsx(c, options, false)).join("");
  if (shaderName) {
    const colors = ["a", "b", "c"].map(
      (c, i) =>
        n.styles["--carton-color-" + c] || ["#273691", "#8ccddf", "#faaf83"][i],
    );
    const properties =
      shaderName === "MeshGradient"
        ? { colors, swirl: 0.7, distortion: 0.8, grainOverlay: 0.04 }
        : shaderName === "Waves"
          ? {
              colorFront: colors[0],
              colorBack: colors[1],
              frequency: 0.65,
              amplitude: 0.7,
              spacing: 0.4,
              proportion: 0.5,
              softness: 0.02,
            }
          : {
              colorFront: colors[0],
              colorMid: colors[1],
              colorBack: colors[2],
              brightness: 0.5,
              contrast: 0.4,
            };
    properties.speed = Number(n.styles["--carton-speed"] ?? 0.35);
    properties.scale = Number(n.styles["--carton-scale"] ?? 1);
    properties.style = {
      position: "absolute",
      inset: 0,
      zIndex: -1,
      borderRadius: "inherit",
    };
    inside =
      "<" +
      shaderName +
      " " +
      Object.entries(properties)
        .map(([k, v]) => k + "={" + JSON.stringify(v) + "}")
        .join(" ") +
      " />" +
      inside;
  }
  return inside ? start + ">" + inside + "</" + n.tag + ">" : start + " />";
}
export function glob(value, pattern = "*") {
  const re = pattern
    .split("*")
    .map((s) => s.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + re + "$", "is").test(String(value));
}
export const canContain = (n) => !voidTags.has(n.tag);
