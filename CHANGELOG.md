# Changelog

## 0.1.0 (unreleased)

The first public release. Salp is in alpha: expect bugs and breaking changes, and
keep your projects in Git or backed up.

- **App:** an IDE for Bedrock add-ons in the browser and on the desktop, with
  studios for models, textures, particles, entity behavior, structures, dialogue
  and worlds.
- **Language server:** completion, hovers, rename and live errors for JSON, Molang,
  commands, translations and the Script API, in the app or any editor with LSP
  support.
- **Checks:** `salp check` reports the same problems as the editor, and `--fix`
  applies the safe fixes.
- **Builds:** incremental builds with loaders, transformers, generators and
  finalizers. Profiles decide the mode, targets and exports.
- **Testing:** the desktop app and `salp dev` build into Minecraft on every save.
  You can also use the built-in Dedicated Server or send builds to a phone.
- **CI:** GitHub workflows check pull requests and comment with Minecraft
  downloads and changed assets.
- **Extensions:** add build hooks, themes, app UI and languages.
- **Salp Agent (preview, desktop only):** gives Claude Code or Codex Salp's own
  tools, and keeps their changes in a draft until you accept them.
- **VS Code extension (preview):** build, check and playtest from VS Code.

[Read the docs](https://salp.app/docs/getting-started/introduction) to get started.
