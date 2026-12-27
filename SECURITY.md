# Security Policy

## Supported versions

Security fixes are accepted against the latest stable Salp release line.

## Trust model

Salp plugins are deterministic **JavaScript/TypeScript** scripts or **WebAssembly**
modules running inside the Salp process. They are not an operating-system security sandbox; treat plugin code
and its local project inputs as trusted.

Treat every custom and remote plugin as trusted code:

- Prefer local `salp/extensions/` copies you have reviewed.
- Do not load untrusted third-party plugins into production build pipelines.

## Reporting a vulnerability

Please report security issues privately by opening a GitHub Security Advisory
for this repository (or by contacting the maintainers if advisories are
unavailable). Include:

1. A clear description of the issue and impact
2. Steps to reproduce or a proof of concept
3. Affected versions / commit SHAs when known

We will acknowledge reports as quickly as practical and coordinate disclosure
after a fix is available.
