import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'
const publication = JSON.parse(
  readFileSync(new URL('../../publication.json', import.meta.url), 'utf8')
)
const text = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
test('store and repository listings retain the publisher and disclaimer', () => {
  for (const path of ['docs/store-listing.md', 'README.md'])
    for (const field of ['publisher', 'disclaimer'])
      assert.ok(text(path).includes(publication[field]), `${path} omits ${field}`)
  for (const field of ['contact', 'responsibility'])
    assert.ok(text('docs/store-listing.md').includes(publication[field]), `it omits ${field}`)
})
test('native installer metadata agrees with the public publisher and direct contact', () => {
  const config = JSON.parse(text('apps/desktop/src-tauri/tauri.conf.json'))
  assert.equal(config.bundle.publisher, publication.publisher)
  for (const field of ['contact', 'disclaimer', 'responsibility'])
    assert.ok(config.bundle.longDescription.includes(publication[field]))
  for (const workflow of ['release', 'nightly'])
    assert.match(text(`.github/workflows/${workflow}.yml`), /changelog\.mjs notes[^]*--notes-file/)
  assert.ok(text('.github/workflows/release.yml').includes('!github.event.repository.private'))
})
