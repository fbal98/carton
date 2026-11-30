// Deterministic layout checks for one rendered board. lintInPage runs inside Chromium with the
// board at the page origin and the viewport sized to the board, so it sees the board as a
// device would. It must stay self-contained: Playwright serializes it into the page.
export function lintInPage({ boardId, names, max = 300 }) {
  const board = document.querySelector('[data-node="' + boardId + '"]');
  if (!board) return { error: "Board was not rendered", issues: [] };
  const B = board.getBoundingClientRect();
  const issues = [];
  const style = new Map();
  const cs = (el) => {
    let s = style.get(el);
    if (!s) style.set(el, (s = getComputedStyle(el)));
    return s;
  };
  const box = (r) => ({
    x: Math.round(r.left - B.left),
    y: Math.round(r.top - B.top),
    width: Math.round(r.right - r.left),
    height: Math.round(r.bottom - r.top),
  });
  const label = (el) => {
    const id = el?.getAttribute?.("data-node");
    return { nodeId: id || null, layer: id ? (names[id] ?? null) : null };
  };
  const add = (rule, severity, el, rect, message) => {
    if (issues.length < max) issues.push({ rule, severity, ...label(el), rect: rect ? box(rect) : null, message });
  };
  const arabic = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE]/;
  const inSvg = (el) => el.tagName.toLowerCase() !== "svg" && !!el.closest("svg");
  const hiddenCache = new Map();
  const hidden = (el) => {
    if (!el || el === board.parentElement) return false;
    if (hiddenCache.has(el)) return hiddenCache.get(el);
    const s = cs(el);
    const v = s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse" || Number(s.opacity) === 0 || hidden(el.parentElement);
    hiddenCache.set(el, v);
    return v;
  };
  const union = (rects) =>
    rects.reduce(
      (u, r) => ({ left: Math.min(u.left, r.left), top: Math.min(u.top, r.top), right: Math.max(u.right, r.right), bottom: Math.max(u.bottom, r.bottom) }),
      { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const blend = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
  const luminance = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const background = (el) => {
    const layers = [];
    for (let e = el; e && e !== board.parentElement; e = e.parentElement) {
      const s = cs(e);
      if (s.backgroundImage !== "none") return null;
      const c = rgba(s.backgroundColor);
      if (c[3] > 0) {
        layers.push(c);
        if (c[3] >= 0.999) break;
      }
    }
    return layers.reverse().reduce((under, c) => blend(c, under), [255, 255, 255]);
  };
  const opacity = (el) => {
    let o = 1;
    for (let e = el; e && e !== board.parentElement; e = e.parentElement) o *= Number(cs(e).opacity);
    return o;
  };
  const hasBox = (el) => {
    const s = cs(el);
    return (
      rgba(s.backgroundColor)[3] > 0 ||
      s.backgroundImage !== "none" ||
      s.boxShadow !== "none" ||
      ["Top", "Right", "Bottom", "Left"].some((side) => parseFloat(s["border" + side + "Width"]) > 0 && s["border" + side + "Style"] !== "none")
    );
  };
  const contains = (a, b) => a !== b && a.contains(b);
  // An element is hidden at a point when an opaque layer painted above it covers that point.
  const occluded = (x, y, el) => {
    for (const e of document.elementsFromPoint(x, y)) {
      if (e === el || el.contains(e) || e.contains(el)) return false;
      const s = cs(e);
      if (rgba(s.backgroundColor)[3] > 0.9 || s.backgroundImage !== "none" || e.tagName === "IMG") return true;
    }
    return false;
  };

  // Text leaves: elements with their own visible text, measured by their line boxes.
  const texts = [];
  for (const el of [board, ...board.querySelectorAll("*")]) {
    if (inSvg(el) || hidden(el)) continue;
    const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    if (!nodes.length) continue;
    const rects = [];
    for (const n of nodes) {
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const q of range.getClientRects()) if (q.width > 0.5 && q.height > 0.5) rects.push(q);
    }
    if (!rects.length) continue;
    texts.push({ el, rects, u: union(rects), text: nodes.map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim() });
  }
  const short = (t) => (t.length > 40 ? t.slice(0, 39) + "…" : t);

  for (const t of texts) {
    const s = cs(t.el);
    const truncates = s.textOverflow === "ellipsis" || (s.webkitLineClamp && s.webkitLineClamp !== "none");
    // Clipping by an ancestor (or the element itself) that hides overflow.
    let reported = false;
    for (let e = t.el; e && !reported; e = e === board ? null : e.parentElement) {
      const es = cs(e);
      const ox = es.overflowX !== "visible",
        oy = es.overflowY !== "visible";
      if (!ox && !oy) continue;
      const r = e.getBoundingClientRect();
      const clip = { left: r.left + e.clientLeft, top: r.top + e.clientTop };
      clip.right = clip.left + e.clientWidth;
      clip.bottom = clip.top + e.clientHeight;
      const outX = ox && (t.u.left < clip.left - 1.5 || t.u.right > clip.right + 1.5);
      const outY = oy && (t.u.top < clip.top - 1.5 || t.u.bottom > clip.bottom + 1.5);
      if (!outX && !outY) continue;
      reported = true;
      const scrolls = /auto|scroll/.test(outX ? es.overflowX : es.overflowY);
      if (scrolls) break;
      if (e === t.el && truncates) {
        add("text-truncated", "warn", t.el, t.u, 'Text is truncated: "' + short(t.text) + '"');
        break;
      }
      const hiddenBelow = t.u.top >= clip.bottom - 1;
      if (e === board) {
        if (outX) add("text-off-board", "error", t.el, t.u, 'Text runs past the board edge: "' + short(t.text) + '"');
        else if (!hiddenBelow) add("cut-at-board-edge", "info", t.el, t.u, 'Text is cut by the bottom of the board: "' + short(t.text) + '"');
        break;
      }
      // A tall region cut only at its bottom is content continuing below the fold, as on a phone.
      const foldOnly = !outX && t.u.top >= clip.top - 1.5 && clip.bottom - clip.top >= 0.3 * B.height;
      if (foldOnly) {
        if (!hiddenBelow) add("cut-at-board-edge", "info", t.el, t.u, 'Text continues below the fold of "' + (label(e).layer || e.tagName.toLowerCase()) + '": "' + short(t.text) + '"');
        break;
      }
      add("text-clipped", "error", t.el, t.u, 'Text is clipped by "' + (label(e).layer || e.tagName.toLowerCase()) + '": "' + short(t.text) + '"');
    }
    if (truncates && !reported && (t.el.scrollWidth > t.el.clientWidth + 1 || t.el.scrollHeight > t.el.clientHeight + 1))
      add("text-truncated", "warn", t.el, t.u, 'Text is truncated: "' + short(t.text) + '"');
    // Text spilling out of the nearest visible box around it.
    if (!reported) {
      let holder = null;
      for (let e = t.el; e && e !== board; e = e.parentElement)
        if (hasBox(e)) {
          holder = e;
          break;
        }
      if (holder && cs(holder).overflowX === "visible") {
        const r = holder.getBoundingClientRect();
        const dx = Math.max(r.left - t.u.left, t.u.right - r.right),
          dy = Math.max(r.top - t.u.top, t.u.bottom - r.bottom);
        if (dx > 2 || dy > 2)
          add("text-overflow", "error", t.el, t.u, 'Text spills out of "' + (label(holder).layer || holder.tagName.toLowerCase()) + '" by ' + Math.round(Math.max(dx, dy)) + 'px: "' + short(t.text) + '"');
      }
    }
    // Contrast against the composited background colour.
    const bg = background(t.el);
    if (bg) {
      const fg = rgba(s.color),
        alpha = fg[3] * opacity(t.el);
      const shown = blend([fg[0], fg[1], fg[2], alpha], bg);
      const size = parseFloat(s.fontSize),
        weight = Number(s.fontWeight) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const need = large ? 3 : 4.5,
        got = ratio(shown, bg);
      if (got < need - 0.005)
        add("contrast", got < (large ? 2.2 : 3) ? "error" : "warn", t.el, t.u, "Contrast " + got.toFixed(2) + ":1 is below " + need + ':1: "' + short(t.text) + '"');
    }
    // Right-to-left content.
    const rtl = s.direction === "rtl";
    const arabicWords = t.text.split(/\s+/).filter((w) => arabic.test(w)).length;
    if (!rtl && arabicWords >= 2) add("rtl-missing-dir", "warn", t.el, t.u, 'Arabic text is laid out left to right; set dir="rtl" on its container: "' + short(t.text) + '"');
    if (rtl && s.textAlign === "left") add("rtl-physical-align", "warn", t.el, t.u, 'text-align:left does not mirror in RTL; use start: "' + short(t.text) + '"');
    if (rtl && !["isolate", "isolate-override", "plaintext", "embed"].includes(s.unicodeBidi) && /(^|[^\d])[+(]?\d[\d\s()-]{5,}\d/.test(t.text) && /[+()-]|\d\s+\d/.test(t.text.match(/[+(]?\d[\d\s()-]{5,}\d/)?.[0] || ""))
      add("rtl-number-isolation", "warn", t.el, t.u, 'Number may reorder in RTL; wrap it in <span dir="ltr">: "' + short(t.text) + '"');
  }

  // Overlapping text, measured line box against line box.
  const overlapLimit = 40;
  let overlaps = 0;
  for (let i = 0; i < texts.length && overlaps < overlapLimit; i++)
    for (let j = i + 1; j < texts.length && overlaps < overlapLimit; j++) {
      const a = texts[i],
        b = texts[j];
      if (contains(a.el, b.el) || contains(b.el, a.el)) continue;
      if (a.u.right <= b.u.left || b.u.right <= a.u.left || a.u.bottom <= b.u.top || b.u.bottom <= a.u.top) continue;
      let hit = null;
      for (const p of a.rects)
        for (const q of b.rects) {
          const w = Math.min(p.right, q.right) - Math.max(p.left, q.left),
            h = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
          if (w <= 2 || h <= 2) continue;
          const x = Math.max(p.left, q.left) + w / 2,
            y = Math.max(p.top, q.top) + h / 2;
          if (!occluded(x, y, a.el) && !occluded(x, y, b.el)) hit = union([p, q]);
        }
      if (hit) {
        overlaps++;
        add("overlap", "error", a.el, hit, 'Text "' + short(a.text) + '" overlaps "' + short(b.text) + '"');
      }
    }
  // Text drawn over an icon.
  const icons = [...board.querySelectorAll("svg, img")].filter((el) => !inSvg(el) && !hidden(el));
  for (const icon of icons) {
    const r = icon.getBoundingClientRect();
    if (r.width * r.height === 0 || r.width > 64 || r.height > 64) continue;
    for (const t of texts) {
      if (contains(t.el, icon) || contains(icon, t.el)) continue;
      let area = 0;
      for (const q of t.rects) area += Math.max(0, Math.min(q.right, r.right) - Math.max(q.left, r.left)) * Math.max(0, Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top));
      const cx = r.left + r.width / 2,
        cy = r.top + r.height / 2;
      if (area > 0.3 * r.width * r.height && !occluded(cx, cy, icon) && !occluded(cx, cy, t.el)) {
        add("overlap", "warn", icon, union([r, t.u]), 'An icon overlaps text "' + short(t.text) + '"');
        break;
      }
    }
  }
  // Boxes and media running past the board edges.
  for (const el of board.querySelectorAll("*")) {
    if (inSvg(el) || hidden(el)) continue;
    const tag = el.tagName.toLowerCase();
    const leaf = tag === "img" || tag === "svg" || tag === "button" || (!el.children.length && hasBox(el));
    if (!leaf) continue;
    let r = el.getBoundingClientRect();
    if (r.width * r.height === 0) continue;
    let scrolls = false;
    for (let e = el.parentElement; e && e !== board; e = e.parentElement) {
      const es = cs(e);
      if (es.overflowX === "visible" && es.overflowY === "visible") continue;
      if (/auto|scroll/.test(es.overflowX + es.overflowY)) scrolls = true;
      const c = e.getBoundingClientRect();
      r = { left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom) };
    }
    if (scrolls || r.right <= r.left || r.bottom <= r.top) continue;
    if (r.left < B.left - 2 || r.right > B.right + 2)
      add("off-board", "error", el, r, "Layer runs " + Math.round(Math.max(B.left - r.left, r.right - B.right)) + "px past the board edge");
  }
  // Flex rows reversed inside right-to-left content are mirrored twice.
  for (const el of [board, ...board.querySelectorAll("*")]) {
    if (inSvg(el) || hidden(el)) continue;
    const s = cs(el);
    if (s.direction === "rtl" && /flex/.test(s.display) && s.flexDirection === "row-reverse")
      add("rtl-row-reverse", "warn", el, el.getBoundingClientRect(), "row-reverse inside dir=rtl mirrors this row twice");
  }
  const order = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  return { width: B.width, height: B.height, issues };
}

// Regions to crop around flagged issues: padded, merged when they touch, largest problems first.
// Only regions with an error, or with overlapping layers, are worth a picture; a contrast
// ratio or a truncation reads fine as text.
export function cropRegions(issues, size, { pad = 20, max = 4 } = {}) {
  const rects = issues
    .filter((i) => i.rect && (i.severity === "error" || i.rule === "overlap"))
    .map((i) => ({
      x: Math.max(0, i.rect.x - pad),
      y: Math.max(0, i.rect.y - pad),
      right: Math.min(size.width, i.rect.x + i.rect.width + pad),
      bottom: Math.min(size.height, i.rect.y + i.rect.height + pad),
      issues: [i],
    }))
    .filter((r) => r.right > r.x && r.bottom > r.y);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i],
          b = rects[j];
        if (a.x <= b.right && b.x <= a.right && a.y <= b.bottom && b.y <= a.bottom) {
          rects[i] = {
            x: Math.min(a.x, b.x),
            y: Math.min(a.y, b.y),
            right: Math.max(a.right, b.right),
            bottom: Math.max(a.bottom, b.bottom),
            issues: [...a.issues, ...b.issues],
          };
          rects.splice(j, 1);
          merged = true;
          break outer;
        }
      }
  }
  const weight = (r) => r.issues.reduce((n, i) => n + (i.severity === "error" ? 10 : 1), 0);
  return rects
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, max)
    .map((r) => ({ x: r.x, y: r.y, width: r.right - r.x, height: r.bottom - r.y, issues: r.issues }));
}
