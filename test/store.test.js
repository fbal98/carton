import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../src/store.js";
import { call, uiAction } from "../src/engine.js";
import { serve } from "../src/http.js";
import { closeRenderer } from "../src/render.js";
import { newFile } from "../src/document.js";

const workspace = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "carton-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const size = async (dir) => {
  let total = 0;
  for (const name of ["workspace.sqlite", "workspace.sqlite-wal"])
    total += (await stat(join(dir, name)).catch(() => ({ size: 0 }))).size;
  return total;
};

test("embedded images are stored once, not per edit or undo step", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const fileId = store.read().state.active;
  const board = await call(store, "create_artboard", {
    fileId,
    name: "Photo",
    styles: { width: "400px", height: "300px" },
  });
  const image = "data:image/png;base64," + Buffer.alloc(3_000_000, 7).toString("base64");
  await call(store, "write_html", {
    fileId,
    targetNodeId: board.id,
    mode: "insert-children",
    html: '<img src="' + image + '" style="width:100px">',
  });
  for (let i = 0; i < 20; i++)
    await call(store, "update_styles", {
      fileId,
      updates: [{ nodeIds: [board.id], styles: { opacity: String(0.5 + i / 100) } }],
    });
  // One 4 MB copy of the image plus small documents and compressed history.
  assert.ok((await size(dir)) < 12e6, "workspace grew to " + (await size(dir)));
  const img = store.read().state.resources[0].pages[0].root.children[0].children[0];
  const ref = img.attrs.src.match(/^carton-asset:([a-f0-9]{64})$/);
  assert.ok(ref, "documents keep a reference to the stored image");
  assert.equal(store.asset(ref[1]), image);
  assert.equal(store.inline(img).attrs.src, image);
  assert.deepEqual(store.verify(), []);
  for (let i = 0; i < 21; i++) store.undo(false, fileId);
  assert.equal(store.read().state.resources[0].pages[0].root.children[0].children.length, 0);
  store.undo(true, fileId);
  assert.equal(store.read().state.resources[0].pages[0].root.children[0].children[0].attrs.src, img.attrs.src);
});

test("undo is scoped to the file and keeps the viewer's page", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const a = store.read().state.active;
  const { fileId: b } = await call(store, "create_file", { name: "B" });
  await call(store, "create_artboard", { fileId: a, name: "In A", styles: { width: "10px", height: "10px" } });
  await call(store, "create_artboard", { fileId: b, name: "In B", styles: { width: "10px", height: "10px" } });
  const { pageId } = await call(store, "create_page", { fileId: a, name: "Second" });
  uiAction(store, "navigate", { fileId: a, pageId });
  await uiAction(store, "undo", { fileId: a }); // removes the page and returns to page 1
  await uiAction(store, "undo", { fileId: a }); // removes A's artboard, not B's
  const files = Object.fromEntries(store.read().state.resources.map((r) => [r.name, r]));
  const boards = (f) => f.pages[0].root.children.map((n) => n.name);
  assert.deepEqual(boards(files.Untitled), []);
  assert.deepEqual(boards(files.B), ["In B"]);
  assert.equal(files.Untitled.pages.length, 1);
  assert.equal(files.Untitled.activePage, files.Untitled.pages[0].id);
  await uiAction(store, "redo", { fileId: a });
  assert.deepEqual(boards(store.read().state.resources[0]), ["In A"]);
  // A new edit in B leaves A's redo step intact.
  await call(store, "rename_resource", { resourceId: b, name: "B2" });
  await uiAction(store, "redo", { fileId: a });
  assert.equal(store.read().state.resources[0].pages.length, 2);
});

test("a step shared by two files cannot be undone past a later change", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const a = store.read().state.active;
  const { fileId: b } = await call(store, "create_file", { name: "B" });
  const { folderId } = await call(store, "create_folder", { name: "Folder" });
  await call(store, "move_resources", { resourceIds: [a, b], parentId: folderId });
  await call(store, "rename_resource", { resourceId: b, name: "Renamed" });
  assert.throws(() => store.undo(false, a), /later change/);
  store.undo(false, b);
  store.undo(false, a);
  assert.ok(store.read().state.resources.every((r) => !r.parentId));
});

test("open_file honours an explicit page and the page in a Carton URL", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  t.after(() => store.close());
  const fileId = store.read().state.active;
  const first = store.read().state.resources[0].pages[0].id;
  const { pageId } = await call(store, "create_page", { fileId, name: "Two" });
  assert.equal((await call(store, "open_file", { fileId, pageId })).pageId, pageId);
  assert.equal((await call(store, "open_file", { fileId: "carton://file/" + fileId + "/" + first })).pageId, first);
});

test("legacy single-row workspaces migrate with a backup", async (t) => {
  const dir = await workspace(t),
    db = new DatabaseSync(join(dir, "workspace.sqlite"));
  const file = newFile("Legacy");
  db.exec("CREATE TABLE workspace (id INTEGER PRIMARY KEY, rev INTEGER, data TEXT); CREATE TABLE history (id INTEGER PRIMARY KEY, data TEXT, undone INTEGER DEFAULT 0);");
  db.prepare("INSERT INTO workspace VALUES (1, 7, ?)").run(
    JSON.stringify({ resources: [file], active: file.id, opened: [file.id] }),
  );
  db.close();
  const store = openStore(dir);
  t.after(() => store.close());
  assert.equal(store.read().state.resources[0].name, "Legacy");
  assert.equal(store.revision(), 7);
  await stat(join(dir, "workspace.v1-backup.sqlite"));
});

test("the editor long-poll returns on change and render calls reuse Chromium", async (t) => {
  const dir = await workspace(t),
    store = openStore(dir);
  const { server, url, token } = await serve(store);
  t.after(async () => {
    await new Promise((ok) => server.close(ok));
    store.close();
  });
  const headers = { Authorization: "Bearer " + token };
  const rev = store.revision(),
    fileId = store.read().state.active;
  const waiting = fetch(url + "/api/state?wait=1&rev=" + rev, { headers });
  setTimeout(
    () => call(store, "create_artboard", { fileId, name: "Late", styles: { width: "50px", height: "40px" } }),
    300,
  );
  const started = Date.now(),
    response = await waiting;
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started < 5000);
  const state = await response.json();
  const board = state.parts.flatMap((p) => p.nodes).find((n) => n.board).id;
  assert.deepEqual(state.parts.map((p) => p.id), [board]);
  assert.match(state.shell, /<!--carton-canvas-->/);
  // A later state for the same editor revision carries only the changed artboard.
  await call(store, "create_artboard", { fileId, name: "Next", styles: { width: "10px", height: "10px" } });
  const delta = await (await fetch(url + "/api/state?rev=" + state.rev, { headers })).json();
  assert.equal(delta.order.length, 2);
  assert.deepEqual(delta.parts.map((p) => p.id), [delta.order[1]]);
  const full = await (await fetch(url + "/api/state", { headers })).json();
  assert.equal(full.base, null);
  assert.equal(full.parts.length, 2);

  await call(store, "get_node_info", { fileId, nodeId: board });
  const timed = Date.now();
  for (let i = 0; i < 3; i++) await call(store, "get_node_info", { fileId, nodeId: board });
  t.diagnostic("warm get_node_info " + Math.round((Date.now() - timed) / 3) + " ms");
  assert.equal((await call(store, "get_node_info", { fileId, nodeId: board })).width, 50);
  await closeRenderer();
});
