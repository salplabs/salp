import { describe, expect, it, vi } from 'vitest'
import {
  buildSalpLspBaseExtensions,
  buildSalpLspFeatureExtensions,
  salpLspAttachIdentity
} from './lspAttach'
import type { LSPClient } from '@salpland/codemirror-lsp'

function buildSalpLspExtensions(options: Parameters<typeof buildSalpLspBaseExtensions>[0]) {
  return [...buildSalpLspBaseExtensions(options), ...buildSalpLspFeatureExtensions(options)]
}

function mockClient(pluginImpl?: () => unknown): LSPClient {
  return {
    plugin: vi.fn(pluginImpl ?? (() => ({})))
  } as unknown as LSPClient
}

describe('salpLspAttachIdentity', () => {
  it('requires client, uri, and a Salp-supported path', () => {
    const client = mockClient()
    expect(
      salpLspAttachIdentity({
        lspClient: client,
        lspUri: 'file:///workspace/BP/a.json',
        filePath: 'BP/a.json'
      })
    ).toBe('file:///workspace/BP/a.json\0json')

    expect(
      salpLspAttachIdentity({
        lspClient: client,
        lspUri: 'file:///workspace/BP/a.jsonc',
        filePath: 'BP/a.jsonc',
        language: 'jsonc'
      })
    ).toBe('file:///workspace/BP/a.jsonc\0jsonc')

    expect(
      salpLspAttachIdentity({
        lspClient: null,
        lspUri: 'file:///workspace/BP/a.json',
        filePath: 'BP/a.json'
      })
    ).toBeNull()

    expect(
      salpLspAttachIdentity({
        lspClient: client,
        lspUri: 'file:///workspace/BP/scripts/main.ts',
        filePath: 'BP/scripts/main.ts'
      })
    ).toBe('file:///workspace/BP/scripts/main.ts\0typescript')
  })
})

describe('buildSalpLspExtensions', () => {
  it('returns LSP plugin + completion for JSON/JSONC on first attach', () => {
    const client = mockClient(() => ({ kind: 'plugin' }))
    const extensions = buildSalpLspExtensions({
      lspClient: client,
      lspUri: 'file:///workspace/BP/manifest.json',
      filePath: 'BP/manifest.json',
      language: 'json'
    })
    // JSON documents also get translation hints and color swatches.
    expect(extensions).toHaveLength(9)
    expect(client.plugin).toHaveBeenCalledWith('file:///workspace/BP/manifest.json', 'json')
  })

  it('attaches for JSONC without waiting for a later paint', () => {
    const client = mockClient(() => ({ kind: 'plugin' }))
    const extensions = buildSalpLspExtensions({
      lspClient: client,
      lspUri: 'file:///workspace/BP/entities/cow.jsonc',
      filePath: 'BP/entities/cow.jsonc',
      language: 'jsonc'
    })
    expect(extensions).toHaveLength(9)
    expect(client.plugin).toHaveBeenCalledWith('file:///workspace/BP/entities/cow.jsonc', 'jsonc')
  })

  it('keeps interactive completion enabled for virtual embedded-language fields', () => {
    const client = mockClient(() => ({ kind: 'plugin' }))
    const extensions = buildSalpLspExtensions({
      lspClient: client,
      lspUri: 'file:///workspace/BP/entities/cow.json#embedded/command/mcfunction',
      filePath: 'BP/entities/cow.json.command.mcfunction',
      language: 'mcfunction'
    })
    expect(extensions).toHaveLength(8)
    expect(client.plugin).toHaveBeenCalledWith(
      'file:///workspace/BP/entities/cow.json#embedded/command/mcfunction',
      'mcfunction'
    )
  })

  it('returns no extensions when LSP cannot attach', () => {
    expect(
      buildSalpLspExtensions({
        lspClient: mockClient(),
        lspUri: null,
        filePath: 'BP/a.json'
      })
    ).toEqual([])
  })

  it('can attach a sync-only plugin for hidden editors', () => {
    const client = mockClient(() => ({ kind: 'plugin' }))
    const extensions = buildSalpLspExtensions({
      lspClient: client,
      lspUri: 'file:///workspace/BP/manifest.json',
      filePath: 'BP/manifest.json',
      language: 'json',
      lspFeatureMode: 'base'
    })
    expect(extensions).toHaveLength(1)
    expect(
      salpLspAttachIdentity({
        lspClient: client,
        lspUri: 'file:///workspace/BP/manifest.json',
        filePath: 'BP/manifest.json',
        language: 'json',
        lspFeatureMode: 'base'
      })
    ).toBe('file:///workspace/BP/manifest.json\0json')
  })
})
