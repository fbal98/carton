import { execFileSync } from "node:child_process";
import { ensure, glob, uid, indexFile } from "./document.js";
import { getPage } from "./resources.js";

const thread = (f, id) =>
  ensure(
    f.threads.find((t) => t.id === id),
    "Comment thread not found",
  );
const local = { id: "local", name: "Local designer" };
export const library = {
  get_tokens(f, a) {
    const tokens = f.tokens.filter(
      (t) =>
        (!a.types?.length || a.types.includes(t.type)) &&
        glob(t.name, a.namePattern),
    );
    if (!a.format || a.format === "json") return { tokens };
    const prefix = {
      color: "color",
      radius: "radius",
      spacing: "spacing",
      fontFamily: "font",
      fontSize: "text",
      fontWeight: "font-weight",
      lineHeight: "leading",
      letterSpacing: "tracking",
      breakpoint: "breakpoint",
      container: "container",
      opacity: "opacity",
    };
    const cssName = (t) => {
      const p = "--" + prefix[t.type] + "-";
      return t.name.startsWith(p) ? t.name : p + t.name.slice(2);
    };
    return (
      (a.format === "css" ? ":root" : "@theme") +
      " {\n" +
      tokens
        .map(
          (t) =>
            "  " +
            (a.format === "css" ? t.name : cssName(t)) +
            ": " +
            (a.format === "css"
              ? t.value
              : String(t.value).replace(/var\((--[\w-]+)\)/g, (v, n) => {
                  const ref = f.tokens.find((x) => x.name === n);
                  return ref ? "var(" + cssName(ref) + ")" : v;
                })) +
            ";",
        )
        .join("\n") +
      "\n}"
    );
  },
  create_tokens(f, a) {
    const tokens = a.tokens.map((t) => {
      if (f.tokens.some((x) => x.name === t.name))
        return {
          name: t.name,
          result: "error",
          message: "Name already exists",
        };
      if (/[;{}<>]/.test(String(t.value)))
        return {
          name: t.name,
          result: "error",
          message: "Invalid token value",
        };
      f.tokens.push({ ...t });
      return { name: t.name, result: "created" };
    });
    return { tokens, count: tokens.length };
  },
  set_tokens(f, a) {
    const tokens = a.tokens.map((change) => {
      const t = f.tokens.find((x) => x.name === change.name);
      if (!t)
        return { name: change.name, result: "error", message: "Unknown token" };
      if (change.delete) {
        f.tokens.splice(f.tokens.indexOf(t), 1);
        return { name: t.name, result: "deleted" };
      }
      if (
        change.newName &&
        f.tokens.some((x) => x !== t && x.name === change.newName)
      )
        return {
          name: t.name,
          result: "error",
          message: "Name already exists",
        };
      if (change.value !== undefined && /[;{}<>]/.test(String(change.value)))
        return {
          name: t.name,
          result: "error",
          message: "Invalid token value",
        };
      if (change.newName) {
        const rename = (v) =>
          typeof v === "string"
            ? v.replace(/var\(\s*(--[\w-]+)/g, (m, k) =>
                k === t.name ? "var(" + change.newName : m,
              )
            : v;
        for (const token of f.tokens) token.value = rename(token.value);
        for (const { n } of indexFile(f).values())
          for (const k of Object.keys(n.styles))
            n.styles[k] = rename(n.styles[k]);
        t.name = change.newName;
      }
      if (change.value !== undefined) t.value = change.value;
      return { name: t.name, result: "updated" };
    });
    return { tokens, count: tokens.length };
  },
  list_comment_threads(f, a) {
    const pageId = a.pageId || (a.currentPageOnly ? f.activePage : null);
    if (pageId) getPage(f, pageId);
    const results = f.threads.filter(
      (t) =>
        (!pageId || t.pageId === pageId) &&
        (!a.nodeId || a.nodeId === t.nodeId) &&
        ((a.status || "open") === "all" || t.status === (a.status || "open")) &&
        (!a.threadAuthorUserId ||
          a.threadAuthorUserId === t.messages[0].author.id) &&
        (!a.participantUserId ||
          t.messages.some((m) => m.author.id === a.participantUserId)) &&
        (!a.search ||
          (a.searchScope === "first-message"
            ? t.messages.slice(0, 1)
            : t.messages
          ).some((m) => m.text.toLowerCase().includes(a.search.toLowerCase()))),
    );
    const field = a.sortField || "updatedAt",
      direction = a.sortDirection === "asc" ? 1 : -1;
    const order = (t) =>
      field === "page" ? f.pages.findIndex((p) => p.id === t.pageId) : t[field];
    results.sort((x, y) => direction * (order(x) - order(y)));
    const off = a.offset || 0,
      limit = a.limit || 50;
    return {
      threads: results
        .slice(off, off + limit)
        .map(({ messages, ...t }) => ({
          ...t,
          messageCount: messages.length,
          preview: messages[0].text.slice(0, a.previewLength || 120),
        })),
      count: results.length,
      offset: off,
      truncated: off + limit < results.length,
    };
  },
  get_comment_thread: (f, a) => thread(f, a.commentThreadId),
  list_comment_thread_authors(f, a) {
    const threads = f.threads.filter((t) => !a.pageId || t.pageId === a.pageId);
    const authors = threads.length
      ? [
          {
            userId: local.id,
            displayName: local.name,
            threadCount: threads.length,
            messageCount: threads.reduce((v, t) => v + t.messages.length, 0),
            lastActivityAt: Math.max(...threads.map((t) => t.updatedAt)),
          },
        ]
      : [];
    return { authors, count: authors.length };
  },
  set_comment_thread_status(f, a) {
    const t = thread(f, a.commentThreadId);
    t.status = a.status;
    t.updatedAt = Date.now();
    return { commentThreadId: t.id, status: t.status };
  },
  get_font_family_info(f, a) {
    const rows = execFileSync(
      "fc-list",
      ["--format", "%{family}\t%{style}\t%{weight}\n"],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    const scale = [
      [0, 100],
      [40, 200],
      [50, 300],
      [55, 350],
      [75, 380],
      [80, 400],
      [100, 500],
      [180, 600],
      [200, 700],
      [205, 800],
      [210, 900],
      [215, 950],
    ];
    const fontsPerFamily = Object.create(null),
      errors = [];
    for (const family of a.familyNames) {
      const groups = new Map();
      for (const [names, styles, weight] of rows) {
        if (
          !names
            .split(",")
            .some((n) => n.toLowerCase() === family.toLowerCase())
        )
          continue;
        const label = styles.split(",")[0],
          italic = /italic|oblique/i.test(label);
        if (!groups.has(italic))
          groups.set(italic, {
            ...(italic ? { italic: true } : {}),
            weights: {},
          });
        const closest = scale.reduce(
          (best, pair) =>
            Math.abs(pair[0] - parseFloat(weight)) <
            Math.abs(best[0] - parseFloat(weight))
              ? pair
              : best,
          scale[0],
        );
        groups.get(italic).weights[label] = closest[1];
      }
      if (groups.size) fontsPerFamily[family] = [...groups.values()];
      else errors.push("Font unavailable locally: " + family);
    }
    return { fontsPerFamily, ...(errors.length ? { errors } : {}) };
  },
};
export function comment(f, a) {
  ensure(typeof a.text === "string" && a.text.trim(), "Enter a comment");
  let t;
  if (a.threadId) t = thread(f, a.threadId);
  else {
    const item = ensure(indexFile(f).get(a.nodeId), "Select a layer");
    t = {
      id: uid(),
      nodeId: a.nodeId,
      pageId: item.page.id,
      status: "open",
      createdAt: Date.now(),
      messages: [],
    };
    f.threads.push(t);
  }
  t.updatedAt = Date.now();
  t.messages.push({
    id: uid(),
    author: local,
    text: a.text.trim(),
    createdAt: t.updatedAt,
  });
  return t;
}
export function guide(topic) {
  const topics = {
    "paper-mcp-instructions":
      "Use get_basic_info to locate a page and its root. Use import_component for local React source, capture_element for an open Chromium tab, or import_url for a running route. For several boards, write a shared stylesheet, one HTML template per screen and a manifest, then call sync_boards: it expands locale, state and viewport variants, keeps layer IDs on resync, lints each board at its own size and exports PNG and PDF. For a single board, create an artboard with width and height, then insert HTML with write_html, styled inline or with classes from <style> or cssPath. Read rootIds, createdNodes or layers for editable IDs. Use layer-name to name layers, get_jsx to export React, get_screenshot to inspect the result, and finish_working_on_nodes when finished. Carton stores documents on this computer.",
    "mobile-status-bar":
      "Use an inline flex container for the status bar, with time and indicator layers spaced using justify-content: space-between. Insert SVG elements for vector icons.",
    "figma-import":
      "Insert exported SVG as vector layers through write_html. Convert layouts into HTML with inline flex styles before import.",
    "image-generation":
      "Carton supports imported images through img elements and CSS backgrounds. A hosted image-generation provider is unavailable in this build.",
  };
  return ensure(
    topics[topic],
    "Unknown guide. Available topics: " + Object.keys(topics).join(", "),
  );
}
