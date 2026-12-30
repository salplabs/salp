# Developer docs

For people who work on Salp itself. If you make add-ons, read <https://salp.app/docs>.

| Start here | |
| --- | --- |
| [Contributing](../CONTRIBUTING.md) | Set up, run and test Salp |
| [Architecture](architecture.md) | How the parts fit together, and the rules between them |
| [Web deployment](web-deployment.md) | Preview and deploy the site, browser IDE and phone page |
| [Open work](open-work.md) | Known gaps and ideas |

| The app | |
| --- | --- |
| [App development](ide.md) | Add commands, panels, settings and studios |
| [Solid rules](solid-frontend.md) | State, components and styling |
| [UI performance plan](ui-performance.md) | Speed targets for the interface, and the steps to get there |
| [Language server](lsp.md) | Editor features, completion and speed |
| [CLI and IDE backend performance](backend-performance.md) | Source snapshots, cache lifetimes, measurement and size checks |
| [Workspace performance](workspace-performance.md) | Native project reads, snapshots and file changes |
| [Lint performance](uncached-lint.md) | Compare uncached and cached checks |
| [Language server performance](lsp-performance.md) | Revision storage, cache inventory and local measurements |
| [Salp Agent](agent.md) | Drafts, tools and testing |
| [Browser host](browser-host.md) | Run Salp's WebAssembly in another web page |

| Bedrock data | |
| --- | --- |
| [Data policy](catalog-policy.md) | What Salp bundles, where it stores files, how to update for a new Minecraft version |
| [Schema keywords](schema-extensions.md) | The `x-salp-*` keywords |
| [Lightning cache](lightning-cache.md) | Which values Salp indexes from each file |
| [PackSpider](pack-spider.md) | Which files belong to a feature |
| [Command arguments](mcfunction-language.md) | Selectors, block states and project names in commands |
| [Material files](material-files.md) | What we know about `.material` files |

| Releases | |
| --- | --- |
| [CLI releases](cli-release.md) | Platforms and the release checklist |
| [VS Code releases](vscode-release.md) | Native preview packages and registry checklist |
| [Desktop updates](desktop-updates.md) | Channels, signing and downgrades |
| [License notices](bundled-notices.md) | How notices get into the desktop app |
| [CI exports](export-previews.md) | Why `salp ci` works the way it does |
