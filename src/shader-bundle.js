import { build } from "esbuild";
import { fileURLToPath } from "node:url";
let compiled;
export function shaderBundle() {
  compiled ??= build({
    entryPoints: [fileURLToPath(new URL("../ui/shaders.js", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "CartonShaders",
    minify: true,
  }).then((r) => r.outputFiles[0].text);
  return compiled;
}
