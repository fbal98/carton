# Switch from Paper MCP to Carton on Linux

Carton is a free, MIT-licensed Paper MCP alternative for coding agents. It exposes **41 of 41 tools from the Paper MCP catalog snapshot in this repo**, plus six Carton tools for batch prototyping, import, and editing. The editor and MCP server share a SQLite workspace on your machine. With the editor closed, the server can still read, edit, render, and export that workspace.

## Connect Codex, Claude Code, or Cursor

Install Carton from source and run `npm run install:desktop` to create the `carton` command in `~/.local/bin`. [Linux setup](../README.md#quick-start)

With `carton` on your `PATH`, use the command for your client:

```sh
# Codex CLI
codex mcp add carton -- carton mcp

# Claude Code
claude mcp add carton -- carton mcp
```

For Cursor and other stdio MCP clients, set the command to `carton` and the arguments to `["mcp"]`. Use the absolute path to the launcher if your client has its own `PATH`. For Cursor, put the config in `.cursor/mcp.json`. [JSON configuration](../README.md#connect-an-mcp-client)

## Reuse an existing Paper MCP prompt or skill

1. Point Paper-specific instructions to the `carton` server. If a skill uses server-prefixed tool names or a client allowlist, update the server prefix or allowlist too.
2. Call `get_basic_info` to get the active Carton `fileId`, `pageId`, and artboards. Use Carton IDs in subsequent calls. For a design you already have in Paper, bring over its HTML, CSS, or SVG with `write_html`, or import the running web UI with `import_url`.
3. Ask your agent to run a familiar task. For example, have it use `create_artboard` to make a 390 × 844 screen, fill it with editable HTML and SVG, and use `get_screenshot` to inspect it. Pass `html` directly to `create_artboard` to create and fill it in one call.
4. Open Carton to see the same document or keep working headlessly. Try the included two-board example to see batch generation, linting, and export in one call. [Example prompt](../README.md#try-the-included-example)

## What the 41-tool compatibility claim covers

The catalog includes file and folder management, pages, artboards, layer inspection and editing, CSS tokens, comments, screenshots, JSX, and PNG and PDF exports. Carton’s integration test checks that every tool in the snapshot is exposed over MCP, that its base input fields match, and that Carton adds no new required arguments to those tools. Some tools accept extra optional fields, including shared CSS for `write_html` and a crop region for `get_screenshot`. [Catalog snapshot](../src/catalog.json) · [Compatibility test](../test/parity.test.js)

Carton uses its own file, page, and layer IDs. For existing Paper team files and comment history, continue to use Paper. Carton’s headless mode runs against the local Carton workspace. [Carton vs. Paper](carton-vs-paper.md)

## Six additional Carton MCP tools

| Tool | Use it to |
| --- | --- |
| `sync_boards` | Build, lint, and export multiple artboards from templates, shared CSS, and data in one call |
| `import_url` | Capture localhost or a remote site at several viewports and interaction states |
| `import_component` | Render React, Next.js, or Storybook UI from a local project into editable layers |
| `capture_element` | Bring an existing Chromium tab or element into the canvas, including its current state |
| `insert_image` | Create an image layer from a file on disk |
| `update_vector_attributes` | Change SVG path geometry or paint while preserving layer IDs |

Try batch manifests, component imports, and browser capture. [Workflow examples](../README.md#workflows)
