import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import sharp from "sharp";
import { ensure } from "./document.js";

// Read a local image as a data URI. Formats a browser cannot show are converted to PNG.
export async function localImage(path) {
  ensure(isAbsolute(path), "An absolute image path is required");
  const stat = statSync(path);
  ensure(
    stat.isFile() && stat.size <= 25 * 1024 * 1024,
    "Local image exceeds 25 MB or is not a file",
  );
  const bytes = readFileSync(path);
  const image = sharp(bytes, { limitInputPixels: 40000000 });
  const { format, width, height } = await image.metadata();
  ensure(
    ["jpeg", "png", "webp", "avif", "heif", "gif", "tiff", "svg"].includes(format),
    "Unsupported local image",
  );
  const original = ["jpeg", "png", "webp", "gif"].includes(format);
  const data = original ? bytes : await image.png().toBuffer();
  return {
    src:
      "data:image/" +
      (original ? format : "png") +
      ";base64," +
      data.toString("base64"),
    width,
    height,
  };
}
// Inline paper-asset:// and file:// image references from the Carton host.
export async function embedAssets(source) {
  const matches = [
    ...new Set([
      ...(source.match(/paper-asset:\/\/[^\s"'<>)]*/g) || []),
      // file:// only where an image is expected, not in text.
      ...(source.match(/(?<=(?:src=["']|url\(["']?))file:\/\/[^\s"'<>)]*/g) || []),
    ]),
  ];
  for (const url of matches) {
    const u = new URL(url);
    ensure(
      !u.hostname || u.hostname === "localhost",
      "Use an absolute local image path",
    );
    const { src } = await localImage(decodeURIComponent(u.pathname));
    source = source.replaceAll(url, src);
  }
  return source;
}
