const $ = (s) => document.querySelector(s);
const token = location.hash.slice(1) || sessionStorage.getItem("carton-key");
if (token) {
  sessionStorage.setItem("carton-key", token);
  history.replaceState(null, "", location.pathname);
}
const CANVAS_BODY = "<!--carton-canvas-->";
// Shader scenes per top-level layer, so patching one artboard leaves the others running.
const shaderScenes = new Map();
let canvasLoading = false;
let S,
  nodes = new Map(),
  tab = "Design",
  tool = "select",
  zoom = 1,
  pan = { x: 46, y: 62 },
  gesture = null,
  points = [],
  canvasDoc,
  world,
  submitModal,
  noticeTimer,
  busy = 0,
  layerFocus,
  editing = null,
  lastPress = null;
// Layer rows whose children are shown. Everything starts collapsed except ancestors of the selection.
const expanded = new Set();
const e = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const sel = () => nodes.get(S?.selection.at(-1));
const field = (label, name, value = "", type = "text") =>
  '<label class="field">' +
  e(label) +
  '<input type="' +
  type +
  '" name="' +
  name +
  '" value="' +
  e(value) +
  '"></label>';
const area = (label, name, value = "") =>
  '<label class="field">' +
  e(label) +
  '<textarea class="code" name="' +
  name +
  '">' +
  e(value) +
  "</textarea></label>";
const selectField = (label, name, values, current) =>
  '<label class="field">' +
  label +
  '<select name="' +
  name +
  '">' +
  values
    .map(
      (v) =>
        "<option " +
        (v === current ? "selected" : "") +
        ">" +
        e(v) +
        "</option>",
    )
    .join("") +
  "</select></label>";
function notice(s) {
  $("#notice").textContent = s;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($("#notice").textContent = ""), 5000);
}
async function request(path, body, signal) {
  const resp = await fetch(path, {
    signal,
    headers: {
      Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (resp.status === 204) return null;
  const result = await resp.json();
  if (!resp.ok) throw new Error(result.error || resp.statusText);
  return result;
}
// The long poll in flight; an edit cancels it so the new state is downloaded once, not twice.
let waiting = null;
async function refresh(force = false, wait = false) {
  if (wait) waiting = new AbortController();
  const s = await request(
    "/api/state" + (!force && S ? "?rev=" + S.rev + (wait ? "&wait=1" : "") : ""),
    undefined,
    wait ? waiting.signal : undefined,
  ).finally(() => wait && (waiting = null));
  if (!s || (S && (force ? S.rev > s.rev : S.rev >= s.rev))) return;
  // A drag or inline text edit owns the canvas; the next poll picks up this revision.
  if ((gesture || editing) && !force) return;
  // The server sends only the top-level layers that changed since the revision we had.
  if (s.base !== null && s.base !== S?.rev) return refresh(true);
  const have = new Map((s.base === null ? [] : S.parts).map((p) => [p.id, p])),
    got = new Map(s.parts.map((p) => [p.id, p]));
  const parts = s.order.map((id) => got.get(id) || have.get(id));
  if (parts.some((p) => !p)) return refresh(true);
  s.parts = parts;
  s.nodes = [s.root, ...parts.flatMap((p) => p.nodes)];
  // A click the server has not confirmed yet wins over an older polled selection.
  if (wantedSelection) s.selection = wantedSelection;
  const changedPage = s.pageId !== S?.pageId || s.fileId !== S?.fileId,
    changedShell = s.shell !== S?.shell || changedPage,
    previousParts = S?.parts || [],
    previousSelection = S?.selection || [];
  s.canvas = s.shell.replace(CANVAS_BODY, () => s.parts.map((p) => p.html).join(""));
  S = s;
  nodes = new Map(s.nodes.map((n) => [n.id, n]));
  $("#filename").textContent = s.name;
  document.title = s.name + " · Carton";
  renderPages();
  revealSelection(previousSelection);
  $("#empty").hidden = !!nodes.get(s.rootId)?.children.length;
  $("#tools .active")?.classList.remove("active");
  $('[data-tool="' + tool + '"]').classList.add("active");
  if (force || !$("#inspector").contains(document.activeElement)) inspector();
  if (changedShell || !world || canvasLoading) {
    const frame = $("#canvas");
    canvasLoading = true;
    frame.onload = () => {
      canvasLoading = false;
      canvasDoc = frame.contentDocument;
      mountCanvas();
      if (changedPage) fit();
      else transform();
    };
    frame.srcdoc = s.canvas;
  } else patchCanvas(previousParts, s.parts);
}
// Rebuilding the lists drops focus; put it back on the same row so keyboard users keep their place.
function keepFocus(list, attr, render) {
  const had = list.contains(document.activeElement)
    ? document.activeElement.closest("[" + attr + "]")?.getAttribute(attr)
    : null;
  render();
  if (had) list.querySelector("[" + attr + '="' + had + '"]')?.focus({ preventScroll: true });
}
function renderPages() {
  keepFocus($("#pages"), "data-page", () => {
    $("#pages").innerHTML = S.pages
      .map((p) =>
        p.type === "divider"
          ? "<hr>"
          : '<button data-page="' +
            p.id +
            '" title="' +
            e(p.name) +
            ' (F2 for settings)"' +
            (p.isActive ? ' class="active" aria-current="page"' : "") +
            '><span class="name">' +
            e(p.name) +
            "</span></button>",
      )
      .join("");
  });
}
function renderLayers() {
  const rows = [],
    visible = [];
  function layer(id, depth, pos, size) {
    const n = nodes.get(id);
    if (!n) return;
    const open = expanded.has(id),
      kids = n.children.filter((c) => nodes.has(c));
    visible.push(id);
    rows.push(
      '<div role="treeitem" draggable="true" tabindex="-1" data-layer="' +
        id +
        '" class="layer' +
        (S.selection.includes(id) ? " active" : "") +
        '" aria-level="' +
        (depth + 1) +
        '" aria-posinset="' +
        pos +
        '" aria-setsize="' +
        size +
        '" aria-selected="' +
        S.selection.includes(id) +
        '"' +
        (kids.length ? ' aria-expanded="' + open + '"' : "") +
        ' title="' +
        e(n.name) +
        '" style="--depth:' +
        depth +
        '"><span class="twisty" aria-hidden="true">' +
        (kids.length ? (open ? "▾" : "▸") : "") +
        '</span><span class="glyph" aria-hidden="true">' +
        (n.board ? "▦" : n.tag === "svg" ? "◇" : n.text ? "T" : "□") +
        '</span><span class="name">' +
        e(n.name) +
        "</span></div>",
    );
    if (open) kids.forEach((c, i) => layer(c, depth + 1, i + 1, kids.length));
  }
  const top = nodes.get(S.rootId)?.children || [];
  top.forEach((id, i) => layer(id, 0, i + 1, top.length));
  if (!visible.includes(layerFocus))
    layerFocus = visible.find((id) => S.selection.includes(id)) || visible[0];
  keepFocus($("#layers"), "data-layer", () => {
    $("#layers").innerHTML = rows.join("");
    $('[data-layer="' + layerFocus + '"]')?.setAttribute("tabindex", "0");
  });
  $("#layers").hidden = !rows.length;
  $("#nolayers").hidden = !!rows.length;
}
// Render the layer tree, expanding the ancestors of newly selected layers and scrolling to them.
function revealSelection(previous) {
  const added = S.selection.filter((id) => !previous.includes(id));
  for (const id of added)
    for (let p = nodes.get(id)?.parentId; p && p !== S.rootId; p = nodes.get(p)?.parentId)
      expanded.add(p);
  if (added.length) layerFocus = added[0];
  renderLayers();
  if (added.length && !$("#layers").contains(document.activeElement))
    $('[data-layer="' + added[0] + '"]')?.scrollIntoView({ block: "nearest" });
}
function toggleLayer(id, open = !expanded.has(id)) {
  if (open) expanded.add(id);
  else expanded.delete(id);
  layerFocus = id;
  renderLayers();
}
// Replace only the top-level layers whose markup changed, keeping the document and pan state.
function patchCanvas(before, after) {
  const old = new Map(before.map((p) => [p.id, p.html])),
    next = new Set(after.map((p) => p.id));
  for (const id of old.keys())
    if (!next.has(id)) {
      shaderScenes.get(id)?.dispose();
      shaderScenes.delete(id);
      topLayer(id)?.remove();
    }
  let anchor = world.firstChild;
  for (const { id, html } of after) {
    let el = topLayer(id);
    const changed = !el || old.get(id) !== html;
    if (changed) {
      const t = canvasDoc.createElement("template");
      t.innerHTML = html;
      const fresh = t.content.firstElementChild;
      shaderScenes.get(id)?.dispose();
      shaderScenes.delete(id);
      if (el) {
        if (anchor === el) anchor = fresh;
        el.replaceWith(fresh);
      }
      el = fresh;
    }
    if (el !== anchor) world.insertBefore(el, anchor);
    if (changed) mountShaders(id, el);
    anchor = el.nextSibling;
  }
  boardLabels();
  transform();
  highlight();
}
const topLayer = (id) =>
  [...world.children].find((el) => el.dataset.node === id) || null;
function mountShaders(id, el) {
  try {
    shaderScenes.set(id, CartonShaders.mount(el));
  } catch (err) {
    notice(err.message);
  }
}
function boardLabels() {
  world.querySelectorAll("[data-board-label]").forEach((el) => el.remove());
  for (const n of S.nodes.filter((n) => n.board)) {
    const el = canvasDoc.createElement("div");
    el.dataset.boardLabel = n.id;
    el.textContent = el.title =
      n.name + (S.working.includes(n.id) ? " · Editing" : "");
    el.style.left = n.styles.left;
    el.style.top = n.styles.top;
    el.dataset.w = world.querySelector('[data-node="' + n.id + '"]')?.offsetWidth || 0;
    world.append(el);
  }
}
async function act(name, args = {}, editor = false) {
  busy++;
  waiting?.abort();
  try {
    const value = await request(editor ? "/api/editor" : "/api/tool", {
      name,
      args: { fileId: S.fileId, ...args },
    });
    await refresh(true);
    return value;
  } finally {
    busy--;
  }
}
async function appTool(name, args = {}) {
  const val = await request("/api/tool", { name, args });
  await refresh(true);
  return val;
}
// Show a selection at once and confirm it with the server in the background.
// The long poll then brings the new revision, so the state is downloaded once.
let pendingSelections = 0,
  wantedSelection = null;
async function selectNodes(ids) {
  const previous = S.selection;
  wantedSelection = S.selection = ids;
  highlight();
  revealSelection(previous);
  inspector();
  pendingSelections++;
  try {
    await request("/api/editor", {
      name: "select",
      args: { fileId: S.fileId, ids },
    });
  } catch (err) {
    wantedSelection = null;
    await refresh(true);
    throw err;
  } finally {
    if (--pendingSelections === 0) wantedSelection = null;
  }
}
const changeStyle = (styles, ids = S.selection) =>
  act("update_styles", { updates: [{ nodeIds: ids, styles }] });
function modal(title, fields, label, fn) {
  $("#modal-title").textContent = title;
  $("#fields").innerHTML = fields;
  $("#submit").textContent = label;
  $("#dialog-error").textContent = "";
  submitModal = fn;
  if (!$("#dialog").open) $("#dialog").showModal();
  $("#fields input,#fields textarea,#fields select")?.focus();
}
const close = () => $("#dialog").close();
$("#close").onclick = close;
$("#cancel").onclick = close;
$("#form").onsubmit = async (ev) => {
  ev.preventDefault();
  $("#submit").disabled = true;
  try {
    const keep = await submitModal(Object.fromEntries(new FormData(ev.target)));
    if (keep !== false) close();
  } catch (err) {
    $("#dialog-error").textContent = err.message;
  } finally {
    $("#submit").disabled = false;
  }
};
function newBoard(x, y, w = 720, h = 480) {
  modal(
    "New artboard",
    field(
      "Name",
      "name",
      "Artboard " + (S.nodes.filter((n) => n.board).length + 1),
    ) +
      '<div class="formgrid">' +
      field("Width", "width", w, "number") +
      field("Height", "height", h, "number") +
      "</div>",
    "Create",
    async (a) => {
      if (!(a.width > 0 && a.height > 0))
        throw new Error("Use positive dimensions");
      const n = await act("create_artboard", {
        name: a.name,
        styles: { width: a.width + "px", height: a.height + "px" },
      });
      if (x !== undefined)
        await changeStyle({ left: x + "px", top: y + "px" }, [n.id]);
      await selectNodes([n.id]);
      setTool("select");
      fit();
    },
  );
}
function setTool(t) {
  tool = t;
  gesture = null;
  points = [];
  canvasDoc?.querySelector("#pen-preview")?.remove();
  document
    .querySelectorAll("[data-tool]")
    .forEach((b) => b.classList.toggle("active", b.dataset.tool === t));
  if (canvasDoc)
    canvasDoc.body.style.cursor =
      t === "hand" ? "grab" : t === "select" ? "default" : "crosshair";
}
function transform() {
  if (!world) return;
  world.style.transform =
    "translate(" + pan.x + "px," + pan.y + "px) scale(" + zoom + ")";
  $("#fit").textContent = Math.round(zoom * 100) + "%";
  // Labels keep a constant on-screen size, are cut to their board's width and hide when it is tiny.
  for (const label of world.querySelectorAll("[data-board-label]")) {
    const w = label.dataset.w * zoom;
    label.style.transform = "translateY(-100%) scale(" + 1 / zoom + ")";
    label.style.maxWidth = w + "px";
    label.hidden = w < 40;
  }
}
function fit() {
  const boards = S.nodes.filter((n) => n.parentId === S.rootId);
  if (!boards.length) {
    zoom = 1;
    pan = { x: 40, y: 60 };
    transform();
    return;
  }
  const boxes = boards.map((n) => {
    const el = world?.querySelector('[data-node="' + n.id + '"]');
    return {
      x: parseFloat(n.styles.left) || 0,
      y: parseFloat(n.styles.top) || 0,
      w: el?.offsetWidth || parseFloat(n.styles.width) || 300,
      h: el?.offsetHeight || parseFloat(n.styles.height) || 180,
    };
  });
  const x = Math.min(...boxes.map((b) => b.x)),
    y = Math.min(...boxes.map((b) => b.y)),
    w = Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h = Math.max(...boxes.map((b) => b.y + b.h)) - y;
  const stage = $("#stage");
  zoom = Math.max(
    0.03,
    Math.min(
      1,
      (stage.clientWidth - 80) / Math.max(1, w),
      (stage.clientHeight - 145) / Math.max(1, h),
    ),
  );
  pan = {
    x: (stage.clientWidth - w * zoom) / 2 - x * zoom,
    y: (stage.clientHeight - h * zoom) / 2 - y * zoom - 10,
  };
  transform();
}
function scaleAt(
  mult,
  x = $("#stage").clientWidth / 2,
  y = $("#stage").clientHeight / 2,
) {
  const next = Math.min(8, Math.max(0.03, zoom * mult));
  pan = {
    x: x - ((x - pan.x) * next) / zoom,
    y: y - ((y - pan.y) * next) / zoom,
  };
  zoom = next;
  transform();
}
function highlight() {
  if (!world) return;
  world
    .querySelectorAll("[data-selected]")
    .forEach((n) => n.removeAttribute("data-selected"));
  S.selection.forEach((id) =>
    world
      .querySelector('[data-node="' + id + '"]')
      ?.setAttribute("data-selected", ""),
  );
  world.querySelector("#resize-handle")?.remove();
  const chosen = sel(),
    el = chosen && world.querySelector('[data-node="' + chosen.id + '"]');
  if (el && S.selection.length === 1 && !chosen.locked) {
    const r = el.getBoundingClientRect(),
      handle = canvasDoc.createElement("div");
    handle.id = "resize-handle";
    handle.style.cssText =
      "position:absolute;z-index:2147483647;background:#fbfaf6;border:1.5px solid #8f592c;width:9px;height:9px;cursor:nwse-resize;transform:translate(-50%,-50%);left:" +
      (r.right - pan.x) / zoom +
      "px;top:" +
      (r.bottom - pan.y) / zoom +
      "px";
    world.append(handle);
  }
}
function mountCanvas() {
  for (const scene of shaderScenes.values()) scene.dispose();
  shaderScenes.clear();
  const d = canvasDoc;
  d.documentElement.style.cssText = "overflow:hidden;height:100%";
  d.body.style.cssText += ";height:100%;overflow:hidden;user-select:none";
  world = d.createElement("div");
  world.id = "world";
  world.style.cssText =
    "position:absolute;transform-origin:0 0;width:100%;height:100%";
  while (d.body.firstChild) world.append(d.body.firstChild);
  d.body.append(world);
  const css = d.createElement("style");
  css.textContent =
    "[data-selected]{outline:2px solid #b5743c!important;outline-offset:-1px} [data-board-label]{position:absolute;transform-origin:left bottom;font:12px system-ui;color:#5e594f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-bottom:6px;cursor:pointer}";
  d.head.append(css);
  for (const el of [...world.children])
    if (el.dataset.node) mountShaders(el.dataset.node, el);
  boardLabels();
  transform();
  highlight();
  d.body.style.cursor =
    tool === "hand" ? "grab" : tool === "select" ? "default" : "crosshair";
  d.addEventListener("pointerdown", (ev) => startGesture(ev));
  d.addEventListener("pointermove", moveGesture);
  d.addEventListener("pointerup", (ev) =>
    endGesture(ev).catch((err) => notice(err.message)),
  );
  d.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      if (ev.ctrlKey || ev.metaKey) {
        // A wheel notch (deltaY ~100) zooms one 1.25x step, like the zoom buttons;
        // small pinch deltas stay proportional.
        const px = ev.deltaY * (ev.deltaMode === 1 ? 16 : 1),
          step = Math.min(Math.abs(px) * 0.008, Math.log(1.25));
        scaleAt(Math.exp(-Math.sign(px) * step), ev.clientX, ev.clientY);
      } else {
        pan.x -= ev.deltaX;
        pan.y -= ev.deltaY;
        transform();
      }
      highlight();
    },
    { passive: false },
  );
  d.addEventListener("dblclick", () => {
    if (tool === "pen") finishPen().catch((err) => notice(err.message));
  });
  d.addEventListener("keydown", key);
  d.addEventListener("paste", (ev) =>
    paste(ev).catch((err) => notice(err.message)),
  );
  d.addEventListener("copy", copyLayers);
  d.addEventListener("cut", copyLayers);
}
const pos = (ev) => ({
  x: (ev.clientX - pan.x) / zoom,
  y: (ev.clientY - pan.y) / zoom,
});
function startGesture(ev) {
  if (ev.button !== 0 && ev.button !== 1) return;
  if (editing) {
    // Clicks inside the text being edited place the caret; anywhere else commits it.
    if (ev.target.closest('[data-node="' + editing + '"]')) return;
    canvasDoc.activeElement?.blur();
  }
  ev.preventDefault();
  const p = pos(ev),
    id =
      ev.target.closest("[data-node]")?.dataset.node ||
      ev.target.dataset.boardLabel;
  if (tool === "pen" && ev.detail < 2) {
    points.push(p);
    drawPen();
    return;
  }
  if (tool === "pen") return;
  // Pointer capture sends dblclick to the body and pointer events carry no click
  // count, so a second press on the same layer within 400ms is a double-click.
  const double =
    lastPress?.id === id && ev.timeStamp - lastPress.time < 400;
  lastPress = { id, time: ev.timeStamp };
  if (tool === "select" && double && typeof nodes.get(id)?.text === "string") {
    lastPress = null;
    editInline(nodes.get(id));
    return;
  }
  gesture = {
    ...p,
    cx: ev.clientX,
    cy: ev.clientY,
    id,
    kind: ev.button === 1 ? "hand" : tool,
    startPan: { ...pan },
    shift: ev.shiftKey,
  };
  if (ev.target.id === "resize-handle") {
    gesture.kind = "resize";
    gesture.id = sel().id;
  } else if (gesture.kind === "select" && id && !S.selection.includes(id)) {
    // Select on press, like other design tools, so a press-and-drag moves what is under the pointer.
    gesture.selected = true;
    selectNodes(ev.shiftKey ? [...S.selection, id] : [id]).catch((err) =>
      notice(err.message),
    );
  }
  if (gesture.id) {
    const el = world.querySelector('[data-node="' + gesture.id + '"]'),
      r = el.getBoundingClientRect(),
      n = nodes.get(gesture.id);
    Object.assign(gesture, {
      el,
      w: r.width / zoom,
      h: r.height / zoom,
      left: parseFloat(n.styles.left) || 0,
      top: parseFloat(n.styles.top) || 0,
    });
  }
  canvasDoc.body.setPointerCapture(ev.pointerId);
}
function moveGesture(ev) {
  const g = gesture;
  if (!g) return;
  const dx = ev.clientX - g.cx,
    dy = ev.clientY - g.cy;
  if (g.kind === "hand") {
    pan = { x: g.startPan.x + dx, y: g.startPan.y + dy };
    transform();
    return;
  }
  if (Math.abs(dx) + Math.abs(dy) < 4 && !g.moved) return;
  g.moved = true;
  if (g.kind === "resize") {
    g.el.style.width = Math.max(1, g.w + dx / zoom) + "px";
    g.el.style.height = Math.max(1, g.h + dy / zoom) + "px";
  }
  if (g.kind === "select" && g.el && !nodes.get(g.id).locked) {
    g.el.style.translate = dx / zoom + "px " + dy / zoom + "px";
  }
  if (g.kind === "frame" || g.kind === "board") {
    let box = world.querySelector("#rubber");
    if (!box) {
      box = canvasDoc.createElement("div");
      box.id = "rubber";
      world.append(box);
    }
    box.style.cssText =
      "pointer-events:none;position:absolute;outline:1px solid #8f592c;background:#c2854c24;left:" +
      Math.min(g.x, g.x + dx / zoom) +
      "px;top:" +
      Math.min(g.y, g.y + dy / zoom) +
      "px;width:" +
      Math.abs(dx / zoom) +
      "px;height:" +
      Math.abs(dy / zoom) +
      "px";
  }
}
async function endGesture(ev) {
  const g = gesture;
  gesture = null;
  if (!g) return;
  world.querySelector("#rubber")?.remove();
  const p = pos(ev),
    dx = Math.round(p.x - g.x),
    dy = Math.round(p.y - g.y);
  if (g.kind === "hand") return;
  if (g.kind === "resize")
    return changeStyle(
      {
        width: Math.max(1, Math.round(g.w + dx)),
        height: Math.max(1, Math.round(g.h + dy)),
      },
      [g.id],
    );
  if (g.kind === "select") {
    if (g.id && g.moved && !nodes.get(g.id).locked) {
      const n = nodes.get(g.id);
      // Keep the element where it was dropped until the saved markup replaces it.
      const drop = () => (g.el.style.translate = "");
      return changeStyle(
        {
          position:
            n.board || n.styles.position === "absolute"
              ? "absolute"
              : "relative",
          left: g.left + dx,
          top: g.top + dy,
        },
        [g.id],
      ).finally(drop);
    }
    if (g.selected) return;
    const next = g.id
      ? g.shift
        ? [...new Set([...S.selection, g.id])]
        : [g.id]
      : [];
    if (String(next) !== String(S.selection)) return selectNodes(next);
    return;
  }
  const x = Math.round(Math.min(g.x, p.x)),
    y = Math.round(Math.min(g.y, p.y));
  if (g.kind === "board")
    return newBoard(x, y, Math.abs(dx) || 720, Math.abs(dy) || 480);
  const target = parentAt(g.id),
    origin = originOf(target);
  const css =
    "position:absolute;left:" +
    (x - origin.x) +
    "px;top:" +
    (y - origin.y) +
    "px;";
  if (g.kind === "text") {
    modal("Insert text", area("Text", "text", "Text"), "Insert", (a) =>
      insert(
        '<span style="' + css + 'font-size:24px">' + e(a.text) + "</span>",
        target,
      ),
    );
    return;
  }
  if (g.kind === "frame")
    await insert(
      '<div layer-name="Rectangle" style="' +
        css +
        "width:" +
        (Math.abs(dx) || 120) +
        "px;height:" +
        (Math.abs(dy) || 80) +
        'px;background:#c2854c"></div>',
      target,
    );
}
function parentAt(id) {
  let n = nodes.get(id);
  while (n && !(n.board || (n.tag === "div" && n.text === null)))
    n = nodes.get(n.parentId);
  return n?.id || S.rootId;
}
function originOf(id) {
  const el = world.querySelector('[data-node="' + id + '"]');
  if (!el) return { x: 0, y: 0 };
  const r = el.getBoundingClientRect();
  return { x: (r.left - pan.x) / zoom, y: (r.top - pan.y) / zoom };
}
async function insert(markup, target = parentAt(sel()?.id)) {
  const r = await act("write_html", {
    html: markup,
    targetNodeId: target,
    mode: "insert-children",
  });
  await selectNodes([r.rootIds?.[0] ?? r.createdNodes[0].id]);
  setTool("select");
}
function drawPen() {
  let el = world.querySelector("#pen-preview");
  if (!el) {
    el = canvasDoc.createElementNS("http://www.w3.org/2000/svg", "svg");
    el.id = "pen-preview";
    el.style.cssText =
      "position:absolute;inset:0;overflow:visible;pointer-events:none";
    world.append(el);
  }
  el.innerHTML =
    '<polyline fill="none" stroke="#8f592c" stroke-width="2" points="' +
    points.map((p) => p.x + "," + p.y).join(" ") +
    '"/>';
}
async function finishPen() {
  if (points.length < 2) return;
  const x = Math.min(...points.map((p) => p.x)),
    y = Math.min(...points.map((p) => p.y)),
    w = Math.max(1, ...points.map((p) => p.x - x)),
    h = Math.max(1, ...points.map((p) => p.y - y));
  const path = points
    .map((p, i) => (i ? "L" : "M") + (p.x - x) + " " + (p.y - y))
    .join(" ");
  setTool("select");
  await insert(
    '<svg layer-name="Path" viewBox="-1 -1 ' +
      (w + 2) +
      " " +
      (h + 2) +
      '" style="position:absolute;left:' +
      x +
      "px;top:" +
      y +
      "px;width:" +
      (w + 2) +
      "px;height:" +
      (h + 2) +
      'px"><path d="' +
      path +
      '" fill="none" stroke="#0b0b0b" stroke-width="2"/></svg>',
    S.rootId,
  );
}
// Edit a text layer in place: Enter or clicking away saves, Shift+Enter adds a line, Escape cancels.
function editInline(n) {
  const el = world?.querySelector('[data-node="' + n.id + '"]');
  if (!el || n.locked) return editText(n);
  const before = el.textContent;
  editing = n.id;
  el.contentEditable = "true";
  el.style.userSelect = "text";
  el.style.cursor = "text";
  el.focus();
  canvasDoc.getSelection().selectAllChildren(el);
  const finish = (save) => {
    el.removeEventListener("blur", onBlur);
    el.removeEventListener("keydown", onKey);
    el.removeAttribute("contenteditable");
    el.style.userSelect = el.style.cursor = "";
    editing = null;
    const text = el.innerText;
    if (!save || text === before) {
      el.textContent = before;
      return;
    }
    act("set_text_content", {
      updates: [{ nodeId: n.id, html: e(text) }],
    }).catch((err) => {
      el.textContent = before;
      notice(err.message);
    });
  };
  const onBlur = () => finish(true);
  const onKey = (ev) => {
    if (ev.key === "Escape" || (ev.key === "Enter" && !ev.shiftKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === "Escape") finish(false);
      el.blur();
    }
  };
  el.addEventListener("blur", onBlur);
  el.addEventListener("keydown", onKey);
}
function editText(n) {
  modal("Edit text", area("Text", "text", n.text), "Save", (a) =>
    act("set_text_content", { updates: [{ nodeId: n.id, html: e(a.text) }] }),
  );
}

const choice = (name, text) =>
  '<button data-cmd="' + name + '">' + text + "</button>";
function inspector() {
  document
    .querySelectorAll("[data-tab]")
    .forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  const n = sel();
  let body = "";
  if (tab === "Theme") {
    body =
      '<section><div class="row"><h3>Design tokens</h3>' +
      choice("token", "+ Add") +
      "</div>" +
      S.tokens
        .map(
          (t) =>
            '<button class="token-row" data-token="' +
            e(t.name) +
            '">' +
            (t.type === "color"
              ? '<span class="swatch" style="background-color:' +
                e(t.value) +
                '"></span>'
              : "") +
            e(t.name) +
            "<small>" +
            e(t.value) +
            "</small></button>",
        )
        .join("") +
      (!S.tokens.length
        ? '<p class="hint">Define a reusable color, size, or type style.</p>'
        : "") +
      "</section>";
  } else if (tab === "Comments") {
    body =
      '<section><div class="row"><h3>Page comments</h3>' +
      (n ? choice("comment", "+ Add") : "") +
      "</div>" +
      S.threads
        .filter((t) => t.pageId === S.pageId)
        .map(
          (t) =>
            '<div class="comment"><strong>' +
            e(nodes.get(t.nodeId)?.name) +
            "</strong><small>" +
            e(t.status) +
            "</small>" +
            t.messages.map((m) => "<p>" + e(m.text) + "</p>").join("") +
            '<button data-reply="' +
            t.id +
            '">Reply</button><button data-status="' +
            t.id +
            '">' +
            (t.status === "open" ? "Resolve" : "Reopen") +
            "</button></div>",
        )
        .join("") +
      (!S.threads.some((t) => t.pageId === S.pageId)
        ? '<p class="hint">Select a layer to leave a comment.</p>'
        : "") +
      "</section>";
  } else if (!n) {
    body =
      "<section><h3>Canvas</h3><p>" +
      e(S.pages.find((p) => p.id === S.pageId)?.name) +
      '</p><p class="hint">' +
      S.nodes.filter((n) => n.board).length +
      ' artboards</p><div class="buttons">' +
      choice("newboard", "New artboard") +
      choice("paste", "Insert HTML") +
      choice("pagesettings", "Page settings") +
      "</div></section>";
  } else {
    const prop = (label, k) =>
      '<label class="field">' +
      label +
      '<input data-prop="' +
      k +
      '" value="' +
      e(n.styles[k] || "") +
      '"></label>';
    body =
      '<section><div class="row"><h3>' +
      e(
        n.board
          ? "Artboard"
          : n.tag === "svg"
            ? "Vector"
            : n.text
              ? "Text"
              : "Layer",
      ) +
      "</h3><small>" +
      S.selection.length +
      " selected</small></div>" +
      field("Layer name", "layername", n.name) +
      '</section><section><h3>Layout</h3><div class="formgrid">' +
      prop("X", "left") +
      prop("Y", "top") +
      prop("Width", "width") +
      prop("Height", "height") +
      prop("Gap", "gap") +
      prop("Padding", "padding") +
      '</div><div class="buttons">' +
      choice("row", "Row") +
      choice("column", "Column") +
      "</div></section><section><h3>Appearance</h3>" +
      prop("Fill", "background") +
      (["div", "section"].includes(n.tag)
        ? selectField(
            "Shader",
            "effect",
            ["none", "mesh", "waves", "neuro"],
            n.shader || "none",
          )
        : "") +
      (n.shader
        ? prop("Color A", "--carton-color-a") +
          prop("Color B", "--carton-color-b") +
          prop("Color C", "--carton-color-c") +
          prop("Speed", "--carton-speed")
        : "") +
      '<div class="formgrid">' +
      prop("Radius", "border-radius") +
      prop("Opacity", "opacity") +
      "</div>" +
      prop("Text color", "color") +
      prop("Font family", "font-family") +
      prop("Font size", "font-size") +
      '<div class="buttons">' +
      (n.text !== null ? choice("text", "Edit text") : "") +
      choice("css", "Edit CSS") +
      ([
        "svg",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "g",
      ].includes(n.tag)
        ? choice("vector", "Vector attributes")
        : "") +
      '</div></section><section><div class="buttons">' +
      choice("lock", n.locked ? "Unlock" : "Lock") +
      choice("visible", n.styles.visibility === "hidden" ? "Show" : "Hide") +
      choice("forward", "Bring forward") +
      choice("back", "Send backward") +
      choice("duplicate", "Duplicate") +
      choice("jsx", "View JSX") +
      choice("paste", "Insert HTML") +
      choice("delete", "Delete") +
      "</div></section>";
  }
  $("#inspector").dataset.selection = n?.id || "";
  $("#inspector").innerHTML = body;
}
function tokens(name) {
  const old = S.tokens.find((t) => t.name === name);
  modal(
    old ? "Edit token" : "Create token",
    field("CSS variable", "name", old?.name || "--color-primary") +
      (old
        ? ""
        : selectField("Type", "type", [
            "color",
            "spacing",
            "radius",
            "fontFamily",
            "fontSize",
            "fontWeight",
            "lineHeight",
            "letterSpacing",
            "opacity",
            "breakpoint",
            "container",
          ])) +
      field("Value", "value", old?.value || "#c2854c") +
      (old
        ? '<label><input type="checkbox" name="remove"> Delete token</label>'
        : ""),
    "Save",
    (a) =>
      old
        ? act("set_tokens", {
            tokens: [
              {
                name: old.name,
                newName: a.name,
                value: a.value,
                delete: !!a.remove,
              },
            ],
          }).then(checkToken)
        : act("create_tokens", { tokens: [a] }).then(checkToken),
  );
}
function checkToken(r) {
  if (r.tokens[0].result === "error") throw new Error(r.tokens[0].message);
}
function addComment(threadId) {
  modal(
    threadId ? "Reply" : "Add comment",
    area("Message", "text"),
    "Post",
    (a) => act("comment", { ...a, threadId, nodeId: sel()?.id }, true),
  );
}
function insertDialog() {
  modal(
    "Insert HTML",
    area(
      "HTML",
      "html",
      '<div layer-name="Container" style="display:flex; padding:16px">Hello</div>',
    ),
    "Insert",
    (a) => insert(a.html),
  );
}
async function command(cmd) {
  const n = sel();
  if (cmd === "newboard") return newBoard();
  if (cmd === "comment") return addComment();
  if (cmd === "token") return tokens();
  if (cmd === "paste") return insertDialog();
  if (cmd === "pagesettings") return pageSettings(S.pageId);
  if (cmd === "undo" || cmd === "redo") return act(cmd, {}, true);
  if (!n) return;
  if (cmd === "lock")
    return act("lock", { nodeId: n.id, locked: !n.locked }, true);
  if (cmd === "visible")
    return changeStyle({
      visibility: n.styles.visibility === "hidden" ? "" : "hidden",
    });
  if (cmd === "forward" || cmd === "back") {
    const siblings = nodes.get(n.parentId).children,
      other = siblings[siblings.indexOf(n.id) + (cmd === "forward" ? 1 : -1)];
    if (other)
      return act("move_nodes", {
        moves: [
          { nodeId: n.id, [cmd === "forward" ? "after" : "before"]: other },
        ],
      });
    return;
  }
  if (cmd === "text") return editText(n);
  if (cmd === "row" || cmd === "column")
    return changeStyle({ display: "flex", flexDirection: cmd });
  if (cmd === "duplicate") {
    const r = await act("duplicate_nodes", {
      nodes: S.selection.map((id) => ({ id })),
    });
    return selectNodes(r.duplicatedNodes.map((r) => r.newId));
  }
  if (cmd === "delete") return act("delete_nodes", { nodeIds: S.selection });
  if (cmd === "vector")
    return modal(
      "Vector attributes",
      area(
        "SVG attributes",
        "attrs",
        JSON.stringify(
          Object.fromEntries(
            Object.entries(n.attrs).filter(([k]) =>
              "d x y width height rx ry cx cy r x1 y1 x2 y2 points fill stroke stroke-width transform viewBox"
                .split(" ")
                .includes(k),
            ),
          ),
          null,
          2,
        ),
      ),
      "Save",
      (a) => act("vector", { nodeId: n.id, attrs: JSON.parse(a.attrs) }, true),
    );
  if (cmd === "css")
    return modal(
      "Edit CSS",
      area("Properties as JSON", "css", JSON.stringify(n.styles, null, 2)),
      "Save",
      (a) => {
        const fresh = JSON.parse(a.css);
        return changeStyle({
          ...Object.fromEntries(Object.keys(n.styles).map((k) => [k, ""])),
          ...fresh,
        });
      },
    );
  if (cmd === "jsx") {
    const str = await act("get_jsx", { nodeId: n.id, includeNodeIds: false });
    modal("React JSX", area("Source", "jsx", str), "Copy", async () => {
      await navigator.clipboard.writeText(str);
      notice("Copied JSX");
    });
  }
}
function workspace(includeArchived = false) {
  const folders = S.resources.filter((r) => r.type === "folder" && !r.archived);
  const folderSelect = (name, selected) =>
    '<label class="field">Folder<select name="' +
    name +
    '"><option value="">Workspace</option>' +
    folders
      .map(
        (r) =>
          '<option value="' +
          r.id +
          '" ' +
          (r.id === selected ? "selected" : "") +
          ">" +
          e(r.name) +
          "</option>",
      )
      .join("") +
    "</select></label>";
  const rows = S.resources
    .filter((r) => includeArchived === !!r.archived)
    .map(
      (r) =>
        '<div class="row"><button type="button" class="file-row" data-resource="' +
        r.id +
        '">' +
        (r.type === "folder" ? "▸" : "▤") +
        " " +
        e(r.name) +
        (r.id === S.fileId ? " ✓" : "") +
        '</button><button type="button" data-manage="' +
        r.id +
        '" aria-label="Manage ' +
        e(r.name) +
        '">⋯</button></div>',
    )
    .join("");
  modal(
    "Workspace",
    rows +
      '<button type="button" id="archiveview" data-show-archived="' +
      !includeArchived +
      '">' +
      (includeArchived ? "Show current files" : "Show archive") +
      "</button><hr>" +
      selectField("Create", "kind", ["File", "Folder"]) +
      field("Name", "name", "Untitled") +
      folderSelect("parentId"),
    "Create",
    async (a) => {
      const { name, parentId } = a,
        r = await appTool(a.kind === "File" ? "create_file" : "create_folder", {
          name,
          ...(parentId ? { parentId } : {}),
        });
      if (r.fileId) await act("navigate", { fileId: r.fileId }, true);
      else {
        workspace();
        return false;
      }
    },
  );
}
function manageResource(r) {
  if (r.archived)
    return modal(
      "Restore " + r.name,
      '<p class="hint">Restore this ' + r.type + " to the workspace.</p>",
      "Restore",
      async () => {
        await appTool("unarchive_resources", { resourceIds: [r.id] });
        workspace();
        return false;
      },
    );
  const folders = S.resources.filter(
    (x) => x.type === "folder" && !x.archived && x.id !== r.id,
  );
  modal(
    "Manage " + r.type,
    field("Name", "name", r.name) +
      '<label class="field">Move to folder<select name="parentId"><option value="">Keep current location</option>' +
      folders
        .map((x) => '<option value="' + x.id + '">' + e(x.name) + "</option>")
        .join("") +
      '</select></label><button type="button" data-archive="' +
      r.id +
      '">Archive ' +
      r.type +
      "</button>",
    "Save",
    async (a) => {
      if (a.parentId)
        await appTool("move_resources", {
          resourceIds: [r.id],
          parentId: a.parentId,
        });
      if (a.name !== r.name)
        await appTool("rename_resource", { resourceId: r.id, name: a.name });
      workspace();
      return false;
    },
  );
}
function pageSettings(id) {
  const p = S.pages.find((p) => p.id === id);
  modal(
    "Page settings",
    field("Name", "name", p.name) +
      field("Position", "position", S.pages.indexOf(p) + 1, "number"),
    "Save",
    async (a) => {
      const order = S.pages.map((p) => p.id).filter((x) => x !== id);
      order.splice(Math.max(0, Number(a.position) - 1), 0, id);
      await act("arrange_pages", { order });
      await act("update_pages", { updates: [{ pageId: id, name: a.name }] });
    },
  );
}
function exportDialog() {
  const ids = S.selection.length
    ? S.selection
    : S.nodes.filter((n) => n.board).map((n) => n.id);
  if (!ids.length)
    return notice("Create an artboard or select a layer to export.");
  modal(
    "Export " + (ids.length === 1 ? "layer" : ids.length + " layers"),
    selectField("Format", "format", [
      "png",
      "jpg",
      "webp",
      "avif",
      "svg",
      "pdf",
      "webm",
      "mp4",
    ]) +
      field("Scale", "scale", "1x") +
      field("Video duration (seconds)", "duration", "3", "number"),
    "Export",
    async (a) => {
      const settings = {
        format: a.format,
        scale: a.scale,
        ...(["webm", "mp4"].includes(a.format)
          ? { durationSeconds: Number(a.duration) }
          : {}),
      };
      const r = await act("export", {
        nodes: Object.fromEntries(ids.map((id) => [id, [settings]])),
      });
      for (const id of ids)
        await act(
          "export-setting",
          { nodeId: id, format: a.format, scale: a.scale },
          true,
        );
      modal(
        "Exported files",
        area(
          "Saved on this computer",
          "paths",
          r.exports.map((v) => v.filePath).join("\n"),
        ),
        "Done",
        () => {},
      );
      return false;
    },
  );
}
// The left panel's width: drag or arrow keys on its edge, double-click resets. Kept per viewer.
const LEFT = { min: 180, max: 520, step: 16, key: "carton-left-width" };
function setLeftWidth(px, keep = true) {
  const handle = $("#left-resize");
  if (px == null) {
    $("main").style.removeProperty("--left");
    handle.setAttribute("aria-valuenow", Math.round($(".left").offsetWidth));
  } else {
    px = Math.round(Math.min(LEFT.max, innerWidth / 2, Math.max(LEFT.min, px)));
    $("main").style.setProperty("--left", px + "px");
    handle.setAttribute("aria-valuenow", px);
  }
  if (!keep) return;
  try {
    if (px == null) localStorage.removeItem(LEFT.key);
    else localStorage.setItem(LEFT.key, px);
  } catch {}
}
{
  const handle = $("#left-resize");
  handle.setAttribute("aria-valuemin", LEFT.min);
  handle.setAttribute("aria-valuemax", LEFT.max);
  let saved = null;
  try {
    saved = localStorage.getItem(LEFT.key);
  } catch {}
  setLeftWidth(saved ? Number(saved) : null, false);
  handle.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    handle.setPointerCapture(ev.pointerId);
    document.body.classList.add("resizing");
    const start = ev.clientX,
      from = $(".left").offsetWidth,
      move = (e) => setLeftWidth(from + e.clientX - start, false),
      up = (e) => {
        handle.removeEventListener("pointermove", move);
        document.body.classList.remove("resizing");
        setLeftWidth(from + e.clientX - start);
      };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
  });
  handle.addEventListener("dblclick", () => setLeftWidth(null));
  handle.addEventListener("keydown", (ev) => {
    const w = $(".left").offsetWidth,
      next = {
        ArrowLeft: w - LEFT.step,
        ArrowRight: w + LEFT.step,
        Home: LEFT.min,
        End: LEFT.max,
      }[ev.key];
    if (next === undefined) return;
    ev.preventDefault();
    setLeftWidth(next);
  });
}
// Narrow windows show the side panels as overlays; one at a time, Escape closes it.
function drawer(side, open) {
  for (const s of ["left", "right"]) {
    const on = s === side && open;
    document.body.classList.toggle(s + "-open", on);
    $("#toggle-" + s).setAttribute("aria-expanded", on);
  }
  const el = $("#" + side + "-panel");
  if (open)
    ["[aria-current]", ".active", "button"]
      .map((q) => el.querySelector(q))
      .find(Boolean)
      ?.focus();
}
function key(ev) {
  const panel = ["left", "right"].find((s) =>
    document.body.classList.contains(s + "-open"),
  );
  if (
    ev.key === "Escape" &&
    panel &&
    !$("#dialog").open &&
    getComputedStyle($("#toggle-" + panel)).display !== "none"
  ) {
    drawer(panel, false);
    $("#toggle-" + panel).focus();
    return;
  }
  if (ev.key === "Escape") {
    setTool("select");
    return;
  }
  if (
    $("#dialog").open ||
    ev.target.closest?.("input,textarea,select,[contenteditable=true]")
  )
    return;
  const k = ev.key.toLowerCase();
  if ((ev.ctrlKey || ev.metaKey) && (k === "z" || k === "y")) {
    ev.preventDefault();
    command(ev.shiftKey || k === "y" ? "redo" : "undo").catch((err) =>
      notice(err.message),
    );
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "d") {
    ev.preventDefault();
    command("duplicate").catch((err) => notice(err.message));
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === "Delete" || ev.key === "Backspace") {
    ev.preventDefault();
    command("delete").catch((err) => notice(err.message));
    return;
  }
  if (ev.key === "Enter" && tool === "pen") {
    finishPen().catch((err) => notice(err.message));
    return;
  }
  if (
    ev.key === "Enter" &&
    tool === "select" &&
    S.selection.length === 1 &&
    typeof sel()?.text === "string" &&
    !ev.target.closest?.("button,a,[tabindex]")
  ) {
    ev.preventDefault();
    editInline(sel());
    return;
  }
  const t = {
    v: "select",
    h: "hand",
    a: "board",
    r: "frame",
    t: "text",
    p: "pen",
  }[ev.key.toLowerCase()];
  if (t) setTool(t);
  if (ev.key === "1") fit();
}
function copyLayers(ev) {
  if (
    !S?.selection.length ||
    ev.target.closest?.("input,textarea") ||
    $("#dialog").open
  )
    return;
  const doc = new DOMParser().parseFromString(S.canvas, "text/html");
  const chosen = new Set(S.selection),
    markup = [];
  for (const id of chosen) {
    const orig = doc.querySelector('[data-node="' + id + '"]');
    if (!orig) continue;
    let p = nodes.get(id);
    while (p?.parentId && !chosen.has(p.parentId)) p = nodes.get(p.parentId);
    if (p?.parentId) continue;
    const clone = orig.cloneNode(true);
    for (const el of [clone, ...clone.querySelectorAll("[data-node]")]) {
      const n = nodes.get(el.dataset.node);
      if (n) el.setAttribute("layer-name", n.name);
      el.removeAttribute("data-node");
    }
    // Stored images travel as references, so pasting back into Carton stays small.
    markup.push(clone.outerHTML.replace(/\/asset\/([a-f0-9]{64})/g, "carton-asset:$1"));
  }
  ev.preventDefault();
  ev.clipboardData.setData("text/html", markup.join(""));
  ev.clipboardData.setData("text/plain", markup.join("\n"));
  if (ev.type === "cut") command("delete").catch((err) => notice(err.message));
}
async function paste(ev) {
  if (ev.target.closest?.("input,textarea") || $("#dialog").open) return;
  const file = Array.from(ev.clipboardData.files)[0];
  if (file) {
    ev.preventDefault();
    return importFile(file);
  }
  const rich = ev.clipboardData.getData("text/html"),
    plain = ev.clipboardData.getData("text/plain");
  if (!rich && !plain) return;
  ev.preventDefault();
  await insert(
    rich ||
      (plain.trim().startsWith("<") ? plain : "<span>" + e(plain) + "</span>"),
  );
}
function importUrlDialog() {
  const { fileId, pageId } = S;
  modal(
    "Import from URL",
    '<label class="field">Page URL<input name="url" type="url" placeholder="http://localhost:3000" required></label>' +
      field(
        "Viewport sizes (width × height, comma-separated)",
        "sizes",
        "1440×900",
      ) +
      field("Capture element (optional CSS selector)", "selector") +
      field("Wait for element (optional CSS selector)", "readySelector"),
    "Import",
    async (a) => {
      const viewports = a.sizes.split(",").map((size) => {
        const match = size.trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i);
        if (!match)
          throw new Error("Enter viewport sizes like 1440×900, 390×844");
        return { width: Number(match[1]), height: Number(match[2]) };
      });
      const dialog = $("#dialog");
      const keepOpen = (ev) => ev.preventDefault();
      dialog.addEventListener("cancel", keepOpen);
      $("#cancel").disabled = $("#close").disabled = true;
      $("#submit").textContent = "Importing…";
      try {
        const { boards } = await act("import_url", {
          fileId,
          pageId,
          url: a.url.trim(),
          selector: a.selector.trim(),
          readySelector: a.readySelector.trim(),
          viewports,
        });
        setTool("select");
        fit();
        modal(
          "Imported artboards",
          boards
            .map(
              (b) =>
                "<section><h3>" +
                e(b.name) +
                "</h3><p>" +
                e(b.difference) +
                "% visual difference in the capture comparison.</p>" +
                (b.warnings.length
                  ? "<ul>" +
                    b.warnings.map((w) => "<li>" + e(w) + "</li>").join("") +
                    "</ul>"
                  : "") +
                "</section>",
            )
            .join(""),
          "Done",
          () => {},
        );
        return false;
      } finally {
        dialog.removeEventListener("cancel", keepOpen);
        $("#cancel").disabled = $("#close").disabled = false;
        if ($("#submit").textContent === "Importing…")
          $("#submit").textContent = "Import";
      }
    },
  );
}
async function importFile(file) {
  if (file.type === "text/html" || file.name.endsWith(".svg"))
    return insert(await file.text());
  if (!file.type.startsWith("image/"))
    throw new Error("Choose an image, SVG or HTML file");
  const data = await new Promise((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = bad;
    r.readAsDataURL(file);
  });
  await insert(
    '<img layer-name="' +
      e(file.name) +
      '" alt="' +
      e(file.name) +
      '" src="' +
      data +
      '" style="max-width:100%">',
  );
}
document.addEventListener("click", async (ev) => {
  try {
    const b = ev.target.closest("button");
    if (!b) return;
    if (b.dataset.tool) return setTool(b.dataset.tool);
    if (b.dataset.tab) {
      tab = b.dataset.tab;
      inspector();
      return;
    }
    if (b.dataset.page)
      return await act("navigate", { pageId: b.dataset.page }, true);
    if (b.dataset.token) return tokens(b.dataset.token);
    if (b.dataset.reply) return addComment(b.dataset.reply);
    if (b.dataset.status) {
      const t = S.threads.find((t) => t.id === b.dataset.status);
      return await act("set_comment_thread_status", {
        commentThreadId: t.id,
        status: t.status === "open" ? "resolved" : "open",
      });
    }
    if (b.dataset.cmd || b.dataset.action)
      return await command(b.dataset.cmd || b.dataset.action);
    if (b.dataset.manage)
      return manageResource(S.resources.find((r) => r.id === b.dataset.manage));
    if (b.dataset.archive) {
      await appTool("archive_resources", { resourceIds: [b.dataset.archive] });
      return workspace();
    }
    if (b.id === "archiveview")
      return workspace(b.dataset.showArchived === "true");
    if (b.dataset.resource) {
      const r = S.resources.find((r) => r.id === b.dataset.resource);
      if (r.archived) return manageResource(r);
      if (r.type === "file") {
        await act("navigate", { fileId: r.id }, true);
        close();
      } else $("#fields select[name=parentId]").value = r.id;
      return;
    }
    switch (b.id) {
      case "toggle-left":
      case "toggle-right":
        return drawer(b.id.slice(7), !document.body.classList.contains(b.id.slice(7) + "-open"));
      case "files":
        return workspace();
      case "startboard":
      case "newboard":
        return newBoard();
      case "newpage":
        return modal(
          "New page",
          field(
            "Name",
            "name",
            "Page " + (S.pages.filter((p) => p.type === "page").length + 1),
          ),
          "Create",
          async (a) => {
            const p = await act("create_page", a);
            await act("navigate", { pageId: p.pageId }, true);
          },
        );
      case "fit":
        return fit();
      case "plus":
        return scaleAt(1.25);
      case "minus":
        return scaleAt(0.8);
      case "export":
        return exportDialog();
      case "connect":
        return modal(
          "Connect MCP",
          area(
            "Stdio configuration",
            "config",
            JSON.stringify(
              {
                mcpServers: {
                  carton: { command: S.cliPath || "carton", args: ["mcp"] },
                },
              },
              null,
              2,
            ),
          ),
          "Copy",
          async (a) => {
            await navigator.clipboard.writeText(a.config);
            notice("Copied configuration");
          },
        );
      case "import-url":
        return importUrlDialog();
      case "import":
        return $("#asset").click();
    }
  } catch (err) {
    notice(err.message);
  }
});
$("#inspector").addEventListener("change", async (ev) => {
  try {
    const el = ev.target;
    if (el.dataset.prop) {
      let v = el.value;
      if (
        /^(left|top|width|height|gap|padding|font-size|border-radius)$/.test(
          el.dataset.prop,
        ) &&
        /^-?\d+(\.\d+)?$/.test(v)
      )
        v += "px";
      await changeStyle({ [el.dataset.prop]: v });
    } else if (el.name === "effect")
      await act("shader", { nodeId: sel().id, effect: el.value }, true);
    else if (el.name === "layername")
      await act("rename_nodes", {
        updates: [{ nodeId: sel().id, name: el.value }],
      });
  } catch (err) {
    notice(err.message);
  }
});
$("#layers").addEventListener("dragstart", (ev) => {
  const id = ev.target.closest("[data-layer]")?.dataset.layer;
  if (id) ev.dataTransfer.setData("text/carton-layer", id);
});
$("#layers").addEventListener("dragover", (ev) => ev.preventDefault());
$("#layers").addEventListener("drop", (ev) => {
  ev.preventDefault();
  const id = ev.dataTransfer.getData("text/carton-layer"),
    target = ev.target.closest("[data-layer]")?.dataset.layer;
  if (id && target && id !== target)
    act("move_nodes", {
      moves: [
        ev.shiftKey
          ? { nodeId: id, parentId: target }
          : { nodeId: id, before: target },
      ],
    }).catch((err) => notice(err.message));
});
$("#asset").onchange = async (ev) => {
  try {
    if (ev.target.files[0]) await importFile(ev.target.files[0]);
  } catch (err) {
    notice(err.message);
  }
  ev.target.value = "";
};
$("#pages").addEventListener("dblclick", (ev) => {
  const id = ev.target.closest("[data-page]")?.dataset.page;
  if (id) pageSettings(id);
});
$("#pages").addEventListener("keydown", (ev) => {
  const id = ev.target.closest("[data-page]")?.dataset.page;
  if (id && ev.key === "F2") {
    ev.preventDefault();
    pageSettings(id);
  }
});
$("#layers").addEventListener("click", (ev) => {
  const row = ev.target.closest("[data-layer]");
  if (!row) return;
  const id = row.dataset.layer;
  if (ev.target.closest(".twisty") && row.hasAttribute("aria-expanded"))
    return toggleLayer(id);
  layerFocus = id;
  selectNodes(
    ev.shiftKey ? [...new Set([...S.selection, id])] : [id],
  ).catch((err) => notice(err.message));
});
// APG tree keys: arrows move and expand, Enter or Space selects, Shift adds to the selection.
$("#layers").addEventListener("keydown", (ev) => {
  const row = ev.target.closest("[data-layer]");
  if (!row || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const rows = [...$("#layers").querySelectorAll("[data-layer]")],
    i = rows.indexOf(row),
    id = row.dataset.layer,
    open = row.getAttribute("aria-expanded");
  let next;
  switch (ev.key) {
    case "ArrowDown":
      next = rows[i + 1];
      break;
    case "ArrowUp":
      next = rows[i - 1];
      break;
    case "Home":
      next = rows[0];
      break;
    case "End":
      next = rows.at(-1);
      break;
    case "ArrowRight":
      if (open === "false") toggleLayer(id, true);
      else if (open === "true") next = rows[i + 1];
      break;
    case "ArrowLeft":
      if (open === "true") toggleLayer(id, false);
      else
        next = rows.find((r) => r.dataset.layer === nodes.get(id)?.parentId);
      break;
    case "Enter":
    case " ":
      selectNodes(
        ev.shiftKey ? [...new Set([...S.selection, id])] : [id],
      ).catch((err) => notice(err.message));
      break;
    default:
      return;
  }
  ev.preventDefault();
  ev.stopPropagation();
  if (next) {
    row.tabIndex = -1;
    next.tabIndex = 0;
    layerFocus = next.dataset.layer;
    next.focus();
  }
});
document.addEventListener("copy", copyLayers);
document.addEventListener("cut", copyLayers);
document.addEventListener("keydown", key);
document.addEventListener("paste", (ev) =>
  paste(ev).catch((err) => notice(err.message)),
);
await refresh(true).catch((err) => notice(err.message));
// Long poll: the server answers as soon as the workspace revision changes.
async function poll() {
  let delay = 0;
  try {
    if (busy || gesture || editing) delay = 100;
    else await refresh(false, true);
  } catch (err) {
    if (err.name !== "AbortError") {
      notice(err.message);
      delay = 1000;
    }
  } finally {
    setTimeout(poll, delay);
  }
}
poll();
