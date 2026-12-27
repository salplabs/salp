import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'
import { inlineStartupAssets } from './inlineStartupAssets.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const sources = { theme: read('../public/salp-theme.js') }

for (const page of ['../index.html', '../solid/index.html']) {
  test(`${page} inlines the theme preflight and leaves the first-paint stylesheet external`, () => {
    const html = inlineStartupAssets(read(page), sources)
    assert.equal(html.includes('src="/salp-theme.js"'), false)
    assert.equal(html.includes('href="/salp-startup.css" fetchpriority="high"'), true)
    assert.equal(html.includes('<style>'), false)
    assert.equal(sources.theme.includes('</script'), false)
  })
}

test('unrelated html is untouched', () => {
  assert.equal(inlineStartupAssets('<p></p>', sources), '<p></p>')
})
