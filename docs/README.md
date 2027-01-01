# Developer docs

Docs for developing Salp. For add-on authors, see <https://salp.app/docs>.

| General | |
| --- | --- |
| [Contributing](../CONTRIBUTING.md) | Setup, commands and checks |
| [Architecture](architecture.md) | Crate boundaries, language sessions, builds |
| [Crates](../crates/README.md) | Contents of each crate |
| [Open work](open-work.md) | Known gaps |

| App | |
| --- | --- |
| [App development](ide.md) | Extension points, editors, Minecraft connection |
| [Solid rules](solid-frontend.md) | State, components and styling |
| [UI performance](ui-performance.md) | Goals, benchmarks and rules |
| [Backend performance](backend-performance.md) | Goals, memory, benchmarks and size limits |
| [Language server](lsp.md) | Messages and editor integration |
| [Salp Agent](agent.md) | Drafts and tools |
| [Browser host](browser-host.md) | Salp's WebAssembly in other web pages |

| Engines | |
| --- | --- |
| [Pegea](../packages/pegea/README.md) | Text editor |
| [Catena](../packages/catena/README.md) | Graph canvas |
| [Pyrosome](../packages/pyrosome/README.md) | 3D renderer |

| Data | |
| --- | --- |
| [`salplabs/data`](https://github.com/salplabs/data) | Schemas, commands and other data |
| [Data policy](catalog-policy.md) | Licenses, storage folders, updates for new Minecraft versions |
| [Schema keywords](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md) | The `x-salp-*` keywords |
| [Lightning cache](lightning-cache.md) | Indexed values per file type |
| [PackSpider](pack-spider.md) | Files that belong to a feature |
| [Command arguments](mcfunction-language.md) | Selectors, block states and project names |
| [Material files](material-files.md) | The `.material` format |

| Releases | |
| --- | --- |
| [CLI releases](cli-release.md) | Platforms, release steps and setup |
| [Web deployment](web-deployment.md) | Site, browser IDE and phone page |
| [VS Code releases](vscode-release.md) | Extension packages and registries |
| [Desktop updates](desktop-updates.md) | Channels and signing |
| [License notices](bundled-notices.md) | Notices in the desktop app |
| [CI exports](export-previews.md) | Design of `salp ci` and preview comments |
