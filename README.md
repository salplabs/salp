<p>
  <a href="https://salp.app">
    <img src="docs/images/readme/hero.webp" width="100%" alt="Salp: Turn ideas into add-ons, anywhere. The free studio for Minecraft Bedrock add-ons. One engine for the desktop and web app, the CLI, VS Code and CI.">
  </a>
</p>

# Salp

An IDE for Minecraft Bedrock add-ons: completions and live errors while you type, builds on every save, and the same checks in the app, your terminal and CI.\
**Free, open source, and no account needed.**

[**Download the app**](https://salp.app/download) ·
[Open it in your browser](https://edit.salp.app) ·
[Docs](https://salp.app/docs/getting-started/introduction) ·
[Guides](https://salp.app/guides)

> [!WARNING]
> Salp is in **alpha**. Expect bugs and breaking changes, and keep your projects in Git or backed up.

![A script open in Salp, with suggestions from Minecraft's Script API, and the mistakes Salp found in a function, a script and an item listed below](docs/images/readme/app-script.webp)

## One engine, wherever you build

<p>
  <img src="apps/site/public/engine.svg" width="100%" alt="The Salp engine runs in the web app as WebAssembly, in the desktop app natively, in the CLI and in CI. Behavior packs, resource packs, skin packs and worlds go in. Loaders, transformers and finalizers build them, and a profile decides the mode, targets, label and exports. Out come builds in Minecraft, on a Dedicated Server or on a phone, and .mcaddon, .mcpack, .mcworld and .mctemplate files.">
</p>

The web app doesn't send your project to a build server, and the CLI isn't a cut-down version of the app. They all run the same Rust code, so a project builds the same and gets the same checks in each. [How Salp works](https://salp.app/docs/getting-started/how-salp-works) walks through the diagram.

|                 | How to get it                                                                    | Best for                                                 |
| --------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **Desktop app** | [Download an installer](https://salp.app/download)                               | Daily work and testing in Minecraft                      |
| **Web app**     | [Open it](https://edit.salp.app), nothing to install                             | Trying Salp and quick edits                              |
| **CLI**         | [Install it](https://salp.app/docs/getting-started/installation#install-the-cli) | Your own editor and scripts                              |
| **CI**          | [Add the GitHub Action](https://salp.app/docs/cli/ci), or run `salp ci` anywhere | Minecraft downloads in one updating pull request comment |
| **VS Code**     | [Get the extension](https://salp.app/download#vscode)                            | Building and playtesting in VS Code                      |

## Quick start

In the app, open the **Library** and choose **New project**. With the CLI:

```sh
salp create my-addon --non-interactive
cd my-addon
salp check --fix   # find problems and apply safe fixes
salp dev           # build into Minecraft on every save, stop with Ctrl+C
salp export        # package an .mcaddon in target/
```

Open the `.mcaddon` file to import it into Minecraft, then activate its packs in a world. [Your first project](https://salp.app/docs/getting-started/first-project) explains each step.

## Tooling that knows Bedrock

- **A language server for the whole add-on.** Completions, hovers, rename and live errors for JSON, Molang, commands, translations and the Script API. It indexes your project too, so it knows your own identifiers as well as the vanilla ones.
- **The same checks everywhere.** The squiggle in your editor, the line in `salp check` and the annotation on your pull request share one [rule id](https://salp.app/docs/checks/overview).
- **Incremental builds.** Salp tracks what each file depends on and rebuilds only what a save affects.
- **Any editor.** Use the app, or point an editor with LSP support at `salp lsp`. The [VS Code extension](apps/vscode) lives in this repository.

### Write less JSON

Need an item for every gem? Return them all from one [generator](https://salp.app/docs/scripting/generators), in TypeScript or JavaScript:

```ts
// BP/items/gems.gen.ts
import { Collection } from '@salp/generator-scripts'

const files = new Collection()

for (const gem of ['ruby', 'sapphire', 'emerald', 'topaz']) {
  files.add(`./${gem}.json`, {
    format_version: '1.21.40',
    'minecraft:item': {
      description: { identifier: `ember:${gem}` },
      components: { 'minecraft:icon': gem }
    }
  })
}

export default files
```

Or share components between files with [transformers](https://salp.app/docs/scripting/transformers). A comment such as `/** @extend(./templates/hostile.json) */` at the top of a mob is enough.

## A pipeline you can extend

1. **Loaders** read your sources. They bundle TypeScript, unpack Blockbench projects and run [generators](https://salp.app/docs/scripting/generators).
2. **Transformers** reshape files, for example to [share components](https://salp.app/docs/scripting/transformers) between mobs.
3. **Finalizers** see the finished pack and write the files that describe it, such as `contents.json`.

Each stage takes [your own hooks](https://salp.app/docs/extensions/build-hooks) in TypeScript, or in Rust where you need it.

### A profile for every kind of build

`dev` builds into Minecraft, `server` into a Dedicated Server, `device` for your phone, `release` for the world and `ci` for reviewers. Add your own in a few lines:

```json
"beta": {
  "extends": "release",
  "channel": "beta",
  "label": "beta",
  "export": [
    { "format": "mcaddon" },
    { "format": "mcworld", "world": "worlds/lobby" }
  ]
}
```

Now `salp export --profile beta` makes an add-on and a ready-to-play world, both labeled "beta". The add-on installs beside your release instead of replacing it, and each new beta updates the last. [Profiles and targets](https://salp.app/docs/configuration/profiles-and-targets) has the rest.

## From save to game

- **Build on save.** The desktop app and `salp dev` build into Minecraft whenever you save.
- **Test on every device.** Run the built-in [Bedrock Dedicated Server](https://salp.app/docs/app/dedicated-server), and phones, tablets and consoles on your network can join.
- **Play your pull requests.** New standalone projects include two [GitHub workflows](https://salp.app/guides/pull-request-previews). They check each pull request and update one comment with Minecraft downloads, QR codes for phones and a link to compare changed assets. Run `salp ci init` to add both to an existing project.
- **Build with an agent.** [Salp Agent](https://salp.app/docs/app/agent) (preview, desktop only) gives Claude Code or Codex Salp's own tools. Its changes stay in a draft until you keep them.

Salp works with ordinary behavior and resource packs, including [bridge. projects](https://salp.app/docs/configuration/bridge-projects). What it builds is a normal add-on, so you can stop using Salp at any time.

## Visual editors when you want them

Some files are easier to edit by eye. The app has studios for [models](https://salp.app/docs/app/studios/model-studio), [textures](https://salp.app/docs/app/studios/texture-studio), [particles](https://salp.app/docs/app/studios/particle-studio), [entity behavior](https://salp.app/docs/app/studios/flow-studio), [dialogue](https://salp.app/docs/app/studios/dialogue-studio), [structures](https://salp.app/docs/app/studios/structure-studio) and [worlds](https://salp.app/docs/app/studios/world-studio), and a [Visual Editor](https://salp.app/docs/app/studios/visual-editor) that turns other JSON into forms. They edit the same files as the code editor, so you can switch at any time.

## Learn by making something

<p>
  <a href="https://salp.app/guides/custom-mob"><img src="docs/images/readme/custom-mob.webp" width="32%" alt="Guide: make a custom mob"></a>
  <a href="https://salp.app/guides/custom-block"><img src="docs/images/readme/custom-block.webp" width="32%" alt="Guide: make a custom block"></a>
  <a href="https://salp.app/guides/custom-sword"><img src="docs/images/readme/custom-sword.webp" width="32%" alt="Guide: make a custom sword"></a>
</p>

A [mob](https://salp.app/guides/custom-mob) that is mostly teeth, a [lamp](https://salp.app/guides/custom-block) that looks at you, a [sword](https://salp.app/guides/custom-sword) cut from a fang. [All guides](https://salp.app/guides)

## Under the hood

| Part              | How it works                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Scripts**       | [Oxc](https://oxc.rs) compiles TypeScript, and Salp's own bundler links it for the Script API                       |
| **Type checking** | [tsrs](https://github.com/oxc-project/tsrs), a TypeScript checker in Rust, runs in the app, the browser and the CLI |
| **Interface**     | [Solid](https://www.solidjs.com), shared by the web and desktop apps                                                |

The code is organized like this:

| Folder                        | What's inside                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| [`apps/`](apps)               | The IDE, its desktop shell, the VS Code extension and the website with the user docs |
| [`crates/`](crates/README.md) | The Rust engine, language server and CLI                                             |
| [`packages/`](packages)       | Shared editor, UI and protocol packages                                              |
| [`extensions/`](extensions)   | Extensions that ship with Salp                                                       |

[Architecture](docs/architecture.md) shows how the parts fit together, and [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, development servers and tests. Please report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

Salp is open source under the [GNU AGPL 3.0](LICENSE). Made by [solvedDev](https://github.com/solvedDev), [arexon](https://github.com/arexon) and contributors.

- **Anything you make with Salp is yours to sell.** The license doesn't cover your add-ons.
- **Your extensions can use any license**, including a closed-source one. The extension libraries are MIT.
- **If you share a changed version of Salp**, or let people use one over a network, you must offer them its source code under the same license.

This applies to every version of Salp, past and future, unless a later one says otherwise. [LICENSE](LICENSE) has the exact terms and lists the parts under other licenses.

<sub>Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</sub>
