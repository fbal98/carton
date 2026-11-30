import {
  mkdirSync,
  readdirSync,
  writeFileSync,
  renameSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export function announce(dir, url, token) {
  const root = join(dir, "sessions");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const id = Date.now() + "-" + randomUUID(),
    file = join(root, id + ".json"),
    tmp = join(root, id + ".tmp");
  writeFileSync(tmp, JSON.stringify({ url, token }), {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, file);
  return () => {
    try {
      unlinkSync(file);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  };
}
export async function relay(dir, session, name, args) {
  const root = join(dir, "sessions");
  let entries;
  try {
    entries = readdirSync(root)
      .filter((p) => p.endsWith(".json"))
      .sort()
      .reverse();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    entries = [];
  }
  for (const entry of entries) {
    let info;
    try {
      info = JSON.parse(readFileSync(join(root, entry), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) continue;
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer " + info.token,
    };
    // Only retry connection refusal, before the editor could have received the request.
    let response;
    try {
      response = await fetch(info.url + "/api/relay", {
        method: "POST",
        headers,
        body: JSON.stringify({ name, args, session }),
      });
    } catch (e) {
      if (e.cause?.code === "ECONNREFUSED") continue;
      throw e;
    }
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || "Carton editor error");
    return value;
  }
  throw desktopClosed();
}
// No editor answered: no session file, or every listed editor refused the connection before
// receiving the request. Callers may then work on the store directly. Any other failure may
// have reached a live editor and is thrown as is.
export const DESKTOP_CLOSED = "CARTON_DESKTOP_CLOSED";
function desktopClosed() {
  const e = new Error("Carton Desktop is closed. Open Carton to work with a document.");
  e.code = DESKTOP_CLOSED;
  return e;
}
