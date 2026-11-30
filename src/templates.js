// Expand a board manifest into concrete boards: one template per distinct screen, with data,
// patches, locales, states and viewports applied locally so repeated variants cost no agent
// output. Everything here is deterministic: the same manifest always yields the same markup.
import { readFileSync, statSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseFragment, serialize } from "parse5";
import { ensure, esc } from "./document.js";
import { querySelectorAll } from "./stylesheet.js";

// Bump when expansion or import changes what a manifest produces, so boards resync.
export const SYNC_VERSION = 1;
const RTL = new Set(["ar", "fa", "he", "ur", "ps", "dv", "ckb", "yi"]);

// ---------------------------------------------------------------- mustache subset
function parseTemplate(src) {
  const root = { type: "root", children: [] },
    stack = [root];
  let last = 0;
  for (const m of src.matchAll(/\{\{(\{)?\s*([#^/>&!]?)\s*([^}]*?)\s*\}?\}\}/g)) {
    const top = stack.at(-1);
    if (m.index > last) top.children.push(src.slice(last, m.index));
    last = m.index + m[0].length;
    const [, triple, sigil, name] = m;
    if (sigil === "!") continue;
    if (sigil === "#" || sigil === "^") {
      const section = { type: sigil, name, children: [] };
      top.children.push(section);
      stack.push(section);
    } else if (sigil === "/") {
      ensure(stack.length > 1 && top.name === name, "Template has {{/" + name + "}} without a matching {{#" + name + "}}");
      stack.pop();
    } else if (sigil === ">") top.children.push({ type: ">", name });
    else top.children.push({ type: triple || sigil === "&" ? "raw" : "var", name });
  }
  ensure(stack.length === 1, "Template leaves {{#" + stack.at(-1).name + "}} open");
  if (last < src.length) root.children.push(src.slice(last));
  return root;
}
const parsed = new Map();
function compiled(src) {
  let t = parsed.get(src);
  if (!t) {
    t = parseTemplate(src);
    parsed.set(src, t);
    if (parsed.size > 256) parsed.delete(parsed.keys().next().value);
  }
  return t;
}
const missing = Symbol("missing");
function lookup(stack, name) {
  if (name === ".") return stack.at(-1);
  const [head, ...rest] = name.split(".");
  for (let i = stack.length - 1; i >= 0; i--) {
    const ctx = stack[i];
    if (ctx !== null && typeof ctx === "object" && head in ctx) {
      let v = ctx[head];
      for (const key of rest) {
        if (v === null || typeof v !== "object" || !(key in v)) return missing;
        v = v[key];
      }
      return v;
    }
  }
  return missing;
}
const truthy = (v) => v !== missing && v !== null && v !== undefined && v !== false && v !== "" && v !== 0 && !(Array.isArray(v) && !v.length);
const display = (v) => (Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v));
/**
 * Render {{value}} (escaped), {{{value}}} or {{& value}} (raw), {{#list}}…{{/list}} (repeat,
 * or include when truthy), {{^value}}…{{/value}} (when falsy), {{> partial}} and {{! notes}}.
 * Inside a list, {{@index}}, {{@number}}, {{@first}} and {{@last}} describe the item.
 */
export function renderTemplate(source, data = {}, { partials = {}, warnings = new Set(), depth = 0, stack = null, seen = null } = {}) {
  ensure(depth < 12, "Template partials nest more than 12 levels");
  // A name missing for some list items is an optional field; one never found is likely a typo.
  const names = seen || { found: new Set(), missed: new Set() };
  const out = [];
  const run = (node, stack) => {
    for (const c of node.children) {
      if (typeof c === "string") {
        out.push(c);
        continue;
      }
      if (c.type === ">") {
        const p = partials[c.name];
        if (p === undefined) {
          warnings.add("Template partial not found: " + c.name);
          continue;
        }
        out.push(renderTemplate(p, null, { partials, warnings, depth: depth + 1, stack, seen: names }));
        continue;
      }
      const v = lookup(stack, c.name);
      if (c.type === "var" || c.type === "raw") {
        if (v === missing) {
          names.missed.add(c.name);
          continue;
        }
        names.found.add(c.name);
        if (v === null || v === undefined) continue;
        out.push(c.type === "raw" ? display(v) : esc(display(v)));
      } else if (c.type === "#") {
        if (!truthy(v)) continue;
        if (Array.isArray(v))
          v.forEach((item, i) =>
            run(c, [...stack, { "@index": i, "@number": i + 1, "@first": i === 0, "@last": i === v.length - 1 }, item]),
          );
        else run(c, typeof v === "object" ? [...stack, v] : stack);
      } else if (c.type === "^") {
        if (!truthy(v)) run(c, stack);
      }
    }
  };
  run(compiled(source), stack || [data]);
  if (!seen) for (const name of names.missed) if (!names.found.has(name)) warnings.add("Template value not found: " + name);
  return out.join("");
}

// ---------------------------------------------------------------- patches
function styleEntries(text) {
  const out = new Map();
  let depth = 0,
    start = 0;
  const push = (part) => {
    const at = part.indexOf(":");
    if (at > 0) out.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  };
  for (let i = 0; i < (text || "").length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === ";" && depth === 0) {
      push(text.slice(start, i));
      start = i + 1;
    }
  }
  push((text || "").slice(start));
  return out;
}
const kebab = (k) => (k.startsWith("--") ? k : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
function fragmentNodes(html, parent) {
  const nodes = parseFragment(html).childNodes;
  for (const n of nodes) n.parentNode = parent;
  return nodes;
}
function setAttr(el, name, value) {
  const at = el.attrs.findIndex((a) => a.name === name);
  if (value === null || value === undefined || value === false) {
    if (at !== -1) el.attrs.splice(at, 1);
  } else if (at === -1) el.attrs.push({ name, value: String(value) });
  else el.attrs[at] = { name, value: String(value) };
}
const getAttr = (el, name) => el.attrs.find((a) => a.name === name)?.value ?? null;
const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : String(v).split(/\s+/)).filter(Boolean);
function patchElement(el, p) {
  const parent = el.parentNode,
    siblings = parent.childNodes;
  if (p.remove) {
    siblings.splice(siblings.indexOf(el), 1);
    return;
  }
  if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) setAttr(el, k, v);
  if (p.style) {
    const map = styleEntries(getAttr(el, "style"));
    for (const [k, v] of Object.entries(p.style)) {
      const key = kebab(k);
      map.delete(key);
      if (v !== "" && v !== null) map.set(key, typeof v === "number" && v !== 0 ? v + "px" : String(v));
    }
    setAttr(el, "style", [...map].map(([k, v]) => k + ":" + v).join(";") || null);
  }
  if (p.addClass || p.removeClass) {
    const remove = new Set(list(p.removeClass));
    const next = [...new Set([...list(getAttr(el, "class")).filter((c) => !remove.has(c)), ...list(p.addClass)])];
    setAttr(el, "class", next.join(" ") || null);
  }
  if (p.text !== undefined) el.childNodes = [{ nodeName: "#text", value: String(p.text), parentNode: el }];
  if (p.html !== undefined) el.childNodes = fragmentNodes(String(p.html), el);
  if (p.prepend !== undefined) el.childNodes.unshift(...fragmentNodes(String(p.prepend), el));
  if (p.append !== undefined) el.childNodes.push(...fragmentNodes(String(p.append), el));
  if (p.before !== undefined) siblings.splice(siblings.indexOf(el), 0, ...fragmentNodes(String(p.before), parent));
  if (p.after !== undefined) siblings.splice(siblings.indexOf(el) + 1, 0, ...fragmentNodes(String(p.after), parent));
  if (p.replace !== undefined) siblings.splice(siblings.indexOf(el), 1, ...fragmentNodes(String(p.replace), parent));
}
const cssString = (s) => '"' + String(s).replace(/["\\]/g, "\\$&") + '"';
/**
 * Apply patches to markup. Each patch picks elements with `select` (a CSS selector) or `layer`
 * (a layer-name), optionally `nth` (0-based) among the matches, then applies any of: text, html,
 * replace, remove, before, after, prepend, append, attrs, style, addClass, removeClass.
 * `rootClasses` are added to every top-level element.
 */
export function transformMarkup(html, { patches = [], rootClasses = [], warnings = new Set() } = {}) {
  if (!patches.length && !rootClasses.length) return html;
  const top = parseFragment(html);
  if (rootClasses.length)
    for (const el of top.childNodes.filter((n) => n.tagName))
      setAttr(el, "class", [...new Set([...list(getAttr(el, "class")), ...rootClasses])].join(" "));
  for (const p of patches) {
    ensure(p && typeof p === "object", "Each patch must be an object");
    const selector = p.select || (p.layer !== undefined ? '[layer-name="' + String(p.layer).replace(/["\\]/g, "\\$&") + '"]' : null);
    ensure(selector, "Each patch needs select or layer");
    let els = querySelectorAll(top, selector, warnings);
    if (p.nth !== undefined) els = els.slice(p.nth, p.nth + 1);
    if (!els.length) {
      warnings.add("Patch matched nothing: " + (p.layer !== undefined ? "layer " + cssString(p.layer) : selector));
      continue;
    }
    for (const el of els) patchElement(el, p);
  }
  return serialize(top);
}

// ---------------------------------------------------------------- manifests
function isPlain(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function deepMerge(a, b) {
  if (!isPlain(a) || !isPlain(b)) return b === undefined ? a : structuredClone(b);
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : structuredClone(v);
  return out;
}
const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
// Fields an override may set. Lists accumulate; data merges deeply; the rest replace.
function apply(base, o) {
  if (!o) return base;
  const next = { ...base };
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    if (k === "data") next.data = deepMerge(next.data || {}, v);
    else if (k === "styles") next.styles = { ...(next.styles || {}), ...v };
    else if (["patch", "classes", "css", "style"].includes(k)) next[k] = [...asList(next[k]), ...asList(v)];
    else if (["label", "states", "expand", "variants", "locales", "suffix"].includes(k)) continue;
    else next[k] = v;
  }
  return next;
}
function readText(path, what) {
  const stat = statSync(path);
  ensure(stat.isFile() && stat.size <= 8 * 1024 * 1024, what + " must be a file under 8 MB: " + path);
  return readFileSync(path, "utf8");
}
const dimension = (v, what) => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  ensure(Number.isFinite(n) && n > 0 && n <= 16384, "Board " + what + " must be a positive size in px");
  return n;
};

/**
 * Expand a manifest into concrete boards.
 *
 * Manifest: { css?: path|path[], style?: cssText, partials?: {name: path}, data?, viewports?:
 *   {name: {width, height}}, locales?: {key: {lang, dir, label, data}}, states?: {name: override},
 *   defaults?: override, boards: [board] }
 * Board: { name, template (path) | html, viewport | width + height, styles?, data?, patch?,
 *   classes?, dir?, lang?, locale?, state?, css?, style?, states?, locales?,
 *   expand?: {locale?: [], state?: [], viewport?: []}, variants?: [override with name or suffix] }
 * Paths are relative to `baseDir`. Board names may use {locale}, {state} and {viewport}.
 */
export function expandManifest(manifest, baseDir, { only, warnings = new Set() } = {}) {
  ensure(isPlain(manifest) && Array.isArray(manifest.boards), "The manifest needs a boards array");
  const path = (p) => {
    ensure(typeof p === "string" && p, "Expected a file path");
    const full = isAbsolute(p) ? p : baseDir ? resolve(baseDir, p) : null;
    ensure(full, "Relative path " + p + " needs manifestPath or baseDir");
    return full;
  };
  const files = new Map();
  const load = (p, what) => {
    const full = path(p);
    if (!files.has(full)) files.set(full, readText(full, what));
    return files.get(full);
  };
  const sharedCSS = [...asList(manifest.css).map((p) => load(p, "Stylesheet")), ...asList(manifest.style)];
  const partials = {};
  for (const [name, p] of Object.entries(manifest.partials || {}))
    partials[name] = isPlain(p) ? String(p.html ?? "") : load(p, "Partial");
  // Partials named in templates but not listed resolve to partials/<name>.html beside the manifest.
  const partialProxy = new Proxy(partials, {
    get(target, name) {
      if (typeof name !== "string") return undefined;
      if (name in target) return target[name];
      const guess = baseDir && join(baseDir, "partials", name + ".html");
      if (guess && existsSync(guess)) return (target[name] = load(guess, "Partial"));
      return undefined;
    },
  });
  const viewports = manifest.viewports || {},
    locales = manifest.locales || {},
    sharedStates = manifest.states || {};
  const out = [],
    names = new Set();
  // Expanded labels fill {locale}, {state} and {viewport} in the name, or are appended to it.
  // A variant's own name is not extended; placeholders it does not set are dropped.
  const finish = (spec, labels, append = true) => {
    let name = String(spec.name ?? "").trim();
    ensure(name, "Every board needs a name");
    let appended = name;
    for (const [dim, label] of Object.entries(labels)) {
      if (name.includes("{" + dim + "}")) appended = appended.replaceAll("{" + dim + "}", label);
      else if (append) appended += " · " + label;
    }
    appended = appended
      .replace(/\s*·\s*\{(?:locale|state|viewport)\}/g, "")
      .replace(/\{(?:locale|state|viewport)\}\s*·?\s*/g, "")
      .trim();
    name = appended.slice(0, 80);
    if (only && !only.includes(name)) return;
    ensure(!names.has(name), "Duplicate board name: " + name);
    names.add(name);
    const vp = spec.viewport !== undefined ? viewports[spec.viewport] : null;
    if (spec.viewport !== undefined) ensure(vp, "Unknown viewport: " + spec.viewport);
    const width = dimension(spec.width ?? vp?.width, "width"),
      height = dimension(spec.height ?? vp?.height, "height");
    ensure(spec.template !== undefined || spec.html !== undefined, "Board " + name + " needs template or html");
    const source = spec.html !== undefined ? String(spec.html) : load(spec.template, "Template");
    const data = deepMerge(manifest.data || {}, spec.data || {});
    const local = new Set();
    let html = renderTemplate(source, data, { partials: partialProxy, warnings: local });
    // Patch values may use the same {{placeholders}}.
    const patches = asList(spec.patch).map((p) =>
      Object.fromEntries(
        Object.entries(p).map(([k, v]) => [k, typeof v === "string" && v.includes("{{") ? renderTemplate(v, data, { partials: partialProxy, warnings: local }) : v]),
      ),
    );
    html = transformMarkup(html, { patches, rootClasses: asList(spec.classes).map(String), warnings: local });
    local.forEach((w) => warnings.add(name + ": " + w));
    const css = [...sharedCSS, ...asList(spec.css).map((p) => load(p, "Stylesheet")), ...asList(spec.style)];
    const lang = spec.lang ?? (spec.locale !== undefined ? locales[spec.locale]?.lang ?? spec.locale : undefined);
    const dir = spec.dir ?? (lang && RTL.has(String(lang).toLowerCase().split("-")[0]) ? "rtl" : undefined);
    const board = {
      key: name,
      name,
      width,
      height,
      styles: { ...(spec.styles || {}) },
      html,
      css,
      dir: dir || null,
      lang: lang || null,
    };
    board.hash = createHash("sha256")
      .update(JSON.stringify({ v: SYNC_VERSION, html, css, width, height, styles: board.styles, dir: board.dir, lang: board.lang }))
      .digest("hex");
    out.push(board);
  };
  for (const raw of manifest.boards) {
    ensure(isPlain(raw), "Each board must be an object");
    const base = apply(apply({}, manifest.defaults), raw);
    const states = { ...sharedStates, ...(raw.states || {}) };
    const override = (dim, value) => {
      if (dim === "viewport") {
        const vp = viewports[value];
        ensure(vp, "Unknown viewport: " + value);
        return { viewport: value };
      }
      if (dim === "locale") {
        const l = locales[value];
        ensure(l || raw.locales?.[value], "Unknown locale: " + value);
        return apply(apply({ locale: value }, l), raw.locales?.[value]);
      }
      if (dim === "state") {
        if (value === "default" && !states.default) return {};
        ensure(states[value], "Unknown state: " + value);
        return states[value];
      }
      throw new Error("Unknown expand dimension: " + dim);
    };
    const label = (dim, value) =>
      dim === "viewport" ? viewports[value]?.label ?? value : dim === "locale" ? locales[value]?.label ?? value : states[value]?.label ?? value;
    // A board's own locale or state applies before expansion.
    let start = base;
    for (const dim of ["viewport", "locale", "state"])
      if (raw[dim] !== undefined && !(raw.expand && raw.expand[dim])) start = apply(start, override(dim, raw[dim]));
    const dims = Object.entries(raw.expand || {}).filter(([, values]) => asList(values).length);
    let combos = [{ spec: start, labels: {} }];
    for (const [dim, values] of dims) {
      ensure(["viewport", "locale", "state"].includes(dim), "Unknown expand dimension: " + dim);
      combos = combos.flatMap(({ spec, labels }) =>
        asList(values).map((value) => {
          let next = apply(spec, override(dim, value));
          // A named viewport replaces the board's own width and height.
          if (dim === "viewport") next = { ...next, width: undefined, height: undefined };
          return { spec: next, labels: { ...labels, [dim]: label(dim, value) } };
        }),
      );
    }
    for (const { spec, labels } of combos) finish(spec, labels);
    for (const v of raw.variants || []) {
      ensure(isPlain(v) && (v.name || v.suffix), "Each variant needs a name or suffix");
      let spec = start;
      const labels = {};
      for (const dim of ["viewport", "locale", "state"])
        if (v[dim] !== undefined) {
          spec = apply(spec, override(dim, v[dim]));
          labels[dim] = label(dim, v[dim]);
          if (dim === "viewport") spec = { ...spec, width: undefined, height: undefined };
        }
      spec = apply(spec, v);
      finish({ ...spec, name: v.name ?? base.name + " · " + v.suffix }, labels, false);
    }
  }
  if (only) for (const name of only) if (!names.has(name)) warnings.add("No board named " + name);
  return { boards: out, warnings };
}
export function loadManifest(args) {
  if (args.manifestPath !== undefined) {
    ensure(isAbsolute(args.manifestPath), "manifestPath must be absolute");
    const text = readText(args.manifestPath, "Manifest");
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch (e) {
      throw new Error("Manifest is not valid JSON: " + e.message);
    }
    return { manifest, baseDir: dirname(args.manifestPath) };
  }
  ensure(isPlain(args.manifest), "Pass manifestPath or manifest");
  if (args.baseDir !== undefined) ensure(isAbsolute(args.baseDir), "baseDir must be absolute");
  return { manifest: args.manifest, baseDir: args.baseDir ?? null };
}
