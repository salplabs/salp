import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { buildDocsNavigation, findDocsBreadcrumb } from './docs.ts'
import { blogPostingData, breadcrumbData, pageTitle, publicPath } from './seo.ts'

const site = new URL('https://salp.app')

describe('search engine helpers', () => {
  it('names the public address of a built file', () => {
    const path = (pathname: string) => publicPath(new URL(pathname, site))
    assert.equal(path('/index.html'), '/')
    assert.equal(path('/'), '/')
    assert.equal(path('/docs/cli/ci.html'), '/docs/cli/ci')
    assert.equal(path('/docs/cli/ci'), '/docs/cli/ci')
  })

  it('names Salp once in a title', () => {
    assert.equal(pageTitle('Bundle TypeScript'), 'Bundle TypeScript · Salp')
    assert.equal(pageTitle('Create a Salp theme'), 'Create a Salp theme')
  })

  it('lists each page in a breadcrumb once', () => {
    const nav = buildDocsNavigation([
      { id: '1.start/1.intro', data: { title: 'Intro' } },
      { id: '3.cli/1.overview', data: { title: 'Overview' } },
      { id: '3.cli/2.commands', data: { title: 'Commands' } }
    ])
    const items = (href: string) =>
      breadcrumbData(findDocsBreadcrumb(nav, href), site).itemListElement.map(
        ({ position, name, item }) => [position, name, item]
      )
    assert.deepEqual(items('/docs/cli/commands'), [
      [1, 'Docs', 'https://salp.app/docs/start/intro'],
      [2, 'Cli', 'https://salp.app/docs/cli/overview'],
      [3, 'Commands', 'https://salp.app/docs/cli/commands']
    ])
    assert.deepEqual(items('/docs/cli/overview'), [
      [1, 'Docs', 'https://salp.app/docs/start/intro'],
      [2, 'Overview', 'https://salp.app/docs/cli/overview']
    ])
  })

  it('describes a blog post by its public addresses', () => {
    const data = blogPostingData(
      {
        headline: 'Alpha',
        description: 'It is out.',
        publishedAt: new Date('2026-01-02'),
        author: 'A',
        tags: []
      },
      '/blog/alpha',
      site
    )
    assert.equal(data.url, 'https://salp.app/blog/alpha')
    assert.equal(data.image, 'https://salp.app/og/blog/alpha.png')
    assert.equal(data.datePublished, '2026-01-02T00:00:00.000Z')
    assert.equal('keywords' in data, false)
  })
})
