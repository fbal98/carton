import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = fileURLToPath(new URL("../", import.meta.url));
const local = join(homedir(), ".local");
const bin = join(local, "bin", "carton");
const apps = join(
  process.env.XDG_DATA_HOME || join(local, "share"),
  "applications",
);
const icons = join(
  process.env.XDG_DATA_HOME || join(local, "share"),
  "icons",
  "hicolor",
  "256x256",
  "apps",
);
await Promise.all([
  mkdir(join(local, "bin"), { recursive: true }),
  mkdir(apps, { recursive: true }),
  mkdir(icons, { recursive: true }),
]);
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const desktopQuote = (s) =>
  '"' + s.replace(/(["\\$\x60])/g, "\\$1").replaceAll("%", "%%") + '"';
const marker = "# Installed by carton-design";
async function owned(path, data) {
  let old;
  try {
    old = await readFile(path, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (old !== undefined && !old.includes(marker))
    throw new Error("A different launcher already exists: " + path);
  await writeFile(path, data);
}
await owned(
  bin,
  "#!/bin/sh\n" +
    marker +
    "\nexec " +
    quote(process.execPath) +
    " " +
    quote(join(root, "bin/carton.js")) +
    ' "$@"\n',
);
await chmod(bin, 0o755);
await sharp(join(root, "assets/icon.svg"))
  .resize(256, 256)
  .png()
  .toFile(join(icons, "carton-design.png"));
const desktop = join(apps, "carton-design.desktop");
await owned(
  desktop,
  "[Desktop Entry]\n" +
    marker +
    "\nType=Application\nName=Carton\nComment=Visual design editor\nExec=" +
    desktopQuote(bin) +
    " app\nIcon=carton-design\nTerminal=false\nCategories=Graphics;2DGraphics;VectorGraphics;\nStartupNotify=true\n",
);
console.log(bin + "\n" + desktop);
