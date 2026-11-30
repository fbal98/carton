# Security policy

## Reporting a vulnerability

If you find a security issue in Carton, report it privately through [GitHub Security Advisories](https://github.com/fbal98/carton/security/advisories/new) instead of opening a public issue. Include reproduction steps and affected versions if you have them.

## Local security model

Carton runs locally on your machine, and several workflows interact directly with local files, browsers, and project code:

- **Trusted MCP clients only.** Any client connected to `carton mcp` or `carton serve` can read and modify your Carton workspace and pass local file paths to import tools.
- **Trusted source projects only.** `import_component` loads a local project's preview setup (Vite, Storybook, or Next.js) and executes project code on your machine.
- **Bearer token handling.** `carton serve` listens on loopback (`127.0.0.1`) and prints an editor URL whose hash fragment holds the bearer token for that server session. Do not paste that URL into public issues, logs, or screenshots.
- **Captured pages and exports.** `import_url`, `capture_element`, and `carton capture` can save visible form values, images, and authenticated content into your workspace database (`workspace.sqlite`) and `exports/` folder. Review artboards and redact sensitive captures before sharing them or attaching files to bug reports.
