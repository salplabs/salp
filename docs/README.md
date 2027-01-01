# Developer docs

For people who work on Salp itself. If you make add-ons, read <https://salp.app/docs>.

| Start here                          |                                                         |
| ----------------------------------- | ------------------------------------------------------- |
| [Contributing](../CONTRIBUTING.md)  | Set up, run and test Salp                               |
| [Architecture](architecture.md)     | How the parts fit together, and the rules between them  |
| [Web deployment](web-deployment.md) | Preview and deploy the site, browser IDE and phone page |
| [Open work](open-work.md)           | Known gaps and ideas                                    |

| The app                                                   |                                                            |
| --------------------------------------------------------- | ---------------------------------------------------------- |
| [App development](ide.md)                                 | Add commands, panels, settings and studios                 |
| [Solid rules](solid-frontend.md)                          | State, components and styling                              |
| [UI performance](ui-performance.md)                       | Speed goals for the interface, rules and how to measure    |
| [Language server](lsp.md)                                 | Editor features, completion and speed                      |
| [CLI and IDE backend performance](backend-performance.md) | Goals, what stays in memory, how to measure speed and size |
| [Salp Agent](agent.md)                                    | Drafts, tools and testing                                  |
| [Browser host](browser-host.md)                           | Run Salp's WebAssembly in another web page                 |

| Our own engines                            |                           |
| ------------------------------------------ | ------------------------- |
| [Pegea](../packages/pegea/README.md)       | The text editor           |
| [Catena](../packages/catena/README.md)     | The canvas for graphs     |
| [Pyrosome](../packages/pyrosome/README.md) | The 3D renderer           |
| [Crates](../crates/README.md)              | What each Rust crate does |

| Data                                                                                  |                                                                                     |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`salplabs/data`](https://github.com/salplabs/data)                                   | The data itself, and how to change it                                               |
| [Data policy](catalog-policy.md)                                                      | What Salp bundles, where it stores files, how to update for a new Minecraft version |
| [Schema keywords](https://github.com/salplabs/data/blob/main/docs/schema-keywords.md) | The `x-salp-*` keywords, in the data repository                                     |
| [Lightning cache](lightning-cache.md)                                                 | Which values Salp indexes from each file                                            |
| [PackSpider](pack-spider.md)                                                          | Which files belong to a feature                                                     |
| [Command arguments](mcfunction-language.md)                                           | Selectors, block states and project names in commands                               |
| [Material files](material-files.md)                                                   | What we know about `.material` files                                                |

| Releases                              |                                                |
| ------------------------------------- | ---------------------------------------------- |
| [CLI releases](cli-release.md)        | Platforms and the release checklist            |
| [VS Code releases](vscode-release.md) | Native preview packages and registry checklist |
| [Desktop updates](desktop-updates.md) | Channels, signing and downgrades               |
| [License notices](bundled-notices.md) | How notices get into the desktop app           |
| [CI exports](export-previews.md)      | Why `salp ci` works the way it does            |
