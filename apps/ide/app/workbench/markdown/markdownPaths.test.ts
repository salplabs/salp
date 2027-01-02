import { describe, expect, it } from 'vitest'
import { resolveMarkdownPath } from './markdownPaths'

describe('resolveMarkdownPath', () => {
  it('resolves project-root paths without a base path', () => {
    expect(resolveMarkdownPath('BP/entities/cow.json')).toBe('BP/entities/cow.json')
    expect(resolveMarkdownPath('./README.md')).toBe('README.md')
    expect(resolveMarkdownPath('../outside.md')).toBeNull()
    expect(resolveMarkdownPath('https://example.com')).toBeNull()
    expect(resolveMarkdownPath('#heading')).toBeNull()
  })

  it('resolves relative paths against the current document directory', () => {
    expect(resolveMarkdownPath('./setup.md', 'docs/guide.md')).toBe('docs/setup.md')
    expect(resolveMarkdownPath('../README.md', 'docs/guide.md')).toBe('README.md')
    expect(resolveMarkdownPath('../notes.md#install', 'docs/sub/guide.md')).toBe('docs/notes.md')
    expect(resolveMarkdownPath('../../outside.md', 'docs/guide.md')).toBeNull()
    expect(resolveMarkdownPath('../.git/config', 'docs/guide.md')).toBeNull()
  })
})
