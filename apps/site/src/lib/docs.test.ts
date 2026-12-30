import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'vite-plus/test'
import {
  buildDocsNavigation,
  docsPublicPath,
  findDocsSurround,
  parseSectionTitle,
  stripOrderPrefix
} from './docs.ts'

describe('docs path helpers', () => {
  it('strips numeric Nuxt Content prefixes', () => {
    assert.equal(stripOrderPrefix('1.getting-started'), 'getting-started')
    assert.equal(
      docsPublicPath('1.getting-started/1.introduction'),
      '/docs/getting-started/introduction'
    )
  })

  it('builds ordered navigation and surround links', () => {
    const entries = [
      { id: '1.getting-started/1.introduction', data: { title: 'Introduction' } },
      { id: '1.getting-started/2.installation', data: { title: 'Installation' } },
      { id: '2.app/1.overview', data: { title: 'Overview' } }
    ]
    const nav = buildDocsNavigation(entries)
    assert.equal(nav.length, 2)
    assert.equal(nav[0]!.children![0]!.href, '/docs/getting-started/introduction')
    const surround = findDocsSurround(entries, '1.getting-started/2.installation')
    assert.equal(surround.previous?.href, '/docs/getting-started/introduction')
    assert.equal(surround.next?.href, '/docs/app/overview')
  })

  it('uses section titles from .navigation.yml', () => {
    assert.equal(parseSectionTitle('title: CLI\nicon: i-lucide-terminal\n'), 'CLI')
    assert.equal(parseSectionTitle("title: 'Salp App'\n"), 'Salp App')
    const nav = buildDocsNavigation([{ id: '3.cli/1.overview', data: { title: 'Overview' } }], {
      '3.cli': 'CLI'
    })
    assert.equal(nav[0]!.label, 'CLI')
  })
})

it('tells what to do with unused drafts before deleting the Flow layout file', () => {
  const guide = readFileSync(
    new URL('../../content/docs/2.app/3.studios/4.flow-studio.md', import.meta.url),
    'utf8'
  )
  const storage = guide.slice(guide.indexOf('salp/flow-layouts.json'))
  assert.match(storage, /Before deleting the file, .*\*\*Unused drafts\*\*/)
  assert.match(storage, /Add any responses you want to keep\./)
})
