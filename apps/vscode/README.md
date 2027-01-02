[![Salp: VS Code, now with teeth. A blocky mob bites into an editor window, where Salp marks a wrong damage value until it is fixed.](media/hero.webp)](https://salp.app)

# Salp for VS Code

Make Minecraft Bedrock add-ons in VS Code. Salp finds mistakes while you type, suggests what comes next and builds your add-on when you save.

[**salp.app**](https://salp.app) ·
[Docs](https://salp.app/docs/getting-started/introduction) ·
[Guides](https://salp.app/guides) ·
[Web app](https://edit.salp.app)

The extension is part of [Salp](https://salp.app), a free studio for Minecraft Bedrock add-ons. Its app opens the same projects and also lets you model, paint and animate your mobs.

![Salp points out a missing equals sign in a translation file and two packs without a manifest](media/problems.png)

## What you get

- Salp checks your whole project, including files you haven't opened.
- It completes and explains components, commands, Molang and the names in your own add-on. Press F12 on a name to go to its definition.
- In dev mode, it rebuilds your add-on each time you save, so you can try it in Minecraft.
- Functions, Molang and translations get syntax colors.

![A function file with colored commands and selectors](media/functions.png)

## Get started

1. Install Salp from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=salplabs.salp-vscode). Your editor doesn't have it? [Download a VSIX file](https://salp.app/download#vscode) and run **Extensions: Install from VSIX…**.
2. Open the folder of your Salp project, the one with `config.json` in it, and trust it when VS Code asks. No project yet? Run **Salp: Create Project** from the Command Palette.
3. Open one of your entities and start typing.

You don't need to install anything else. The extension runs on Windows and Linux (64-bit Intel or AMD) and on Macs with Apple silicon.

## Commands

All of them are in the Command Palette. The most common ones are also in the menu when you right-click a project under **Salp Projects** in the Explorer.

| Command                  | What it does                             | Shortcut       |
| ------------------------ | ---------------------------------------- | -------------- |
| **Salp: Check Project**  | Looks for mistakes in all saved files    | Ctrl+K Shift+C |
| **Salp: Start Dev Mode** | Builds into Minecraft each time you save | Ctrl+K Shift+D |
| **Salp: Stop Dev Mode**  | Stops rebuilding                         | Ctrl+K Shift+X |
| **Salp: Build Project**  | Makes a release build                    | Ctrl+K Shift+B |
| **Salp: Export Add-on**  | Makes an `.mcaddon` file to share        |                |

If Minecraft isn't on your computer, dev mode asks where you want to play instead, for example on your phone.

On a Mac, press Cmd+K instead of Ctrl+K. The shortcuts work while a file of your project is open.

To build with other settings, use **Salp: Build with Profile** or **Salp: Start Dev Mode with Profile**. [Profiles](https://salp.app/docs/configuration/profiles-and-targets) explains how to make your own.

## Salp extensions

Projects can have [extensions](https://salp.app/docs/extensions/overview) of their own, for example to read another file format. **Salp: Install Project Extension from Folder** adds one, and **Salp: Manage Project Extensions** removes it. Extensions can run code on your computer, so only install those you trust.

## If something doesn't work

- **No completions or errors?** Check that `config.json` is at the top of the folder you opened. With several projects, add each one as its own workspace folder.
- **Salp doesn't start?** Click **Salp** in the status bar to see the logs, or run **Salp: Restart Language Server**.
- **Want to use another version of Salp?** Set `salp.lsp.serverPath` to its `salp` program.

Still stuck? [Tell us on GitHub](https://github.com/salplabs/salp/issues). The [docs](https://salp.app/docs/getting-started/introduction) cover everything else, and [Develop](https://github.com/salplabs/salp/blob/main/docs/vscode-release.md#develop) explains how to work on the extension.
