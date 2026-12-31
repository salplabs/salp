<p>
  <a href="https://salp.app">
    <img src="docs/images/readme/hero.webp" width="100%" alt="Salp: Make mobs nobody has met yet. The free studio for Minecraft Bedrock add-ons. One Rust engine in your browser, on your desktop and in your terminal.">
  </a>
</p>

# Salp

Shape a mob, paint it, animate it, give it a mind and meet it in Minecraft.\
**Free, open source, and no account needed.**

[**Open the web app**](https://edit.salp.app) ·
[Download](https://github.com/salplabs/salp/releases/latest) ·
[Docs](https://salp.app/docs/getting-started/introduction) ·
[Guides](https://salp.app/guides)

> [!WARNING]
> Salp is in **alpha**. Expect bugs and breaking changes, and keep your projects in Git or backed up.

![A swamp mob open in Salp's Model Studio, with its parts on the left and its animation timeline below](docs/images/readme/app-model.webp)

## One engine, wherever you build

<p>
  <img src="apps/site/public/engine.svg" width="100%" alt="The Salp engine runs in the web app as WebAssembly, in the desktop app natively, in the CLI and in CI. Behavior packs, resource packs, skin packs and worlds go in. Loaders, transformers and finalizers build them, and a profile decides the mode, targets, label and exports. Out come builds in Minecraft, on a Dedicated Server or on a phone, and .mcaddon, .mcpack, .mcworld and .mctemplate files.">
</p>

The web app doesn't send your project to a build server, and the CLI isn't a cut-down version of the app. They all run the same Rust code, so a project builds the same and gets the same checks in each. [How Salp works](https://salp.app/docs/getting-started/how-salp-works) walks through the diagram.

|                 | How to get it                                                                    | Best for                              |
| --------------- | -------------------------------------------------------------------------------- | ------------------------------------- |
| **Web app**     | [Open it](https://edit.salp.app), nothing to install                              | Trying Salp and quick edits           |
| **Desktop app** | [Download an installer](https://github.com/salplabs/salp/releases/latest)        | Daily work and testing in Minecraft   |
| **VS Code**     | [Package the extension](apps/vscode#development-and-packaging)                   | Building and playtesting in VS Code   |
| **CLI**         | [Install it](https://salp.app/docs/getting-started/installation#install-the-cli) | Your own editor and scripts           |
| **CI**          | [Add the GitHub Action](https://salp.app/docs/cli/ci), or run `salp ci` anywhere | Minecraft downloads in one updating pull request comment |

> [!NOTE]
> The first native release is still being prepared. Until its installers are published, [build the CLI from source](https://salp.app/docs/getting-started/installation#build-from-source).

### A pipeline you can extend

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

## Studios for the visual parts

Every studio edits the same files as the code editor. Drag a node or change the JSON, whichever is quicker.

<table>
  <tr>
    <td width="50%">
      <a href="https://salp.app/docs/app/studios/texture-studio"><img src="docs/images/readme/texture-studio.webp" alt="A mob's texture open in Texture Studio, with a color picker, palette and layers"></a><br>
      <strong>Texture Studio</strong><br>Paint with layers and palettes, animate frames, add glow.
    </td>
    <td width="50%">
      <a href="https://salp.app/docs/app/studios/particle-studio"><img src="docs/images/readme/particle-studio.webp" alt="Glowing spores playing in Particle Studio above their timeline"></a><br>
      <strong>Particle Studio</strong><br>Tune an effect while it plays.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="https://salp.app/docs/app/studios/flow-studio"><img src="docs/images/readme/flow-studio.webp" alt="A mob's components, events and filters as a graph in Flow Studio"></a><br>
      <strong>Flow Studio</strong><br>Wire up components, events and filters as a graph.
    </td>
    <td width="50%">
      <a href="https://salp.app/docs/app/studios/structure-studio"><img src="docs/images/readme/structure-studio.webp" alt="A ruin made of blue bricks open in Structure Studio"></a><br>
      <strong>Structure Studio</strong><br>Build structures by the block and join them with jigsaws.
    </td>
  </tr>
</table>

There are also studios for [models](https://salp.app/docs/app/studios/model-studio), [dialogue](https://salp.app/docs/app/studios/dialogue-studio) and [worlds](https://salp.app/docs/app/studios/world-studio), and a [Visual Editor](https://salp.app/docs/app/studios/visual-editor) that turns JSON into forms.

## Tooling that knows Bedrock

![VS Code explaining a wrong damage value in a mob's JSON, found by Salp's language server](docs/images/readme/editor-explain.webp)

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

## From save to game

- **Build on save.** The desktop app and `salp dev` build into Minecraft whenever you save.
- **Test on every device.** Run the built-in [Bedrock Dedicated Server](https://salp.app/docs/app/dedicated-server), and phones, tablets and consoles on your network can join.
- **Play your pull requests.** New standalone projects include two [GitHub workflows](https://salp.app/guides/pull-request-previews). They check each pull request and update one comment with Minecraft downloads, QR codes for phones and a link to compare changed assets. Run `salp ci init` to add both to an existing project.
- **Build with an agent.** [Salp Agent](https://salp.app/docs/app/agent) (preview, desktop only) gives Claude Code or Codex Salp's own tools. Its changes stay in a draft until you keep them.

Salp works with ordinary behavior and resource packs, including [bridge. projects](https://salp.app/docs/configuration/bridge-projects). What it builds is a normal add-on, so you can stop using Salp at any time.

## Quick start

In the app, open the **Library** and choose **Create a new project**, or **New project** if you already have one. With the CLI:

```sh
salp create my-addon --non-interactive
cd my-addon
salp check --fix   # find problems and apply safe fixes
salp dev           # build into Minecraft on every save, stop with Ctrl+C
salp export        # package an .mcaddon in target/
```

Open the `.mcaddon` file to import it into Minecraft, then activate its packs in a world. [Your first project](https://salp.app/docs/getting-started/first-project) explains each step.

### Then make one of these

<p>
  <a href="https://salp.app/guides/custom-mob"><img src="docs/images/readme/custom-mob.webp" width="32%" alt="Guide: make a custom mob"></a>
  <a href="https://salp.app/guides/custom-block"><img src="docs/images/readme/custom-block.webp" width="32%" alt="Guide: make a custom block"></a>
  <a href="https://salp.app/guides/custom-sword"><img src="docs/images/readme/custom-sword.webp" width="32%" alt="Guide: make a custom sword"></a>
</p>

A [mob](https://salp.app/guides/custom-mob) that is mostly teeth, a [lamp](https://salp.app/guides/custom-block) that looks at you, a [sword](https://salp.app/guides/custom-sword) cut from a fang. [All guides](https://salp.app/guides)

## Under the hood

| Part               | How it works                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| **Incrementality** | Builds and language features are [Salsa](https://github.com/salsa-rs/salsa) queries, so unchanged work is reused    |
| **Scripts**        | [Oxc](https://oxc.rs) compiles TypeScript, and Salp's own bundler links it for the Script API                       |
| **Type checking**  | [tsrs](https://github.com/oxc-project/tsrs), a TypeScript checker in Rust, runs in all three, including the browser |
| **Extensions**     | [Extensions](https://salp.app/docs/extensions/overview) add build hooks, themes, app UI and whole languages         |
| **Interface**      | [Solid](https://www.solidjs.com), shared by the web and desktop apps                                                |

The code is organized like this:

| Folder                              | What's inside                                                  |
| ----------------------------------- | -------------------------------------------------------------- |
| [`apps/`](apps)                     | The IDE, its desktop shell, the VS Code extension and the website with the user docs |
| [`crates/`](crates/README.md)       | The Rust engine, language server and CLI                       |
| [`packages/`](packages)             | Shared editor, UI and protocol packages                        |
| [`extensions/`](extensions)         | Extensions that ship with Salp                                 |

[Architecture](docs/architecture.md) shows how the parts fit together, and [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, development servers and tests. Please report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

Salp is open source under the [GNU AGPL 3.0](LICENSE). Made by [solvedDev](https://github.com/solvedDev), [arexon](https://github.com/arexon) and contributors.

- **Anything you make with Salp is yours to sell.** The license doesn't cover your add-ons.
- **Your extensions can use any license**, including a closed-source one. The extension libraries are MIT.
- **If you share a changed version of Salp**, or let people use one over a network, you must offer them its source code under the same license.

This applies to every version of Salp, past and future, unless a later one says otherwise. [LICENSE](LICENSE) has the exact terms and lists the parts under other licenses.

<sub>Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</sub>
