<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.png" />
    <img src="docs/images/banner-dark.png" alt="Carton" width="760" />
  </picture>

  <p>
    <strong>The free, open-source, local-first alternative to Paper.design and Paper MCP.</strong><br />
    Completely vibe-coded. Obsessively optimized. Zero Carton subscriptions.
  </p>

  <p>
    <a href="https://github.com/fbal98/carton/actions/workflows/ci.yml"><img src="https://github.com/fbal98/carton/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B0B0B.svg" alt="License: MIT" /></a>
    <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Linux-5E594F.svg" alt="Platform: Linux" /></a>
    <a href="#quick-start"><img src="https://img.shields.io/badge/node-%3E%3D22.13-339933.svg" alt="Node.js >= 22.13" /></a>
    <a href="#paper-and-paper-mcp-compatibility"><img src="https://img.shields.io/badge/MCP-47%20tools-C2854C.svg" alt="MCP: 47 tools" /></a>
    <a href="https://github.com/fbal98/carton/issues"><img src="https://img.shields.io/github/issues/fbal98/carton?color=C2854C" alt="GitHub issues" /></a>
    <a href="https://github.com/fbal98/carton/stargazers"><img src="https://img.shields.io/github/stars/fbal98/carton?style=flat" alt="GitHub stars" /></a>
  </p>

  <p>
    <a href="#quick-start">Quick start</a> ·
    <a href="#connect-an-mcp-client">Connect Codex or Claude Code</a> ·
    <a href="docs/paper-mcp.md">Switch from Paper MCP</a> ·
    <a href="docs/carton-vs-paper.md">Carton vs. Paper</a> ·
    <a href="#workflows">Workflows</a> ·
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>
</div>

Carton is an MIT-licensed Linux design editor and MCP server for rapid UI prototyping with Codex, Claude Code, Cursor, and other MCP clients. You and your agent edit the same canvas using real HTML, CSS, and SVG. Your workspace lives in a local SQLite database, and agents can keep working with the editor closed.

I built Carton to replace Paper and Paper MCP for my own agent-driven design work. It does 100% of what I needed that workflow to do locally, from importing existing UI and making editable prototypes to checking layouts and exporting the results. Yes, the whole thing was vibe-coded. The agents wrote the design app. Now they have somewhere to put their designs.

![Carton’s Linux design editor showing desktop and mobile billing artboards, editable layers, and the design inspector](docs/images/carton-editor.png)

## Paper and Paper MCP compatibility

Carton exposes **47 MCP tools**, with **41 of 41 tool names** and their base input fields from the Paper MCP catalog snapshot shipped in this repo. Reuse prompts and skills from that toolset with Carton’s local workspace. The migration guide covers server names, file IDs, and which workflows carry over. [Paper MCP compatibility and migration guide](docs/paper-mcp.md)

| Carton MCP tool | What it does |
| --- | --- |
| `sync_boards` | Generate, update, lint, and export batches of artboards from HTML, CSS, and data on disk |
| `import_url` | Import a running web app across viewports and interaction states as editable layers |
| `import_component` | Bring local React, Next.js, or Storybook UI into editable artboards |
| `capture_element` | Capture an existing Chromium tab or element from the agent’s browser session |
| `update_vector_attributes` | Edit SVG geometry and paint in place while keeping layer IDs |
| `insert_image` | Use an image from disk without sending its bytes through the model |

## Faster prototyping at $0 in Carton fees

- **Fewer calls.** Fill an artboard with HTML in one call. Use `sync_boards` to build, lint, and export a whole set of screens from one manifest, including mobile, desktop, and Arabic RTL variants.
- **Less repeated work.** Sync rewrites only changed boards and reuses cached exports when their content matches. Screenshots render the requested artboard, and Chromium stays warm between renders.
- **Smaller tool payloads.** Pass HTML, CSS, and images by local path. Large edits return compact layer summaries, and inline screenshots support crops and have a size cap.

Carton charges $0 for the editor and MCP server. There’s no Carton account, hosted backend, or MCP call quota. Your coding agent or model provider may have its own fees. [Carton vs. Paper pricing and workflows](docs/carton-vs-paper.md)

## Quick start

### Requirements

Carton targets Linux and needs:

- Node.js 22.13 or newer and npm
- System Chromium or Google Chrome (used for rendering, linting, and imports)
- Fontconfig and FFmpeg
- Poppler (`pdftotext`) and the `sqlite3` CLI if you run the test suite
- Optional: system Electron (falls back to a dedicated Chromium `--app` window if Electron is absent)

### Install and run from source

```sh
git clone https://github.com/fbal98/carton.git
cd carton
npm ci
npm start
```

Install the user-local `carton` CLI shim (`~/.local/bin/carton`) and Linux `.desktop` entry:

```sh
npm run install:desktop
```

Run `npm run install:desktop` again if you move the checkout. You can override executable paths with `CARTON_ELECTRON` or `CARTON_CHROMIUM` when needed.

If you prefer running Carton in a regular browser tab or exposing its Streamable HTTP MCP endpoint over loopback:

```sh
node bin/carton.js serve
```

This prints the local editor URL (with the session bearer token in the URL fragment) and the `/mcp` HTTP endpoint. Set `CARTON_PORT` to pin a fixed port.

## Connect an MCP client

Open Carton and click **Connect MCP** in the top bar to copy a ready-to-paste stdio configuration. With `~/.local/bin` on your `PATH`, any MCP client can connect using:

```json
{
  "mcpServers": {
    "carton": {
      "type": "stdio",
      "command": "carton",
      "args": ["mcp"]
    }
  }
}
```

Use the command for your coding agent:

```sh
# Codex CLI
codex mcp add carton -- carton mcp

# Claude Code
claude mcp add carton -- carton mcp
```

Use the absolute path to the installed `carton` command if your client has a different `PATH`. This repository’s `.codex/config.toml` enables a subset of frequently used design, import, sync, and vector tools.

For Cursor, put the JSON above in your project’s `.cursor/mcp.json`. [Cursor MCP setup](https://cursor.com/docs/mcp)

When the editor is open, `carton mcp` relays calls to it so changes appear live on the canvas. When no editor is running, `carton mcp` operates directly on the SQLite workspace database, and the editor picks up the changes the next time it opens. Set `CARTON_HEADLESS=0` if you want calls to require a running editor window.

## Try the included example

The repo ships a synthetic two-board example under [`examples/pricing/`](examples/pricing/boards.json) (`styles.css`, `billing.html`, and `mobile-card.html`).

Once your MCP client is connected, ask your agent:

> Call `get_basic_info` to get the active `fileId`. Then call `sync_boards` with that `fileId` and `manifestPath` set to `/absolute/path/to/carton/examples/pricing/boards.json`. Show me the artboards and summarize any lint findings.

Carton will resolve the shared stylesheet and CSS custom properties, create the **Billing · Desktop** and **Billing · Mobile** artboards, run Chromium layout and contrast checks on both viewports, and export PNGs plus a combined PDF.

## Workflows

### Design a UI with an agent

Start a session with an agent connected to Carton and ask for a screen, for example: "Create a settings screen on the current canvas, draw an editable SVG icon for each section, and show me the result."

- `create_artboard` accepts `html` directly so a screen can be built in one call, or `htmlPath` for larger markup on disk.
- `write_html` and `create_artboard` accept `<style>` blocks, `class` attributes, and shared stylesheets (`css` or `cssPath`). Carton resolves specificity, `!important`, and `@media` at the board's width and stores inline styles so the canvas, exports, and `get_jsx` match. `:root` custom properties are copied where used. Pseudo-classes such as `:hover`, pseudo-elements, and `@keyframes` are reported in `warnings`. `dir` and `lang` attributes are preserved on layers and in `get_jsx`.
- Local images work via `src="file:///abs/path.png"` or `insert_image`, keeping raw image bytes out of the model context.
- `update_vector_attributes` edits SVG shapes in place without replacing their layer ID (for example `{"stroke":"#237960","d":"M2 12L8 18L22 3"}`).
- `get_screenshot` caps inline images near 1.15 megapixels. Pass `region` to crop a specific area, use `output: "file"` to save a PNG, or call `export` for larger renders.
- Call `finish_working_on_nodes` when done to clear the editing indicator on the canvas.

### Sync boards from a manifest

`sync_boards` builds or updates an entire page from a JSON manifest listing shared stylesheets, HTML templates, and board definitions. Templates support `{{data}}`, `{{#lists}}`, and `{{> partials}}`. Board variants can expand over locales, states, and viewports, such as `"expand": {"locale": ["en", "ar"], "state": ["full", "empty"]}`, and Arabic or other RTL locales automatically set `dir="rtl"`.

```json
{
  "css": ["styles.css"],
  "boards": [
    { "name": "Welcome", "width": 390, "height": 844, "template": "screen.html" }
  ]
}
```

- Only boards whose source changed are rewritten. Unchanged chains of `layer-name` attributes keep their layer IDs so comment threads stay pinned (a thread on a removed layer moves to the nearest kept ancestor).
- Boards edited manually on the canvas since their last sync are reported as `conflict` and skipped unless `onConflict` is `overwrite` or `fork`. One undo reverts a full sync.
- Changed boards are linted in Chromium at their own viewport for clipped or overflowing text, layers extending past the board edge, overlapping text, WCAG contrast, and RTL issues. Full findings go to `lint.json`, and inline crops cover only flagged regions.
- Exports write one PNG per board (3x up to 600px wide, otherwise 2x) and one combined PDF, cached by board content.

### Import a component from source

Call `import_component` with an absolute `componentPath`, or with `projectDir` plus a relative path. The source project must live on the same machine with its dependencies installed.

```json
{
  "projectDir": "/work/shop",
  "componentPath": "src/components/PricingCard.tsx",
  "props": { "plan": "Pro" },
  "viewports": [{ "width": 1440, "height": 900 }, { "width": 390, "height": 844 }]
}
```

- React and Vite: uses the project's Vite config and CSS imports. Pass `exportName`, `wrapperPath` (a default-exported provider), or `styles` for isolated mounts.
- Storybook: loads a matching story from a local `storybook-static` build or a sibling `.stories` module, with `story` selecting a variant.
- Next.js: derives App Router or Pages Router routes from filenames and serves them in a temporary copy. Pass `route` for dynamic paths (such as `/products/42`) and a CSS `selector` to isolate one component inside a page layout.

### Import a running web app

Call `import_url` with any URL to capture a 1440x900 viewport into the active page, or pass `selector`, `readySelector`, `viewports`, and multi-state `states` with browser `steps` (`click`, `fill`, `press`, `select`, `check`, `hover`, `waitFor`, `wait`, `goto`, `scroll`, `evaluate`). You can also pass Playwright `storageState`, `cookies`, `headers`, `locale`, `timezoneId`, and `colorScheme`.

```json
{
  "url": "http://localhost:3000/menu",
  "name": "Menu",
  "storageState": "/work/shop/.auth/guest.json",
  "viewports": [{ "width": 390, "height": 844 }],
  "states": [
    { "name": "Browsing" },
    {
      "name": "Cart open",
      "steps": [
        { "action": "click", "selector": "text=Add to cart" },
        { "action": "click", "selector": "role=button[name=\"Cart\"]" }
      ]
    }
  ]
}
```

You can also trigger this from the desktop UI via **Import URL**. Carton embeds available images and web fonts, converts form values to static layers, falls back to image layers for `<canvas>`, `<video>`, `<iframe>`, or unsupported SVG features, and reports the sampled pixel difference between the source page and the imported artboard. One undo removes the entire import.

### Capture from an open browser or Playwright

When an agent already controls Chromium on a DevTools port, call `capture_element` with `debugPort`, a CSS `selector`, and optional `targetId` or `targetUrl`. Carton leaves the tab open in its current state.

From the terminal:

```sh
carton capture --cdp 9222 --url /checkout --selector main
```

From a Playwright script or test:

```js
import { captureToCarton } from "/path/to/carton/src/capture.js";

await page.getByRole("button", { name: "Checkout" }).click();
await captureToCarton(page, { fileId, pageId, name: "Checkout · Mobile", selector: "main" });
```

### Use the desktop editor

Open **Carton** from your applications menu or run `carton app`.

- Drag layers on the canvas to move them, and drag the bottom-right handle to resize.
- Shortcuts: `V` select, `H` pan, `A` artboard, `R` rectangle, `T` text, `P` pen path (`Enter` finishes a path), `1` fit page.
- Scroll to pan and hold `Ctrl` while scrolling to zoom around the cursor.
- Drag rows in Layers to reorder, or hold `Shift` on drop to nest a layer.
- Double-click a page name to rename or reorder it. Use the workspace menu to create, move, rename, archive, and restore files and folders.
- The Design inspector includes three procedural shader effects powered by [`@paper-design/shaders`](https://github.com/paper-design/shaders) (`@paper-design/shaders-react` in JSX output).

## Storage and security

- Workspaces are stored in `$XDG_DATA_HOME/carton/workspace.sqlite` (default `~/.local/share/carton/workspace.sqlite`), with exports written to the adjacent `exports/` folder. Set `CARTON_HOME` on both the editor and CLI to isolate a separate workspace.
- SQLite transactions serialize concurrent edits between the editor and MCP clients. Carton keeps 50 diff-based undo steps across restarts and deduplicates stored images and fonts by SHA-256 (`carton-asset:<sha256>`).
- Connect only MCP clients you trust, and use `import_component` only on trusted local projects because it runs project code. Review imported URLs and exports before sharing them. See [`SECURITY.md`](SECURITY.md) for reporting vulnerabilities and redaction details.

## Contributing

Bug reports, Linux packaging fixes, editor improvements, and MCP tests are all welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup instructions, project layout, and pull request guidelines. Participation is governed by the [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## License

Carton is released under the [MIT License](LICENSE).
