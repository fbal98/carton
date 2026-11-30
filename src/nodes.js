import { createHash } from "node:crypto";
import { getPage, px } from "./resources.js";
import {
  ensure,
  indexFile,
  node,
  component,
  walk,
  cloneTree,
  styleMap,
  importHTML,
  canContain,
  textOf,
  jsx,
  glob,
  camel,
} from "./document.js";

export const vectorAttributes =
  "d x y width height rx ry cx cy r x1 y1 x2 y2 points fill stroke stroke-width transform viewBox".split(" ");
const vectorTags = new Set("svg g path rect circle ellipse line polyline polygon".split(" "));
const children = (n) => n.children.filter((c) => typeof c !== "string");
// write_html lists every created layer only for small batches; agents read larger ones with
// get_tree_summary or pass verbose.
const COMPACT_LIMIT = 24;
// The content a sync wrote, ignoring the board's position, name and lock, so a later sync can
// tell whether someone edited the board on the canvas since.
export function contentHash(b) {
  const norm = (n, top) =>
    typeof n === "string"
      ? n
      : [
          n.tag,
          top ? "" : n.name,
          top
            ? Object.fromEntries(Object.entries(n.styles).filter(([k]) => !["left", "top", "position"].includes(k)))
            : n.styles,
          n.attrs,
          n.children.map((c) => norm(c, false)),
        ];
  return createHash("sha256").update(JSON.stringify(norm(b, true))).digest("hex");
}
// Key every layer by its chain of layer names, numbering repeated names among siblings.
function layerPaths(roots) {
  const map = new Map();
  const visit = (list, prefix) => {
    const counts = new Map();
    for (const n of list) {
      if (typeof n === "string") continue;
      const k = (counts.get(n.name) ?? -1) + 1;
      counts.set(n.name, k);
      const key = prefix + "/" + n.name + "#" + k;
      map.set(key, n);
      visit(n.children, key);
    }
  };
  visit(roots, "");
  return map;
}
const boardFrame = {
  display: "flex",
  "flex-direction": "column",
  background: "#ffffff",
  overflow: "hidden",
};
export function nodeTools(f, session) {
  let index = indexFile(f);
  const find = (id) => ensure(index.get(id), "Node not found: " + id);
  const refresh = () => {
    index = indexFile(f);
  };
  function board(id) {
    let item = find(id);
    while (item.parent && !item.n.board) item = find(item.parent.id);
    return item.n.board ? item.n : null;
  }
  function info(id) {
    const { n, parent } = find(id),
      b = board(id);
    return {
      id,
      name: n.name,
      component: component(n),
      width: px(n.styles.width),
      height: px(n.styles.height),
      x: px(n.styles.left),
      y: px(n.styles.top),
      worldX: n.board ? px(n.styles.left) : null,
      worldY: n.board ? px(n.styles.top) : null,
      isVisible:
        n.styles.display !== "none" && n.styles.visibility !== "hidden",
      isLocked: !!n.locked,
      parentId: parent?.id || null,
      childIds: children(n).map((c) => c.id),
      childCount: children(n).length,
      artboardId: b?.id || null,
      textContent: component(n) === "Text" ? textOf(n) : null,
    };
  }
  function mark(id) {
    const b = board(id);
    if (b && session) {
      const set = new Set(f.working[session] || []);
      set.add(b.id);
      f.working[session] = [...set];
    }
  }
  function detach(item) {
    ensure(item.parent, "Cannot modify page root");
    item.parent.children.splice(item.parent.children.indexOf(item.n), 1);
  }
  function cleanup() {
    refresh();
    f.selection = f.selection.filter((id) => index.has(id));
    f.threads = f.threads.filter((t) => !t.nodeId || index.has(t.nodeId));
    for (const { n, page, parent } of index.values())
      if (parent === page.root) n.board = component(n) === "Frame";
    for (const k of Object.keys(f.working))
      f.working[k] = f.working[k].filter((id) => index.has(id));
  }
  function place(n, parent) {
    const x =
      Math.max(
        -48,
        ...children(parent)
          .filter((c) => c !== n)
          .map((c) => (px(c.styles.left) || 0) + (px(c.styles.width) || 0)),
      ) + 48;
    Object.assign(n.styles, {
      position: "absolute",
      left: x + "px",
      top: "0px",
    });
  }
  return {
    update_vector_attributes({nodeId, attrs}) {
      const {n} = find(nodeId);
      ensure(vectorTags.has(n.tag), "Select a vector layer");
      for (const [name, value] of Object.entries(attrs)) {
        if (value === "") delete n.attrs[name];
        else n.attrs[name] = value;
      }
      mark(nodeId);
      return {nodeId, tag: n.tag, attrs: {...n.attrs}};
    },
    get_node_info: (a) => info(a.nodeId),
    get_selection: () => ({
      selectedNodes: f.selection.map(info),
      count: f.selection.length,
    }),
    get_children(a) {
      const list = children(find(a.nodeId).n).map((n) => info(n.id));
      return { children: list, count: list.length };
    },
    get_tree_summary(a) {
      const lines = [],
        depth = Math.min(10, Math.max(1, a.depth ?? 3));
      function visit(n, d) {
        if (lines.length >= 1000) return;
        const i = info(n.id);
        lines.push(
          "  ".repeat(d) +
            i.component +
            ' "' +
            n.name +
            '" (' +
            n.id +
            ") " +
            (i.width ?? "?") +
            "×" +
            (i.height ?? "?"),
        );
        if (d < depth) children(n).forEach((c) => visit(c, d + 1));
        else if (i.childCount)
          lines.push("  ".repeat(d + 1) + "… " + i.childCount + " children");
      }
      visit(find(a.nodeId).n, 0);
      return { nodeId: a.nodeId, summary: lines.join("\n") };
    },
    get_jsx: (a) => jsx(find(a.nodeId).n, a),
    find_nodes(a) {
      ensure(
        a.textValue !== undefined || a.filters?.length,
        "Provide textValue or filters",
      );
      const roots = a.nodeId
        ? [find(a.nodeId).n]
        : a.pageId
          ? [getPage(f, a.pageId).root]
          : f.pages.filter((p) => p.root).map((p) => p.root);
      const nodes = [];
      for (const root of roots)
        for (const { n } of walk(root)) {
          const matched = [];
          if (a.textValue !== undefined) {
            if (component(n) !== "Text" || !glob(textOf(n), a.textValue))
              continue;
            matched.push({ textValue: textOf(n) });
          }
          let pass = true;
          for (const filter of a.filters || []) {
            const pair = Object.entries(n.styles).find(([k, v]) =>
              glob(camel(k), filter.styleName) || glob(k, filter.styleName)
                ? [
                    v,
                    ...f.tokens
                      .filter((t) => v.includes("var(" + t.name + ")"))
                      .map((t) => t.value),
                  ].some(
                    (x) =>
                      glob(x, filter.styleValue) ||
                      glob(x, "var(" + filter.styleValue + ")"),
                  )
                : false,
            );
            if (!pair) {
              pass = false;
              break;
            }
            matched.push({ styleName: camel(pair[0]), styleValue: pair[1] });
          }
          if (pass)
            nodes.push({
              id: n.id,
              name: n.name,
              component: component(n),
              matched,
            });
        }
      return {
        nodes: nodes.slice(0, 200),
        count: Math.min(nodes.length, 200),
        truncated: nodes.length > 200,
      };
    },
    create_artboard(a) {
      const p = getPage(f, a.pageId),
        n = node("div", a.name, {
          display: "flex",
          "flex-direction": "column",
          background: "#ffffff",
          overflow: "hidden",
          ...styleMap(a.styles),
        });
      n.board = true;
      for (const key of ["dir", "lang"]) if (a[key]) n.attrs[key] = a[key];
      place(n, p.root);
      p.root.children.push(n);
      refresh();
      mark(n.id);
      if (a.html === undefined) return info(n.id);
      // Content written in the same call saves a round trip per artboard.
      const { createdNodeCount, warnings } = this.write_html({
        targetNodeId: n.id,
        mode: "insert-children",
        html: a.html,
        css: a.css,
      });
      return {
        ...info(n.id),
        createdNodeCount,
        ...(warnings ? { warnings } : {}),
      };
    },
    // Returns createdNodeCount and rootIds. Small batches also list createdNodes as
    // {id, name, component, parentId}; larger ones map explicit layer-name labels to IDs in
    // `layers`. `verbose` returns full layer info for every created node.
    write_html(a) {
      const target = find(a.targetNodeId),
        replace = a.mode === "replace",
        dest = replace ? target.parent : target.n;
      ensure(dest && canContain(dest), "Invalid insertion parent");
      const b = board(target.n.id) || (target.n.board ? target.n : null);
      const warnings = new Set(),
        named = [],
        batch = importHTML(a.html, index, warnings, {
          css: typeof a.css === "string" ? [a.css] : a.css,
          viewport: {
            width: px(b?.styles.width) || 1440,
            height: px(b?.styles.height) || 900,
          },
          tokens: f.tokens,
          named,
        });
      ensure(batch.length, "HTML produced no design nodes");
      if (a.mode === "replace-children") dest.children.length = 0;
      if (replace) {
        if (!dest.board && dest === target.page.root)
          for (const n of batch)
            Object.assign(n.styles, {
              position: "absolute",
              left: target.n.styles.left || "0px",
              top: target.n.styles.top || "0px",
            });
        dest.children.splice(dest.children.indexOf(target.n), 1, ...batch);
      } else dest.children.push(...batch);
      cleanup();
      for (const n of batch) mark(n.id);
      const created = batch.flatMap((n) => [...walk(n)]),
        result = {
          createdNodeCount: created.length,
          rootIds: batch.map((n) => n.id),
        };
      if (a.verbose) result.createdNodes = created.map(({ n }) => info(n.id));
      else if (created.length <= COMPACT_LIMIT)
        result.createdNodes = created.map(({ n }) => ({
          id: n.id,
          name: n.name,
          component: component(n),
          parentId: index.get(n.id).parent?.id ?? null,
        }));
      else if (named.length) {
        result.layers = {};
        for (const n of named.slice(0, 60))
          if (!Object.hasOwn(result.layers, n.name)) result.layers[n.name] = n.id;
      }
      if (warnings.size) result.warnings = [...warnings];
      return result;
    },
    /**
     * Create or update the board for one sync spec ({key, name, width, height, styles, html, css,
     * dir, lang, hash}). Layers keep their IDs where their layer-name path is unchanged; comment
     * threads on removed layers move to the closest kept ancestor. A board edited on the canvas
     * since its last sync is left alone unless onConflict is "overwrite"; "fork" writes the new
     * version to a sibling board instead.
     */
    upsert_board(spec, { pageId, onConflict = "skip" } = {}) {
      const p = getPage(f, pageId),
        boards = children(p.root).filter((n) => n.board);
      const target =
        boards.find((n) => n.sync?.key === spec.key) ||
        boards.find((n) => !n.sync && n.name === spec.name);
      const frame = { ...boardFrame, ...styleMap(spec.styles || {}), width: spec.width + "px", height: spec.height + "px" };
      const record = (b) => {
        b.sync = { key: spec.key, src: spec.hash, name: b.name, out: contentHash(b) };
      };
      if (!target) {
        const made = this.create_artboard({
          pageId: p.id,
          name: spec.name,
          styles: frame,
          dir: spec.dir || undefined,
          lang: spec.lang || undefined,
        });
        const b = find(made.id).n;
        const r = this.write_html({ targetNodeId: b.id, mode: "insert-children", html: spec.html, css: spec.css });
        record(b);
        return { status: "created", id: b.id, nodes: r.createdNodeCount, ...(r.warnings ? { warnings: r.warnings } : {}) };
      }
      const edited = !target.sync || contentHash(target) !== target.sync.out;
      if (target.sync?.src === spec.hash)
        return { status: "unchanged", id: target.id, ...(edited ? { editedOnCanvas: true } : {}) };
      if (edited && onConflict !== "overwrite") {
        const reason = target.sync ? "edited on the canvas since the last sync" : "an existing board with this name has no sync record";
        if (onConflict !== "fork") return { status: "conflict", id: target.id, reason };
        const fork = this.upsert_board(
          { ...spec, key: spec.key + " (synced)", name: (spec.name + " (synced)").slice(0, 80) },
          { pageId: p.id, onConflict: "skip" },
        );
        return { ...fork, status: fork.status === "unchanged" || fork.status === "conflict" ? fork.status : "forked", forkOf: target.id, reason };
      }
      const warnings = new Set();
      const batch = importHTML(spec.html, index, warnings, {
        css: spec.css,
        viewport: { width: spec.width, height: spec.height },
        tokens: f.tokens,
      });
      ensure(batch.length, "HTML produced no design nodes");
      const before = layerPaths(target.children),
        after = layerPaths(batch);
      const parents = new Map(),
        kept = new Set();
      for (const { n, parent } of walk(target)) if (parent) parents.set(n.id, parent.id);
      for (const [key, n] of after) {
        const old = before.get(key);
        if (old) {
          n.id = old.id;
          kept.add(old.id);
        }
      }
      for (const t of f.threads) {
        if (!t.nodeId || !parents.has(t.nodeId) || kept.has(t.nodeId)) continue;
        let id = t.nodeId;
        while (id !== target.id && !kept.has(id)) id = parents.get(id);
        t.nodeId = id;
      }
      const position = Object.fromEntries(
        ["position", "left", "top"].filter((k) => target.styles[k] !== undefined).map((k) => [k, target.styles[k]]),
      );
      target.children = batch;
      target.styles = { ...frame, ...position };
      for (const key of ["dir", "lang"])
        if (spec[key]) target.attrs[key] = spec[key];
        else delete target.attrs[key];
      // Keep a name the designer gave the board on the canvas.
      if (!target.sync || target.name === target.sync.name) target.name = spec.name;
      cleanup();
      mark(target.id);
      record(target);
      return {
        status: "updated",
        id: target.id,
        nodes: [...walk(target)].length - 1,
        keptIds: kept.size,
        ...(warnings.size ? { warnings: [...warnings] } : {}),
      };
    },
    rename_nodes(a) {
      for (const u of a.updates) {
        find(u.nodeId).n.name = u.name.slice(0, 50);
        mark(u.nodeId);
      }
      return {
        updates: a.updates.map((u) => ({
          nodeId: u.nodeId,
          name: find(u.nodeId).n.name,
        })),
      };
    },
    update_styles(a) {
      for (const { nodeIds, styles } of a.updates)
        for (const id of nodeIds) {
          const s = find(id).n.styles;
          Object.assign(s, styleMap(styles));
          for (const k of Object.keys(s)) if (s[k] === "") delete s[k];
          mark(id);
        }
      return { updatedNodeIds: a.updates.flatMap((u) => u.nodeIds) };
    },
    set_text_content(a) {
      for (const u of a.updates) {
        const { n } = find(u.nodeId);
        ensure(component(n) === "Text", "Target must be a Text node");
        const wrapper = importHTML("<span>" + u.html + "</span>", index)[0];
        n.children = wrapper?.children || [];
        mark(n.id);
      }
      cleanup();
      return { updatedNodeIds: a.updates.map((u) => u.nodeId) };
    },
    delete_nodes(a) {
      const items = [...new Set(a.nodeIds)].map(find);
      for (const it of items) {
        mark(it.n.id);
        detach(it);
      }
      cleanup();
      return { deletedNodeIds: a.nodeIds };
    },
    duplicate_nodes(a) {
      const duplicatedNodes = [];
      for (const spec of a.nodes) {
        const { n, parent } = find(spec.id),
          dest = spec.parentId ? find(spec.parentId).n : parent;
        ensure(
          parent && dest && canContain(dest),
          "Invalid duplication destination",
        );
        const map = {},
          copy = cloneTree(n, map);
        delete map[n.id];
        // A copy is a separate board; only the original stays tied to its sync manifest.
        delete copy.sync;
        copy.board =
          component(copy) === "Frame" && dest === find(dest.id).page.root;
        if (copy.board) place(copy, dest);
        const pos =
          dest === parent ? dest.children.indexOf(n) + 1 : dest.children.length;
        dest.children.splice(pos, 0, copy);
        refresh();
        mark(copy.id);
        duplicatedNodes.push({
          sourceId: n.id,
          newId: copy.id,
          name: copy.name,
          component: component(copy),
          descendantIdMap: map,
        });
      }
      return { duplicatedNodes };
    },
    move_nodes(a) {
      const affected = new Set(),
        moves = [];
      for (const m of a.moves) {
        const it = find(m.nodeId),
          sib = m.before || m.after ? find(m.before || m.after) : null;
        const dest = sib
          ? sib.parent
          : m.parentId === "root"
            ? it.page.root
            : find(m.parentId).n;
        ensure(
          it.parent && dest && canContain(dest) && sib?.n !== it.n,
          "Invalid move",
        );
        ensure(
          ![...walk(it.n)].some((e) => e.n === dest),
          "Cannot move under a descendant",
        );
        affected.add(it.parent.id);
        affected.add(dest.id);
        detach(it);
        const list = children(dest),
          elem = sib ? sib.n : list[m.index ?? list.length];
        const at = elem
          ? dest.children.indexOf(elem) + (m.after ? 1 : 0)
          : dest.children.length;
        dest.children.splice(at, 0, it.n);
        it.n.board =
          component(it.n) === "Frame" && find(dest.id).page.root === dest;
        refresh();
        mark(it.n.id);
        moves.push({
          nodeId: it.n.id,
          parentId: dest.id,
          index: children(dest).indexOf(it.n),
        });
      }
      return {
        moves,
        affectedParents: [...affected].map((id) => ({
          parentId: id,
          childIds: info(id).childIds,
        })),
      };
    },
    finish_working_on_nodes(a) {
      if (!a.nodeIds) delete f.working[session];
      else
        f.working[session] = (f.working[session] || []).filter(
          (id) => !a.nodeIds.includes(id),
        );
      return "OK";
    },
  };
}
