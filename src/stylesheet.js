// Resolve <style> blocks, class attributes and shared stylesheets into inline styles at import
// time. Stored layers keep only inline CSS, so the canvas, get_jsx and exports see the same
// nodes an agent would have produced by writing every style inline.
import * as css from "css-tree";
import { createHash } from "node:crypto";

const inherited = new Set(
  (
    "color font font-family font-size font-style font-variant font-weight font-stretch font-feature-settings " +
    "font-variation-settings font-variant-numeric font-variant-ligatures font-kerning font-synthesis font-size-adjust " +
    "line-height letter-spacing word-spacing text-align text-align-last text-indent text-transform text-shadow " +
    "text-rendering text-underline-position text-decoration-skip-ink text-wrap white-space word-break overflow-wrap " +
    "word-wrap hyphens tab-size direction visibility cursor list-style list-style-type list-style-position " +
    "list-style-image quotes caret-color accent-color color-scheme writing-mode text-orientation fill fill-opacity " +
    "fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray -webkit-font-smoothing " +
    "-moz-osx-font-smoothing -webkit-text-size-adjust"
  ).split(" "),
);
// Elements that keep a non-zero user-agent margin or padding after import. A universal reset
// adds nothing to other layers, so it is not copied onto them.
const uaMargin = new Set("p h1 h2 h3 h4 h5 h6 ul ol dl dd figure blockquote pre hr menu".split(" "));
const uaPadding = new Set("ul ol menu button".split(" "));
const dynamic = new Set(
  "hover active focus focus-visible focus-within visited target target-within user-invalid invalid valid autofill placeholder-shown indeterminate default".split(" "),
);

const isElement = (n) => !!n?.tagName;
const arr = (list) => (!list ? [] : Array.isArray(list) ? list : list.toArray());
const VHTML = { tagName: "html", attrs: [], childNodes: [], virtual: true, parentNode: null };
const VBODY = { tagName: "body", attrs: [], childNodes: [], virtual: true, parentNode: VHTML };
VHTML.childNodes.push(VBODY);

function attr(el, name) {
  const a = el.attrs?.find((x) => x.name === name);
  return a ? a.value : null;
}
function classes(el) {
  const v = attr(el, "class");
  return v ? v.trim().split(/\s+/).filter(Boolean) : [];
}
function parentOf(el, top) {
  if (el === VBODY) return VHTML;
  if (el === VHTML) return null;
  const p = el.parentNode;
  if (isElement(p)) return p;
  return p === top ? VBODY : null;
}
function siblings(el) {
  return (el.parentNode?.childNodes || []).filter(isElement);
}

// ---------------------------------------------------------------- selectors
function nthMatches(nth, index) {
  // index is 1-based.
  if (nth.type === "Identifier")
    return nth.name === "odd" ? index % 2 === 1 : nth.name === "even" ? index % 2 === 0 : false;
  const a = nth.a === null || nth.a === undefined ? 0 : Number(nth.a === "-" ? -1 : nth.a === "+" ? 1 : nth.a),
    b = nth.b === null || nth.b === undefined ? 0 : Number(nth.b);
  if (a === 0) return index === b;
  const n = (index - b) / a;
  return Number.isInteger(n) && n >= 0;
}
function compileSelector(selector, warnings) {
  // Compounds are listed left to right; each carries the combinator joining it to the previous one.
  const compounds = [];
  let current = { parts: [], combinator: null },
    pseudoElement = false,
    never = false;
  const spec = [0, 0, 0];
  for (const child of arr(selector.children)) {
    if (child.type === "Combinator") {
      compounds.push(current);
      current = { parts: [], combinator: child.name.trim() || " " };
      continue;
    }
    if (child.type === "PseudoElementSelector") {
      pseudoElement = child.name;
      continue;
    }
    if (child.type === "NestingSelector") {
      warnings.add("Left out nested CSS (&) rules");
      never = true;
      continue;
    }
    const part = compilePart(child, warnings);
    if (part.never) never = true;
    part.spec.forEach((v, i) => (spec[i] += v));
    current.parts.push(part);
  }
  compounds.push(current);
  return { compounds, spec, pseudoElement, never, text: css.generate(selector) };
}
function selectorListSpec(list) {
  return list.reduce(
    (best, s) => (compareSpec(s.spec, best) > 0 ? s.spec : best),
    [0, 0, 0],
  );
}
function compilePart(node, warnings) {
  switch (node.type) {
    case "TypeSelector": {
      const name = node.name.toLowerCase();
      if (name === "*") return { kind: "any", spec: [0, 0, 0] };
      return { kind: "type", name: name.replace(/^.*\|/, ""), spec: [0, 0, 1] };
    }
    case "IdSelector":
      return { kind: "id", name: node.name, spec: [1, 0, 0] };
    case "ClassSelector":
      return { kind: "class", name: node.name, spec: [0, 1, 0] };
    case "AttributeSelector":
      return {
        kind: "attr",
        name: node.name.name.toLowerCase(),
        matcher: node.matcher,
        value: node.value ? (node.value.type === "String" ? node.value.value : node.value.name) : null,
        insensitive: node.flags === "i",
        spec: [0, 1, 0],
      };
    case "PseudoClassSelector": {
      const name = node.name.toLowerCase();
      const args = arr(node.children)[0];
      if (["not", "is", "matches", "where", "has", "-webkit-any"].includes(name) && args?.type === "SelectorList") {
        const list = arr(args.children).map((s) => compileSelector(s, warnings));
        return {
          kind: name === "matches" || name === "-webkit-any" ? "is" : name,
          list,
          spec: name === "where" ? [0, 0, 0] : selectorListSpec(list),
        };
      }
      if (/^nth-(last-)?(child|of-type)$/.test(name) && args?.type === "Nth") {
        const of = args.selector ? arr(args.selector.children).map((s) => compileSelector(s, warnings)) : null;
        const spec = of ? selectorListSpec(of) : [0, 0, 0];
        return { kind: "nth", name, nth: args.nth, of, spec: [spec[0], spec[1] + 1, spec[2]] };
      }
      if (dynamic.has(name)) {
        warnings.add("Left out :" + name + " rules; a design shows one state");
        return { kind: "never", never: true, spec: [0, 1, 0] };
      }
      return { kind: "pseudo", name, spec: [0, 1, 0] };
    }
    default:
      warnings.add("Left out an unsupported selector: " + css.generate(node));
      return { kind: "never", never: true, spec: [0, 0, 0] };
  }
}
function matchPart(el, part, top) {
  if (el.virtual) {
    if (part.kind === "any") return true;
    if (part.kind === "type") return part.name === el.tagName;
    if (part.kind === "pseudo") return part.name === "root" && el === VHTML;
    if (part.kind === "not") return !part.list.some((s) => matchSelector(el, s, top));
    if (part.kind === "is" || part.kind === "where") return part.list.some((s) => matchSelector(el, s, top));
    return false;
  }
  switch (part.kind) {
    case "any":
      return true;
    case "type":
      return el.tagName.toLowerCase() === part.name;
    case "id":
      return attr(el, "id") === part.name;
    case "class":
      return classes(el).includes(part.name);
    case "attr": {
      let v = attr(el, part.name);
      if (v === null) return false;
      if (part.matcher === null || part.value === null) return true;
      let want = part.value;
      if (part.insensitive) {
        v = v.toLowerCase();
        want = want.toLowerCase();
      }
      switch (part.matcher) {
        case "=":
          return v === want;
        case "~=":
          return v.split(/\s+/).includes(want);
        case "|=":
          return v === want || v.startsWith(want + "-");
        case "^=":
          return want !== "" && v.startsWith(want);
        case "$=":
          return want !== "" && v.endsWith(want);
        case "*=":
          return want !== "" && v.includes(want);
        default:
          return false;
      }
    }
    case "not":
      return !part.list.some((s) => matchSelector(el, s, top));
    case "is":
    case "where":
      return part.list.some((s) => matchSelector(el, s, top));
    case "has":
      return part.list.some((s) => hasMatch(el, s, top));
    case "nth": {
      const ofType = part.name.endsWith("of-type");
      let list = siblings(el);
      if (ofType) list = list.filter((s) => s.tagName === el.tagName);
      if (part.of) list = list.filter((s) => part.of.some((sel) => matchSelector(s, sel, top)));
      if (!list.includes(el)) return false;
      const i = part.name.includes("last") ? list.length - list.indexOf(el) : list.indexOf(el) + 1;
      return nthMatches(part.nth, i);
    }
    case "pseudo": {
      const sib = siblings(el);
      switch (part.name) {
        case "first-child":
          return sib[0] === el;
        case "last-child":
          return sib.at(-1) === el;
        case "only-child":
          return sib.length === 1;
        case "first-of-type":
          return sib.find((s) => s.tagName === el.tagName) === el;
        case "last-of-type":
          return sib.findLast((s) => s.tagName === el.tagName) === el;
        case "only-of-type":
          return sib.filter((s) => s.tagName === el.tagName).length === 1;
        case "empty":
          return !(el.childNodes || []).some((c) => isElement(c) || (c.nodeName === "#text" && c.value));
        case "checked":
          return attr(el, "checked") !== null || attr(el, "selected") !== null;
        case "disabled":
          return attr(el, "disabled") !== null;
        case "enabled":
          return attr(el, "disabled") === null;
        case "required":
          return attr(el, "required") !== null;
        case "optional":
          return attr(el, "required") === null;
        case "link":
        case "any-link":
          return el.tagName === "a" && attr(el, "href") !== null;
        case "dir":
          return false;
        case "root":
          return false;
        case "scope":
          return false;
        default:
          return false;
      }
    }
    default:
      return false;
  }
}
// :has() with a relative selector: descendants by default, or a leading combinator.
function hasMatch(el, sel, top) {
  const lead = sel.compounds[0];
  const relative = lead.parts.length === 0 && sel.compounds.length > 1;
  const first = relative ? sel.compounds[1].combinator : " ";
  const candidates = [];
  const descend = (n) => {
    for (const c of (n.childNodes || []).filter(isElement)) {
      candidates.push(c);
      descend(c);
    }
  };
  if (first === ">") candidates.push(...(el.childNodes || []).filter(isElement));
  else if (first === "+" || first === "~") {
    const sib = siblings(el),
      i = sib.indexOf(el);
    candidates.push(...(first === "+" ? sib.slice(i + 1, i + 2) : sib.slice(i + 1)));
  } else descend(el);
  const inner = relative ? { ...sel, compounds: [{ ...sel.compounds[1], combinator: null }, ...sel.compounds.slice(2)] } : sel;
  return candidates.some((c) => matchSelector(c, inner, top, el));
}
function matchCompound(el, compound, top) {
  return compound.parts.every((p) => matchPart(el, p, top));
}
export function matchSelector(el, sel, top, scope = null) {
  if (sel.never || sel.pseudoElement) return false;
  const k = sel.compounds.length - 1;
  const from = (node, i) => {
    if (!node || !matchCompound(node, sel.compounds[i], top)) return false;
    if (i === 0) return scope ? isUnder(node, scope, top) : true;
    const comb = sel.compounds[i].combinator;
    if (comb === ">") return from(parentOf(node, top), i - 1);
    if (comb === " ") {
      for (let p = parentOf(node, top); p; p = parentOf(p, top)) {
        if (scope && p === scope) return false;
        if (from(p, i - 1)) return true;
      }
      return false;
    }
    if (node.virtual) return false;
    const sib = siblings(node),
      at = sib.indexOf(node);
    if (comb === "+") return at > 0 && from(sib[at - 1], i - 1);
    if (comb === "~") {
      for (let j = at - 1; j >= 0; j--) if (from(sib[j], i - 1)) return true;
      return false;
    }
    return false;
  };
  return from(el, k);
}
function isUnder(node, scope, top) {
  for (let p = parentOf(node, top); p; p = parentOf(p, top)) if (p === scope) return true;
  return false;
}
function compareSpec(x, y) {
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// ---------------------------------------------------------------- media queries
const units = { px: 1, em: 16, rem: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 4 / 3, pc: 16 };
function length(text) {
  const m = String(text).trim().match(/^(-?[\d.]+)([a-z]*)$/i);
  if (!m) return NaN;
  const unit = m[2].toLowerCase() || "px";
  return unit in units ? Number(m[1]) * units[unit] : NaN;
}
function feature(expr, vp, warnings) {
  const e = expr.trim().toLowerCase();
  // Range syntax: (width >= 600px), (400px <= width < 900px)
  const range = e.match(/^(?:([^<>=]+?)\s*(<=|<|>=|>|=)\s*)?(width|height|aspect-ratio)\s*(<=|<|>=|>|=)\s*([^<>=]+)$/) ||
    e.match(/^([^<>=]+?)\s*(<=|<|>=|>|=)\s*(width|height)$/);
  const value = (name) => (name === "width" ? vp.width : name === "height" ? vp.height : vp.width / vp.height);
  const cmp = (a, op, b) =>
    op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : op === ">=" ? a >= b : Math.abs(a - b) < 0.01;
  const ratioValue = (t) => {
    const r = t.split("/").map(Number);
    return r.length === 2 ? r[0] / r[1] : Number(t);
  };
  if (range) {
    if (range.length === 6 && range[3]) {
      const [, left, lop, name, rop, right] = range;
      const v = value(name),
        num = (t) => (name === "aspect-ratio" ? ratioValue(t) : length(t));
      return (left === undefined || cmp(num(left), lop, v)) && cmp(v, rop, num(right));
    }
    const [, left, op, name] = range;
    return cmp(length(left), op, value(name));
  }
  const [name, raw = ""] = e.split(":").map((s) => s.trim());
  const v = raw;
  switch (name) {
    case "min-width":
      return vp.width >= length(v);
    case "max-width":
      return vp.width <= length(v);
    case "min-height":
      return vp.height >= length(v);
    case "max-height":
      return vp.height <= length(v);
    case "width":
      return vp.width === length(v);
    case "height":
      return vp.height === length(v);
    case "orientation":
      return v === (vp.height >= vp.width ? "portrait" : "landscape");
    case "min-aspect-ratio":
      return vp.width / vp.height >= ratioValue(v);
    case "max-aspect-ratio":
      return vp.width / vp.height <= ratioValue(v);
    case "prefers-color-scheme":
      return v === "light";
    case "prefers-reduced-motion":
    case "prefers-contrast":
    case "forced-colors":
    case "inverted-colors":
      return v === "no-preference" || v === "none";
    case "hover":
    case "any-hover":
      return v === (vp.width >= 1024 ? "hover" : "none");
    case "pointer":
    case "any-pointer":
      return v === (vp.width >= 1024 ? "fine" : "coarse");
    case "color":
    case "min-resolution":
    case "-webkit-min-device-pixel-ratio":
      return true;
    default:
      warnings.add("Treated @media (" + name + ") as not matching");
      return false;
  }
}
export function mediaMatches(text, vp, warnings = new Set()) {
  return splitTop(text, ",").some((query) => {
    let q = query.trim().toLowerCase().replace(/^only\s+/, "");
    let negate = false;
    if (q.startsWith("not ")) {
      negate = true;
      q = q.slice(4);
    }
    let ok = true;
    const typeMatch = q.match(/^(all|screen|print|speech)\b/);
    if (typeMatch) {
      ok = typeMatch[1] !== "print" && typeMatch[1] !== "speech";
      q = q.slice(typeMatch[0].length).replace(/^\s*and\s*/, "");
    }
    const features = [...q.matchAll(/\(([^()]*)\)/g)].map((m) => m[1]);
    const joiner = /\)\s*or\s*\(/.test(q) ? "or" : "and";
    if (features.length) {
      const results = features.map((f) => feature(f, vp, warnings));
      ok = ok && (joiner === "or" ? results.some(Boolean) : results.every(Boolean));
    }
    return negate ? !ok : ok;
  });
}
function splitTop(text, sep) {
  const out = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

// ---------------------------------------------------------------- compile and apply
const valueText = (decl) =>
  decl.value.type === "Raw" ? decl.value.value.trim() : css.generate(decl.value);
const compiled = new Map();
// Parse stylesheets once per distinct text; a design pack is shared by every board in a sync.
export function compileCSS(texts, warnings = new Set()) {
  const key = createHash("sha1").update(texts.join("\u0000")).digest("hex");
  const hit = compiled.get(key);
  if (hit) {
    hit.warnings.forEach((w) => warnings.add(w));
    return hit;
  }
  const local = new Set(),
    rules = [];
  let order = 0;
  const visit = (children, media) => {
    for (const node of children) {
      if (node.type === "Rule") {
        if (node.prelude.type !== "SelectorList") continue;
        const selectors = arr(node.prelude.children).map((s) => compileSelector(s, local));
        if (selectors.some((s) => s.pseudoElement))
          local.add("Left out ::" + selectors.find((s) => s.pseudoElement).pseudoElement + " rules; add the content as a layer");
        const decls = [];
        for (const d of arr(node.block.children))
          if (d.type === "Declaration") decls.push({ prop: d.property.toLowerCase().startsWith("--") ? d.property : d.property.toLowerCase(), value: valueText(d), important: !!d.important });
          else if (d.type === "Rule") local.add("Left out nested CSS rules");
        const live = selectors.filter((s) => !s.never && !s.pseudoElement);
        if (live.length && decls.length) rules.push({ selectors: live, decls, order: order++, media });
        continue;
      }
      if (node.type !== "Atrule") continue;
      const name = node.name.toLowerCase();
      if ((name === "media" || name === "supports" || name === "layer" || name === "container") && node.block) {
        if (name === "container") local.add("Treated @container rules as matching the board");
        const prelude = node.prelude ? css.generate(node.prelude) : "";
        visit(arr(node.block.children), name === "media" ? [...(media || []), prelude] : media);
        continue;
      }
      if (name === "charset" || (name === "layer" && !node.block)) continue;
      local.add("Left out @" + name + " rules");
    }
  };
  for (const text of texts) {
    try {
      visit(arr(css.parse(text, { parseCustomProperty: false }).children), null);
    } catch (e) {
      local.add("Could not parse a stylesheet: " + e.message);
    }
  }
  // Index rules by the key of their rightmost compound so each element checks few rules.
  const buckets = { id: new Map(), class: new Map(), type: new Map(), any: [] };
  for (const rule of rules)
    rule.selectors.forEach((sel, si) => {
      const last = sel.compounds.at(-1).parts;
      const pick = last.find((p) => p.kind === "id") || last.find((p) => p.kind === "class") || last.find((p) => p.kind === "type");
      const entry = { rule, si };
      if (!pick) buckets.any.push(entry);
      else {
        const map = buckets[pick.kind];
        if (!map.has(pick.name)) map.set(pick.name, []);
        map.get(pick.name).push(entry);
      }
    });
  const value = { rules, buckets, warnings: local };
  compiled.set(key, value);
  if (compiled.size > 32) compiled.delete(compiled.keys().next().value);
  local.forEach((w) => warnings.add(w));
  return value;
}
function candidates(sheet, el) {
  const out = [...sheet.buckets.any];
  const id = el.virtual ? null : attr(el, "id");
  if (id && sheet.buckets.id.has(id)) out.push(...sheet.buckets.id.get(id));
  if (!el.virtual) for (const c of classes(el)) if (sheet.buckets.class.has(c)) out.push(...sheet.buckets.class.get(c));
  const tag = el.tagName.toLowerCase();
  if (sheet.buckets.type.has(tag)) out.push(...sheet.buckets.type.get(tag));
  return out;
}
function inlineDecls(text) {
  const out = [];
  if (!text) return out;
  try {
    const tree = css.parse(text, { context: "declarationList", parseCustomProperty: false });
    arr(tree.children).forEach((d) => {
      if (d.type === "Declaration")
        out.push({ prop: d.property.startsWith("--") ? d.property : d.property.toLowerCase(), value: valueText(d), important: !!d.important });
    });
  } catch {
    // Leave malformed inline CSS to the importer, which reports it.
    return null;
  }
  return out;
}
const universalOnly = (sel) =>
  sel.compounds.length === 1 && sel.compounds[0].parts.every((p) => p.kind === "any");
function cascade(el, sheet, top, vp, warnings) {
  const entries = [];
  for (const { rule, si } of candidates(sheet, el)) {
    if (rule.media && !rule.media.every((m) => mediaMatches(m, vp, warnings))) continue;
    const sel = rule.selectors[si];
    if (!matchSelector(el, sel, top)) continue;
    // A rule listed under several matching selectors applies once, with the highest specificity.
    const prior = entries.find((e) => e.rule === rule);
    if (prior) {
      if (compareSpec(sel.spec, prior.spec) > 0) prior.spec = sel.spec;
      continue;
    }
    entries.push({ rule, spec: sel.spec, universal: universalOnly(sel) });
  }
  const decls = [];
  for (const e of entries)
    e.rule.decls.forEach((d, i) => decls.push({ ...d, spec: e.spec, order: e.rule.order, index: i, inline: false, universal: e.universal }));
  return decls;
}
function ordered(decls) {
  decls.sort(
    (x, y) =>
      Number(x.important) - Number(y.important) ||
      Number(x.inline) - Number(y.inline) ||
      compareSpec(x.spec, y.spec) ||
      x.order - y.order ||
      x.index - y.index,
  );
  // A later declaration moves its property to the end, so it wins over shorthands set in
  // between. A property repeated inside one block keeps its first place, as inline styles do.
  const out = new Map(),
    owner = new Map();
  for (const d of decls) {
    const block = d.inline ? "inline" : d.order;
    if (!(out.has(d.prop) && owner.get(d.prop) === block)) out.delete(d.prop);
    out.set(d.prop, d.value);
    owner.set(d.prop, block);
  }
  return out;
}
const isZero = (v) => /^0(px|em|rem|%)?(\s+0(px|em|rem|%)?){0,3}$/.test(v.trim());
// A universal declaration that only restates what the importer already guarantees.
function redundantUniversal(d, tag) {
  if (d.prop === "box-sizing" && d.value === "border-box") return true;
  if (/^margin(-|$)/.test(d.prop) && isZero(d.value) && !uaMargin.has(tag)) return true;
  if (/^padding(-|$)/.test(d.prop) && isZero(d.value) && !uaPadding.has(tag)) return true;
  if (d.prop === "border" && /^(0|none)$/.test(d.value) && tag !== "button" && tag !== "hr") return true;
  return false;
}
const varRefs = (value) => [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);

/**
 * Inline matching rules into each element's style attribute and remove <style> elements and
 * class attributes, in place. `top` is the parse5 fragment.
 */
export function applyCSS(top, texts, { viewport = { width: 1440, height: 900 }, tokens = [], warnings = new Set() } = {}) {
  const styles = [];
  const strip = (n) => {
    for (const c of [...(n.childNodes || [])]) {
      if (c.tagName === "style") {
        styles.push((c.childNodes || []).map((t) => t.value || "").join(""));
        n.childNodes.splice(n.childNodes.indexOf(c), 1);
      } else if (c.tagName === "template") continue;
      else strip(c);
    }
  };
  strip(top);
  const all = [...texts, ...styles].filter((t) => t && t.trim());
  const hasClass = (() => {
    const visit = (n) => (n.childNodes || []).some((c) => (isElement(c) && attr(c, "class") !== null) || visit(c));
    return visit(top);
  })();
  if (!all.length) {
    if (hasClass) removeClasses(top);
    return { applied: false };
  }
  const sheet = compileCSS(all, warnings);
  const vp = { width: Number(viewport.width) || 1440, height: Number(viewport.height) || 900 };
  // Inherited values and custom properties from html, body and :root reach the top-level layers.
  const rootDecls = [
    ...cascade(VHTML, sheet, top, vp, warnings).map((d) => ({ ...d, scope: 0 })),
    ...cascade(VBODY, sheet, top, vp, warnings).map((d) => ({ ...d, scope: 1 })),
  ];
  const rootVars = ordered(rootDecls.filter((d) => d.prop.startsWith("--")));
  const rootInherited = ordered(
    rootDecls.filter((d) => inherited.has(d.prop)).map((d) => ({ ...d, order: d.order + d.scope * 1e6 })),
  );
  const results = new Map();
  const visit = (n) => {
    for (const el of (n.childNodes || []).filter(isElement)) {
      const tag = el.tagName.toLowerCase();
      const decls = cascade(el, sheet, top, vp, warnings).filter((d) => !(d.universal && !d.important && redundantUniversal(d, tag)));
      const own = inlineDecls(attr(el, "style"));
      if (own === null) {
        visit(el);
        continue;
      }
      own.forEach((d, i) => decls.push({ ...d, spec: [0, 0, 0], order: Infinity, index: i, inline: true }));
      if (decls.length) results.set(el, ordered(decls));
      visit(el);
    }
  };
  visit(top);
  // Custom properties defined at the root are copied only where the subtree uses them.
  const used = new Set();
  for (const map of results.values()) for (const v of map.values()) varRefs(v).forEach((r) => used.add(r));
  for (const v of rootInherited.values()) varRefs(v).forEach((r) => used.add(r));
  const queue = [...used];
  while (queue.length) {
    const name = queue.pop();
    const v = rootVars.get(name);
    if (v === undefined) continue;
    for (const r of varRefs(v)) if (!used.has(r)) used.add(r), queue.push(r);
  }
  const tokenValue = new Map(tokens.map((t) => [t.name, String(t.value)]));
  const lead = new Map();
  for (const [k, v] of rootVars) if (used.has(k) && tokenValue.get(k) !== v) lead.set(k, v);
  for (const [k, v] of rootInherited) lead.set(k, v);
  for (const el of (top.childNodes || []).filter(isElement)) {
    if (!lead.size) break;
    const own = results.get(el) || new Map();
    const merged = new Map(lead);
    for (const [k, v] of own) {
      merged.delete(k);
      merged.set(k, v);
    }
    results.set(el, merged);
  }
  for (const [el, map] of results) {
    const text = [...map].map(([k, v]) => k + ":" + v).join(";");
    const at = el.attrs.findIndex((a) => a.name === "style");
    if (at === -1) el.attrs.push({ name: "style", value: text });
    else el.attrs[at] = { name: "style", value: text };
  }
  removeClasses(top);
  return { applied: true, rules: sheet.rules.length };
}
function removeClasses(n) {
  for (const c of n.childNodes || []) {
    if (isElement(c)) c.attrs = c.attrs.filter((a) => a.name !== "class");
    removeClasses(c);
  }
}
// Exported for template patches, which select elements with the same matcher.
export function querySelectorAll(top, selectorText, warnings = new Set()) {
  const list = arr(css.parse(selectorText, { context: "selectorList" }).children).map((s) => compileSelector(s, warnings));
  const out = [];
  const visit = (n) => {
    for (const el of (n.childNodes || []).filter(isElement)) {
      if (list.some((s) => matchSelector(el, s, top))) out.push(el);
      visit(el);
    }
  };
  visit(top);
  return out;
}
