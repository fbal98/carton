# Contributing to Carton

Contributions are welcome, from bug fixes and Linux packaging improvements to new editor controls, MCP tools, and test coverage.

## Requirements

- Linux with Node.js 22.13 or newer and npm
- Chromium or Google Chrome (for headless rendering, linting, and URL/component import)
- Fontconfig and FFmpeg
- Poppler (`pdftotext`) and the `sqlite3` CLI for the test suite
- Optional: system Electron if you want the Electron desktop shell instead of a Chromium app window

## Local setup

```sh
git clone https://github.com/fbal98/carton.git
cd carton
npm ci
npm test
```

Run the editor from your checkout:

```sh
npm start
```

To keep test workspaces separate from your daily Carton database, set `CARTON_HOME`:

```sh
CARTON_HOME=/tmp/carton-dev npm start
```

## Project layout

- `bin/`: CLI entry point (`carton.js`) and desktop launcher installer (`install-desktop.js`)
- `src/`: Document model, SQLite store, MCP protocol and tool engine, HTML/CSS import, board manifest sync, visual linting, and rendering
- `ui/`: Browser-based editor UI (`index.html`, `app.js`, `app.css`, `shaders.js`)
- `test/`: Automated tests run with `node --test`
- `examples/`: Synthetic sample manifests for trying workflows locally
- `docs/`: Paper MCP compatibility, migration, and comparison guides
- `assets/`: App icon

## Running tests

Run the full suite:

```sh
npm test
```

Run a single test file while iterating:

```sh
node --test test/store.test.js
```

## Making changes

- Keep pull requests focused on one change or fix.
- Add or update tests in `test/` for behavior changes and bug fixes.
- If you add or change an MCP tool, keep compatibility with the base Paper MCP schema in `src/catalog.json` intact (`test/parity.test.js` checks this).
- If you change the editor UI, include a screenshot in your pull request description.
- Never commit local workspaces (`*.sqlite*`), captures from signed-in pages, or `.env` files.

## Reporting issues

Open an issue on GitHub with your Linux distro, Node.js version, browser or Electron setup, and minimal steps to reproduce. Before uploading logs or screenshots, remove any `carton serve` bearer token URLs and redact private workspace content.
