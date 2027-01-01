---
name: check-in-browser
description: Tries the built web app in Chromium and WebKit without opening a window, by clicking, typing and reading the page. Use to confirm a UI change or reproduce a UI bug in a real browser, and when a fix depends on focus, layout, input or WebKit.
---

# Check in the browser

Component tests run without a real layout or real focus. This runs the built app headless, on a made-up project, and touches nothing of the user's.

## Build once

```sh
pnpm build:wasm --release      # once per checkout
pnpm -C apps/ide exec vp build --outDir <temporary folder> --emptyOutDir
```

## An action that the bench knows

```sh
pnpm -C apps/ide bench:ui --quick --dist=<folder> --only="switch tab"
pnpm -C apps/ide bench:ui --quick --dist=<folder> --only="switch tab" --browser=webkit
```

It fails if it can't find something on the page. The names are the keys of `apps/ide/bench/limits.json`. `node bench/visual.mjs --dist=<folder> --picture=<path>` in `apps/ide` does the same for the Visual Editor and writes screenshots.

## Anything else

Write a small script in `apps/ide/bench` and run it with `node <script> <folder>`:

```js
import { preview } from 'vite-plus'
import { openBrowser } from '../../../packages/pegea/bench/chromium.mjs'
import { openWebKit } from '../../../packages/pegea/bench/webkit.mjs'
import { webWasmPreview } from '../build/webWasm.ts'
import { createProject } from './project.mjs'

const server = await preview({
  configFile: false,
  plugins: [webWasmPreview()],
  build: { outDir: process.argv[2] },
  preview: { host: '127.0.0.1', port: 0 }
})
const url = server.resolvedUrls.local[0]
for (const open of [openBrowser, openWebKit]) {
  const page = await open()
  try {
    await page.load(`${url}manifest.webmanifest`, 'document.readyState === "complete"')
    await page.evaluate(`(${createProject})('Bench', 60)`)
    await page.load(url, 'document.body.innerText.includes("Bench")')
    // Act here with page.mouse, press, insertText and wheel, then read the page.
    console.log(open.name, await page.evaluate('document.activeElement?.outerHTML.slice(0, 200)'))
  } finally {
    await page.close()
  }
}
await server.close()
```

- `evaluate` takes one expression. WebKit can't run several statements, so wrap them in a function.
- Wait for what you expect to see, not for a fixed time. `measure` in `ui.mjs` has helpers to copy for finding and clicking.
- `CHROME_PATH` and `WEBKIT_PATH` name other browsers. WebKit needs a Mac with Playwright's build. Without it, say that WebKit wasn't checked.
- It is not the desktop app: files and the language server run in the browser.

Delete the builds and the script. Report what you did, in which browsers, and what you saw.
