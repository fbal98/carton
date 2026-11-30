import { uid, ensure, newFile, newPage, indexFile } from "./document.js";

export const getFile = (s, id = s.active) =>
  ensure(
    s.resources.find((r) => r.id === id && r.type === "file" && !r.archived),
    "File unavailable: " + id,
  );
export const getPage = (f, id = f.activePage) =>
  ensure(
    f.pages.find((p) => p.id === id && p.root),
    "Page unavailable: " + id,
  );
export const pageList = (f) =>
  f.pages.map(({ root, ...p }) =>
    root ? { ...p, isActive: p.id === f.activePage } : p,
  );
const title = (a, fallback) => a?.trim().slice(0, 500) || fallback;
export const publicResource = ({
  pages,
  threads,
  selection,
  tokens,
  working,
  activePage,
  ...r
}) => r;
const resource = (s, id) =>
  ensure(
    s.resources.find((r) => r.id === id),
    "Unknown resource: " + id,
  );
function folder(s, id) {
  if (!id) return null;
  const r = resource(s, id);
  ensure(
    r.type === "folder" && !r.archived,
    "Destination must be an available folder",
  );
  return r.id;
}
function ancestors(s, r) {
  const a = [];
  while (r.parentId) {
    r = resource(s, r.parentId);
    a.push(r.id);
  }
  return a;
}
export function restoreActive(s) {
  s.opened = s.opened.filter((id) =>
    s.resources.some((r) => r.id === id && !r.archived),
  );
  if (s.opened.includes(s.active)) return;
  let f = s.resources.find((r) => r.type === "file" && !r.archived);
  if (!f) {
    f = newFile();
    s.resources.push(f);
  }
  s.active = f.id;
  if (!s.opened.includes(f.id)) s.opened.push(f.id);
}
export const resources = {
  list_resources(s, a) {
    if (a.parentId) {
      const r = resource(s, a.parentId);
      ensure(
        r.type === "folder" && (a.includeArchived || !r.archived),
        "Folder unavailable",
      );
    }
    const all = s.resources
      .filter(
        (r) =>
          (a.includeArchived || !r.archived) &&
          (!a.parentId || r.parentId === a.parentId),
      )
      .sort(
        (x, y) =>
          Number(s.opened.includes(y.id)) - Number(s.opened.includes(x.id)) ||
          y.updatedAt - x.updatedAt,
      );
    return {
      teamId: "local",
      teamName: "Local workspace",
      count: all.length,
      resources: all
        .slice(0, a.limit || 100)
        .map((r) => ({
          ...publicResource(r),
          ...(r.type === "file"
            ? { open: s.opened.includes(r.id), active: s.active === r.id }
            : {}),
        })),
    };
  },
  create_file(s, a) {
    const f = newFile(title(a.name, "Untitled"), folder(s, a.parentId));
    if (a.cloneFileId) {
      const source = getFile(s, a.cloneFileId);
      // Node and page IDs are scoped by file. Keeping them preserves comment anchors.
      Object.assign(
        f,
        structuredClone({
          pages: source.pages,
          activePage: source.activePage,
          tokens: source.tokens,
          threads: source.threads,
        }),
      );
    }
    s.resources.push(f);
    return {
      fileId: f.id,
      name: f.name,
      parentId: f.parentId,
      url: "carton://file/" + f.id,
    };
  },
  create_folder(s, a) {
    const now = Date.now(),
      r = {
        type: "folder",
        id: uid(),
        parentId: folder(s, a.parentId),
        name: title(a.name, "Untitled folder"),
        createdAt: now,
        updatedAt: now,
      };
    s.resources.push(r);
    return {
      folderId: r.id,
      name: r.name,
      parentId: r.parentId,
      url: "carton://folder/" + r.id,
    };
  },
  rename_resource(s, a) {
    const r = resource(s, a.resourceId);
    r.name = title(a.name, r.name);
    r.updatedAt = Date.now();
    return publicResource(r);
  },
  move_resources(s, a) {
    folder(s, a.parentId);
    const ids = new Set(a.resourceIds),
      dest = resource(s, a.parentId),
      moved = [],
      unchanged = [];
    const batch = [...ids].map((id) => resource(s, id));
    ensure(
      !ids.has(dest.id) && !ancestors(s, dest).some((id) => ids.has(id)),
      "Cannot move a folder inside itself",
    );
    for (const r of batch) {
      ensure(
        !r.archived && !ancestors(s, r).some((id) => ids.has(id)),
        "Invalid nested or archived resource in move",
      );
      if (r.parentId === dest.id) {
        unchanged.push(publicResource(r));
        continue;
      }
      r.parentId = dest.id;
      r.updatedAt = Date.now();
      moved.push(publicResource(r));
    }
    return { moved, unchanged };
  },
  create_page(f, a) {
    const page = newPage(
      title(a.name, "Page " + (f.pages.filter((p) => p.root).length + 1)),
      a.icon,
    );
    f.pages.splice(
      f.pages.findIndex((p) => p.id === f.activePage) + 1,
      0,
      page,
    );
    return { pageId: page.id, name: page.name, rootNodeId: page.root.id };
  },
  update_pages(f, a) {
    for (const u of a.updates) {
      const p = getPage(f, u.pageId);
      if (u.name) p.name = title(u.name, p.name);
      if ("icon" in u) p.icon = u.icon;
    }
    return { pages: pageList(f) };
  },
  arrange_pages(f, a) {
    const removed = new Set(a.removeDividerIds || []);
    for (const id of removed)
      ensure(
        f.pages.some((p) => p.id === id && p.type === "divider"),
        "Unknown divider",
      );
    const pending = new Map(
      f.pages.filter((p) => !removed.has(p.id)).map((p) => [p.id, p]),
    );
    const ordered = a.order.map((id) => {
      if (typeof id !== "string") return { id: uid(), type: "divider" };
      const p = ensure(pending.get(id), "Unknown or repeated page item");
      pending.delete(id);
      return p;
    });
    ensure(!pending.size, "Order must include every page and retained divider");
    f.pages = ordered;
    return { pages: pageList(f) };
  },
};
for (const [name, archived] of [
  ["archive_resources", true],
  ["unarchive_resources", false],
])
  resources[name] = (s, a) => {
    const ids = new Set(a.resourceIds);
    for (const id of ids) resource(s, id);
    const targets = s.resources.filter(
      (r) => ids.has(r.id) || ancestors(s, r).some((id) => ids.has(id)),
    );
    for (const r of targets) r.archived = archived;
    if (!archived)
      for (const r of targets)
        if (r.parentId && resource(s, r.parentId).archived) r.parentId = null;
    restoreActive(s);
    return {
      [archived ? "archived" : "unarchived"]: targets.map(publicResource),
    };
  };
export function basic(f, pageId) {
  const p = getPage(f, pageId),
    items = [...indexFile(f).values()].filter((e) => e.page === p);
  const artboards = p.root.children
    .filter((n) => n.board)
    .map((n) => ({
      id: n.id,
      name: n.name,
      childCount: n.children.filter((c) => typeof c !== "string").length,
      width: px(n.styles.width),
      height: px(n.styles.height),
      worldX: px(n.styles.left),
      worldY: px(n.styles.top),
    }));
  return {
    fileId: f.id,
    fileName: f.name,
    pageName: p.name,
    pageId: p.id,
    url: "carton://file/" + f.id + "/" + p.id,
    rootNodeId: p.root.id,
    nodeCount: items.length,
    artboardCount: artboards.length,
    artboards,
    pages: pageList(f),
    fontFamilies: [
      ...new Set(items.map(({ n }) => n.styles["font-family"]).filter(Boolean)),
    ],
    tokens: { items: f.tokens.map(({ name, value }) => ({ name, value })) },
  };
}
export function px(s) {
  return /^-?[\d.]+(?:px)?$/.test(String(s)) ? Number.parseFloat(s) : null;
}
