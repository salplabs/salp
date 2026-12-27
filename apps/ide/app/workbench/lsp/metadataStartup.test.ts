import { describe, expect, it, vi } from 'vitest'

// The global IDE fixture eagerly loads every studio. This import-boundary test
// needs an empty application catalog so only its metadata entrypoints are tested.
vi.mock('~/features/composeIdeContributions', async () => {
  const { IdeFeatureCatalog } = await import('../editor/ideFeatureCatalog')
  return {
    createIdeComposition: () => {
      const contributions = new IdeFeatureCatalog([])
      return { contributions, dispose: () => contributions.dispose() }
    }
  }
})

// Metadata entrypoints must not evaluate any of the editor parser implementations.
vi.mock('../codemirror/languageSupport', () => {
  throw new Error('Parser support entered the metadata startup graph')
})
vi.mock('@codemirror/lang-javascript', () => {
  throw new Error('JavaScript parser entered the metadata startup graph')
})
vi.mock('../codemirror/jsoncParser', () => {
  throw new Error('JSONC parser entered the metadata startup graph')
})
vi.mock('../codemirror/molangLanguage', () => {
  throw new Error('Molang parser entered the metadata startup graph')
})
vi.mock('../codemirror/langLanguage', () => {
  throw new Error('Translation parser entered the metadata startup graph')
})
vi.mock('../codemirror/transformerLanguage', () => {
  throw new Error('Transformer parser entered the metadata startup graph')
})

describe('metadata-only workbench startup', () => {
  it('loads LSP attachment and project ownership without constructing parsers', async () => {
    const attach = await import('./lspAttach')
    const workspace = await import('./ideLspWorkspace')
    expect(attach.salpLspAttachIdentity({})).toBeNull()
    expect(workspace.shouldAttachSalpLsp('file.json')).toBe(true)
    expect(workspace.shouldAttachSalpLsp('notes.txt')).toBe(false)
  })
})
