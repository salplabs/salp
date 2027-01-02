# License notices

The desktop app shows the licenses of everything it contains in **Help → About Salp → Licenses & notices**. This works offline.

`pnpm build:desktop` collects them from the web packages, Rust crates, icons and the agent host. The build fails if a license text is missing. The notices of [Salp's data](https://github.com/salplabs/data), `LICENSE`, `LICENSE.bridge-core` and `LICENSE-DOCS`, also lie beside the data file in every package, with `bedrock-` in front. Name, publisher and contact address come from `publication.json`.

Node.js, Claude Code and Codex aren't listed, because users install them on their own.

| Variable | Use |
| --- | --- |
| `GITHUB_TOKEN` | Avoid GitHub's rate limit on the first build |
| `SALP_LICENSES_OFFLINE=1` | Only use texts that were downloaded before |
| `SALP_LICENSES_CACHE` | Where downloaded texts are kept. Worktrees share `target/legal/cache` in the main checkout by default. |

To check a finished macOS app:

```sh
node apps/desktop/scripts/audit-notices.mjs --app '/path/to/Salp IDE.app' --report /path/to/report.json
```
