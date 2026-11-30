import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { deflateSync, inflateSync } from "node:zlib";
import { newFile, ensure, indexFile } from "./document.js";
import { restoreActive } from "./resources.js";

const UNDO_DEPTH = 50;
// Large base64 payloads (images, fonts) are stored once in `assets`. Documents, in memory
// and on disk, refer to them as carton-asset:<sha256>; renderers resolve the references.
const ASSET = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/]{2048,}={0,2}/g;
const REF = /carton-asset:([a-f0-9]{64})/g;
const HAS_ASSET = new RegExp(ASSET.source);
// File rows keep the viewer state that changes without history in their first chunk.
const VOLATILE = ["activePage", "selection", "working"];
const CHUNK = '{"id":"';
const DIFF = '{"carton-diff":';

export const dataDirectory = () =>
  process.env.CARTON_HOME ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "carton");

// Serialize with a stable key order: id, then viewer state, then content, pages last.
export function serialize(r) {
  if (r?.type !== "file" || !Array.isArray(r.pages)) return JSON.stringify(r);
  const head = { id: r.id };
  for (const k of VOLATILE) if (k in r) head[k] = r[k];
  for (const k in r) if (!(k in head) && k !== "pages") head[k] = r[k];
  head.pages = r.pages;
  return JSON.stringify(head);
}

// Split a serialized row at every object that starts with an id. Node objects do, so one
// edit to a layer changes one chunk and the rest of a large file can be referenced.
function chunks(text) {
  const out = [];
  let i = 0,
    j;
  while ((j = text.indexOf(CHUNK, i + 1)) !== -1) {
    out.push(text.slice(i, j));
    i = j;
  }
  out.push(text.slice(i));
  return out;
}
// Express `prev` as literal text plus runs of chunks copied from `base`.
function diff(prev, base) {
  const B = chunks(base),
    P = chunks(prev);
  // Chunks usually line up; index them only when they stop matching.
  let where = null;
  const lookup = (c) => {
    if (!where) {
      where = new Map();
      for (let i = 1; i < B.length; i++) {
        const list = where.get(B[i]);
        if (list) list.push(i);
        else where.set(B[i], [i]);
      }
    }
    return where.get(c);
  };
  const ops = [];
  let run = null;
  for (let i = 0; i < P.length; i++) {
    const c = P[i];
    // The first chunk holds viewer state that may change without history: always literal.
    if (i > 0 && run && B[run[0] + run[1]] === c) {
      run[1]++;
      run[2] += c.length;
      continue;
    }
    // With the same chunk count a mismatch is an edited layer, not a moved one.
    const list =
      i === 0
        ? null
        : B[i] === c
          ? [i]
          : P.length === B.length
            ? null
            : lookup(c);
    if (list) {
      const after = run ? run[0] + run[1] : 0;
      run = [list.find((x) => x >= after) ?? list[0], 1, c.length];
      ops.push(run);
    } else {
      run = null;
      if (typeof ops.at(-1) === "string") ops[ops.length - 1] += c;
      else ops.push(c);
    }
  }
  return { n: B.length, ops };
}
function patch(record, base) {
  const B = chunks(base);
  ensure(B.length === record.n, "This step no longer matches the file and cannot be restored");
  let out = "";
  for (const op of record.ops) {
    if (typeof op === "string") {
      out += op;
      continue;
    }
    const [start, count, length] = op,
      part = B.slice(start, start + count).join("");
    ensure(part.length === length, "This step no longer matches the file and cannot be restored");
    out += part;
  }
  return out;
}

export function openStore(dir = dataDirectory()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "workspace.sqlite");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  const legacy = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace'")
    .get();
  if (legacy) {
    const backup = join(dir, "workspace.v1-backup.sqlite");
    if (!existsSync(backup)) db.exec("VACUUM INTO '" + backup.replaceAll("'", "''") + "'");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS resources (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS assets (hash TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS edits (id INTEGER PRIMARY KEY, undone INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS edit_rows (
      edit INTEGER NOT NULL REFERENCES edits(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      data BLOB,
      PRIMARY KEY (edit, key)
    );
    CREATE INDEX IF NOT EXISTS edit_rows_key ON edit_rows(key, edit);
  `);

  const q = {
    meta: db.prepare("SELECT rev, data FROM meta WHERE id = 1"),
    rev: db.prepare("SELECT rev FROM meta WHERE id = 1"),
    setMeta: db.prepare("INSERT INTO meta VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, data = excluded.data"),
    bump: db.prepare("UPDATE meta SET rev = rev + 1 WHERE id = 1"),
    rows: db.prepare("SELECT id, data FROM resources ORDER BY rowid"),
    kinds: db.prepare(
      "SELECT id, data ->> '$.type' AS type, data ->> '$.archived' AS archived FROM resources ORDER BY rowid",
    ),
    row: db.prepare("SELECT data FROM resources WHERE id = ?"),
    put: db.prepare("INSERT INTO resources VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data"),
    drop: db.prepare("DELETE FROM resources WHERE id = ?"),
    asset: db.prepare("SELECT data FROM assets WHERE hash = ?"),
    addAsset: db.prepare("INSERT OR IGNORE INTO assets VALUES (?, ?)"),
    addEdit: db.prepare("INSERT INTO edits (undone) VALUES (0)"),
    addEditRow: db.prepare("INSERT INTO edit_rows VALUES (?, ?, ?)"),
    clearRedo: db.prepare("DELETE FROM edits WHERE undone = 1 AND id IN (SELECT edit FROM edit_rows WHERE key = ?)"),
    prune: db.prepare(
      "DELETE FROM edits WHERE id IN (SELECT edit FROM edit_rows WHERE key = ? ORDER BY edit DESC LIMIT -1 OFFSET " + UNDO_DEPTH + ")",
    ),
    editRows: db.prepare("SELECT key, data FROM edit_rows WHERE edit = ?"),
    setEditRow: db.prepare("UPDATE edit_rows SET data = ? WHERE edit = ? AND key = ?"),
    setUndone: db.prepare("UPDATE edits SET undone = ? WHERE id = ?"),
    later: db.prepare(
      "SELECT 1 FROM edit_rows r JOIN edits e ON e.id = r.edit WHERE r.key = ? AND e.undone = 0 AND e.id > ? LIMIT 1",
    ),
  };
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const assets = new Map();
  let closed = false;

  function transaction(fn, mode = "IMMEDIATE") {
    db.exec("BEGIN " + mode);
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const compress = (text) => deflateSync(text, { level: 1 });
  function packURI(uri) {
    const hash = sha(uri);
    if (!assets.has(hash)) assets.set(hash, uri);
    q.addAsset.run(hash, uri);
    return "carton-asset:" + hash;
  }
  // Replace embedded data URIs inside a document object, in place. Returns the count.
  function packValue(root) {
    let count = 0;
    const visit = (v) => {
      if (typeof v === "string") {
        if (v.length <= 2048 || !v.includes(";base64,")) return v;
        return v.replace(ASSET, (uri) => {
          count++;
          return packURI(uri);
        });
      }
      if (Array.isArray(v)) for (let i = 0; i < v.length; i++) v[i] = visit(v[i]);
      else if (v && typeof v === "object") for (const k in v) v[k] = visit(v[k]);
      return v;
    };
    visit(root);
    return count;
  }
  function asset(hash) {
    if (!assets.has(hash)) {
      const row = q.asset.get(hash);
      if (!row) return null;
      assets.set(hash, row.data);
    }
    return assets.get(hash);
  }
  const unpack = (text) => text.replace(REF, (m, hash) => asset(hash) ?? m);

  // The parsed workspace for the latest revision. Writes mutate it in place inside a
  // transaction; any failure discards it so the next access reloads from the database.
  let cache = null;
  function load() {
    const m = q.meta.get(),
      data = JSON.parse(m.data),
      texts = new Map(),
      resources = [];
    for (const { id, data: text } of q.rows.all()) {
      const r = JSON.parse(text);
      // Rows written before the stable key order compare by content, not by layout.
      texts.set(id, r?.type === "file" ? serialize(r) : text);
      resources.push(r);
    }
    cache = {
      rev: m.rev,
      texts,
      metaText: JSON.stringify({ active: data.active, opened: data.opened }),
      state: { resources, active: data.active, opened: data.opened },
    };
    return cache;
  }
  function current() {
    const rev = q.rev.get()?.rev;
    return cache && cache.rev === rev ? cache : load();
  }
  // Write changed rows. Returns the previous and next stored text of each changed resource.
  // With a scope, only those resources are compared; the caller vouches for the rest.
  function save(c, scope) {
    const previous = new Map(),
      next = new Map(),
      seen = new Set();
    for (const r of c.state.resources) {
      ensure(r?.id && !seen.has(r.id), "Invalid resource");
      seen.add(r.id);
      if (scope && !scope.includes(r.id) && c.texts.has(r.id)) continue;
      const old = c.texts.get(r.id);
      let text = serialize(r);
      if (text === old) continue;
      if (HAS_ASSET.test(text) && packValue(r)) {
        text = serialize(r);
        if (text === old) continue;
      }
      previous.set(r.id, old ?? null);
      next.set(r.id, text);
      q.put.run(r.id, text);
    }
    for (const id of c.texts.keys())
      if (!seen.has(id)) {
        previous.set(id, c.texts.get(id));
        next.set(id, null);
        q.drop.run(id);
      }
    const metaText = JSON.stringify({ active: c.state.active, opened: c.state.opened });
    const changed = previous.size > 0 || metaText !== c.metaText;
    if (changed) {
      q.setMeta.run(c.rev + 1, metaText);
      for (const [id, text] of next)
        if (text === null) c.texts.delete(id);
        else c.texts.set(id, text);
      c.metaText = metaText;
      c.rev++;
    }
    return { previous, next, changed };
  }
  // History rows hold the earlier text of a resource, as a diff against the text after the edit.
  function encode(prev, base) {
    if (prev === null) return null;
    if (base == null) return compress(prev);
    return compress(DIFF + "1," + JSON.stringify(diff(prev, base)).slice(1));
  }
  function decode(data, base) {
    if (data === null) return null;
    const text = inflateSync(data).toString();
    if (!text.startsWith(DIFF)) return text;
    ensure(base !== null, "This step no longer matches the file and cannot be restored");
    return patch(JSON.parse(text), base);
  }
  function record(previous, next) {
    if (!previous.size) return;
    const edit = Number(q.addEdit.run().lastInsertRowid);
    for (const [key, data] of previous) {
      q.clearRedo.run(key);
      q.addEditRow.run(edit, key, encode(data, next.get(key)));
    }
    for (const key of previous.keys()) q.prune.run(key);
  }

  transaction(() => {
    if (q.meta.get()) return;
    let state,
      rev = 0;
    if (legacy) {
      const row = db.prepare("SELECT rev, data FROM workspace WHERE id = 1").get();
      state = JSON.parse(row?.data ?? "null");
      rev = row?.rev ?? 0;
      db.exec("DROP TABLE workspace; DROP TABLE IF EXISTS history;");
    }
    if (!state) {
      const file = newFile();
      state = { resources: [file], active: file.id, opened: [file.id] };
    }
    q.setMeta.run(rev, JSON.stringify({ active: state.active, opened: state.opened }));
    for (const r of state.resources) {
      packValue(r);
      q.put.run(r.id, serialize(r));
    }
  });
  if (legacy) db.exec("VACUUM");

  // Remove assets no document or history step refers to. History rows are compressed, so
  // this runs after startup instead of delaying it.
  function collectAssets() {
    if (closed) return;
    transaction(() => {
      const live = new Set();
      const scan = (text) => {
        for (const [, hash] of text.matchAll(REF)) live.add(hash);
      };
      for (const { data } of q.rows.all()) scan(data);
      for (const { data } of db.prepare("SELECT data FROM edit_rows WHERE data IS NOT NULL").all())
        scan(inflateSync(data).toString());
      const del = db.prepare("DELETE FROM assets WHERE hash = ?");
      for (const { hash } of db.prepare("SELECT hash FROM assets").all())
        if (!live.has(hash)) {
          del.run(hash);
          assets.delete(hash);
        }
    });
  }
  const collector = setTimeout(() => {
    try {
      collectAssets();
    } catch {}
  }, 10000);
  collector.unref?.();
  const notify = () => events.emit("change");

  // Apply fn to the live workspace in one transaction. `scope` lists the resource IDs fn
  // may change, so large untouched files are not serialized again.
  function change(fn, history = true, scope) {
    let result;
    try {
      result = transaction(() => {
        const c = current();
        const value = fn(c.state);
        const { previous, next, changed } = save(c, scope);
        if (history) record(previous, next);
        return { value, changed };
      });
    } catch (e) {
      cache = null;
      throw e;
    }
    if (result.changed) notify();
    return result.value;
  }

  // Edit one file's viewer state without history, such as the selection.
  // fn must never add content or data URIs.
  function changeView(id, fn) {
    let changed;
    try {
      changed = transaction(() => {
        const c = current(),
          r = ensure(c.state.resources.find((x) => x.id === id), "Unknown file");
        fn(r);
        const text = serialize(r);
        if (text === c.texts.get(id)) return false;
        q.put.run(id, text);
        q.bump.run();
        c.texts.set(id, text);
        c.rev++;
        return true;
      });
    } catch (e) {
      cache = null;
      throw e;
    }
    if (changed) notify();
  }
  // Keep the viewer's page, selection and agent indicators when restoring a file's content.
  function restoreRow(stored, current) {
    if (stored === null || current === null) return stored;
    const next = JSON.parse(stored),
      now = JSON.parse(current);
    if (next.type !== "file") return stored;
    if (next.pages.some((p) => p.id === now.activePage && p.root)) next.activePage = now.activePage;
    const index = indexFile(next);
    const onPage = (id) => index.get(id)?.page.id === next.activePage;
    next.selection = (now.selection || []).filter(onPage);
    next.working = Object.fromEntries(
      Object.entries(now.working || {}).map(([k, ids]) => [k, ids.filter((id) => index.has(id))]),
    );
    return serialize(next);
  }
  // Undo or redo the latest edit for one file. Without a file, use the latest edit overall.
  function undo(redo = false, fileId) {
    try {
      transaction(() => {
        const files = new Set(
          db
            .prepare("SELECT id FROM resources WHERE json_extract(data, '$.type') = 'file'")
            .all()
            .map((r) => r.id),
        );
        const candidates = db
          .prepare(
            "SELECT e.id, group_concat(r.key, char(31)) AS keys FROM edits e JOIN edit_rows r ON r.edit = e.id WHERE e.undone = ? GROUP BY e.id ORDER BY e.id " +
              (redo ? "ASC" : "DESC"),
          )
          .all(Number(redo));
        const entry = ensure(
          candidates.find(({ keys }) => {
            const k = keys.split("\x1f");
            // Folder-only edits belong to every file's history.
            return !fileId || k.includes(fileId) || !k.some((key) => files.has(key));
          }),
          redo ? "Nothing to redo" : "Nothing to undo",
        );
        for (const key of entry.keys.split("\x1f"))
          ensure(
            !q.later.get(key, entry.id),
            "A later change to another file depends on this step. Undo that change first.",
          );
        for (const { key, data } of q.editRows.all(entry.id)) {
          const now = q.row.get(key)?.data ?? null,
            restored = restoreRow(decode(data, now), now);
          if (restored === null) q.drop.run(key);
          else q.put.run(key, restored);
          q.setEditRow.run(encode(now, restored), entry.id, key);
        }
        q.setUndone.run(Number(!redo), entry.id);
        q.bump.run();
        // Fix the open and active files from row kinds alone; load everything only if a file must be created.
        const m = q.meta.get(),
          { active, opened } = JSON.parse(m.data),
          rows = q.kinds.all(),
          view = {
            resources: rows.map((r) => ({ id: r.id, type: r.type, archived: !!r.archived })),
            active,
            opened,
          };
        restoreActive(view);
        if (view.resources.length > rows.length) {
          cache = null;
          const c = load();
          restoreActive(c.state);
          save(c);
        } else if (view.active !== active || String(view.opened) !== String(opened))
          q.setMeta.run(m.rev, JSON.stringify({ active: view.active, opened: view.opened }));
      });
    } finally {
      cache = null;
    }
    notify();
  }

  function waitForChange(rev, timeout = 25000, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(false);
      let timer, poll;
      const done = (value) => {
        clearTimeout(timer);
        clearInterval(poll);
        events.off("change", check);
        events.off("close", closed);
        signal?.removeEventListener("abort", closed);
        resolve(value);
      };
      const check = () => {
        if (q.rev.get().rev !== rev) done(true);
      };
      const closed = () => done(false);
      events.on("change", check);
      events.once("close", closed);
      signal?.addEventListener("abort", closed);
      // Another process can share this workspace, so also poll the revision.
      poll = setInterval(check, 250);
      timer = setTimeout(() => done(false), timeout);
      check();
    });
  }

  return {
    dir,
    // The live workspace for the latest revision. Treat it as read-only outside change().
    // Embedded images appear as carton-asset references; use asset() or unpack() to resolve them.
    read: () =>
      transaction(() => {
        const c = current();
        return { rev: c.rev, state: c.state };
      }, "DEFERRED"),
    revision: () => q.rev.get().rev,
    asset,
    unpack,
    // A detached copy of a value with every asset reference resolved to its data URI.
    inline: (value) => JSON.parse(unpack(JSON.stringify(value))),
    // Resource IDs whose cached object no longer matches its stored row. Empty unless a
    // reader mutated the live workspace.
    verify: () => {
      const c = current();
      return c.state.resources.filter((r) => serialize(r) !== c.texts.get(r.id)).map((r) => r.id);
    },
    collectAssets,
    change,
    changeView,
    undo,
    waitForChange,
    events,
    close: () => {
      closed = true;
      clearTimeout(collector);
      events.emit("close");
      db.close();
    },
  };
}
