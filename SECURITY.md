# Security Policy

## Supported versions

Security fixes are accepted against the latest stable Salp release line.

## Trust model

Extensions come from the registry (`https://extensions.salp.app`, packages in `@salplabs/extensions` on npm, maintained in `salplabs/extensions`) or from a project's `salp/extensions/<id>/` folder.

### Execution boundaries

- **WebAssembly hooks and languages** run in a WebAssembly sandbox on every platform (no OS imports, memory limits, and time limits on desktop and CLI).
- **JavaScript/TypeScript hooks, check rules, generators and Dash plugins** run in a QuickJS sandbox on desktop and in the CLI (no OS or Node APIs, memory limit). In the web app they run without a sandbox and are blocked for projects from others until the user explicitly allows them.
- **App UI extensions (`extension.js`)** are not sandboxed. They have full access to Salp, including project files, and on desktop to everything Salp can access.

### Registry integrity and user consent

- Every release in `salplabs/extensions` is reviewed before merging, and every download from npm is verified against the SHA-512 hash in the catalog and its `manifest.json` ID and version.
- On the first install ever, the app shows a notice that extensions can run code, every release is reviewed, and users should install only what they need.
- Installing an extension yourself allows it. Opening a project from someone else shows one dialog listing what it brings; until answered, extension UI stays off and, in the web app, JavaScript hooks, generator scripts and Dash plugins do not run.
- Trust answers are stored per project folder in the computer's store (keyed by `salp/.local/project-id`), not in committed project files. The app asks again if a project adds a new extension or replaces a registry extension with a local copy under `salp/extensions/<id>/`.
- Downloads made by the CLI (`salp extension install`, `salp build`, `dev`, `check`, `export`, `ci`, `mcp`) never allow UI extensions.

Install only extensions you need, and review project-local extensions under `salp/extensions/` before allowing them.

## Reporting a vulnerability

Please report security issues privately by opening a GitHub Security Advisory
for this repository (or by contacting the maintainers if advisories are
unavailable). Include:

1. A clear description of the issue and impact
2. Steps to reproduce or a proof of concept
3. Affected versions / commit SHAs when known

We will acknowledge reports as quickly as practical and coordinate disclosure
after a fix is available.
