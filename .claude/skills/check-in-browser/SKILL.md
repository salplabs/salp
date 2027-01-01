---
name: check-in-browser
description: Tests the built web app in headless Chromium and WebKit with real input events. Use to confirm a UI change or reproduce a UI bug in a browser, and when a fix depends on focus, layout, input or WebKit.
---

# Check in the browser

Component tests have no real layout or focus. This runs the built app headless with a generated project.

## Build

```sh
pnpm build:wasm --release      # once per checkout
pnpm -C apps/ide exec vp build --outDir <temporary folder> --emptyOutDir
```

## Actions covered by the benchmark

```sh
pnpm -C apps/ide bench:ui --quick --dist=<folder> --only="switch tab"
pnpm -C apps/ide bench:ui --quick --dist=<folder> --only="switch tab" --browser=webkit
```

The names are the keys of `apps/ide/bench/limits.json`. The run fails if an element isn't found. For the Visual Editor, `node bench/visual.mjs --dist=<folder> --picture=<path>` in `apps/ide` also saves screenshots.

## Other actions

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

- `evaluate` takes one expression. Wrap several statements in a function.
- Wait for a condition instead of a fixed time. `measure` in `ui.mjs` has helpers for finding and clicking elements.
- `CHROME_PATH` and `WEBKIT_PATH` select the browsers. WebKit needs a Mac with Playwright's build. If it isn't available, report that WebKit wasn't tested.
- Files and the language server run in the browser, unlike in the desktop app.

Delete the builds and the script afterwards. Report the actions, browsers and results.
