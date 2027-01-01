import { File } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { afterEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { decodeFrame, encodeFrame, type Response } from '@salplabs/protocol'
import type {
  LanguageQuery,
  LanguageRequest,
  LanguageResponse,
  LanguageServerConnection
} from '@salplabs/ide-runtime/protocol'
import { PROTOCOL_VERSION } from '@salplabs/ide-runtime/protocol'
import { requestDraftJsonEditorModels } from '~/language/client/requestDraftJsonEditorModels'
import { schemaLookupContext } from './schemaContext'

afterEach(() => vi.unstubAllGlobals())

/** Opt in after preparing workspace WASM/catalog artifacts; ordinary IDE tests stay source-only. */
it.skipIf(process.env.SALP_AGENT_SCHEMA_WASM !== '1')(
  'resolves real conditional catalog fields with bounded effective context and closes isolated scratch documents',
  async () => {
    class TestFile {
      readonly kind = 'file'
      readonly name = 'config.json'
      async getFile() {
        return new File(['{"name":"schema-context","packs":{}}'], this.name, {
          type: 'application/json'
        })
      }
    }
    class TestDirectory {
      readonly kind = 'directory'
      readonly name = 'schema-context'
      async getFileHandle(name: string) {
        if (name === 'config.json') return new TestFile()
        throw Object.assign(new Error('missing'), { name: 'NotFoundError' })
      }
      async getDirectoryHandle() {
        throw Object.assign(new Error('missing'), { name: 'NotFoundError' })
      }
      entries() {
        return { next: async () => ({ done: true }) }
      }
    }
    type Artifact = {
      default(options: { module_or_path: Uint8Array }): Promise<unknown>
      initializeBedrockData(bytes: Uint8Array): void
      registerProjectRoot(path: string, root: unknown): void
      unregisterProjectRoot(path: string): void
      protocolInfo(): { protocolVersion: number }
      dispatch(bytes: Uint8Array): Promise<Uint8Array>
    }
    vi.stubGlobal('FileSystemFileHandle', TestFile)
    vi.stubGlobal('FileSystemDirectoryHandle', TestDirectory)
    const generated = new URL('../../../../../../packages/salp-wasm/generated/', import.meta.url)
    const artifactUrl = new URL('workspace/salp_wasm_workspace.js', generated).href
    const dataUrl = new URL('data/bedrock-data.js', generated).href
    const artifact = (await import(/* @vite-ignore */ artifactUrl)) as Artifact
    await artifact.default({
      module_or_path: await readFile(new URL('workspace/salp_wasm_workspace_bg.wasm', generated))
    })
    const data = (await import(/* @vite-ignore */ dataUrl)) as { default: string }
    artifact.initializeBedrockData(await readFile(new URL(data.default)))
    expect(artifact.protocolInfo().protocolVersion).toBe(PROTOCOL_VERSION)
    const rootPath = `schema-context-${crypto.randomUUID()}`
    artifact.registerProjectRoot(rootPath, new TestDirectory())
    onTestFinished(() => artifact.unregisterProjectRoot(rootPath))
    const language = async (request: LanguageRequest): Promise<LanguageResponse> => {
      const result = decodeFrame<Response>(
        await artifact.dispatch(encodeFrame({ domain: 'language', request }))
      )
      if (result.domain !== 'language') throw new Error(`Unexpected response from ${result.domain}`)
      return result.response
    }
    const opened = await language({
      type: 'openSession',
      path: rootPath,
      rootUri: 'file:///schema-context'
    })
    if (opened.type !== 'sessionOpened') throw new Error('Missing language session')
    const sessionId = opened.sessionId
    try {
      await language({ type: 'awaitWorkspaceSeed', sessionId })
      await language({
        type: 'setWorkspaceSnapshot',
        sessionId,
        snapshot: {
          rootUri: 'file:///schema-context',
          configSource:
            '{"name":"schema-context","packs":{"behaviorPack":"BP"},"targetVersion":"1.21.0"}',
          files: [],
          revision: 1
        }
      })
      let notifications = Promise.resolve()
      const sent: Array<{ method: string; params: { textDocument: { uri: string } } }> = []
      const connection = {
        ready: Promise.resolve(),
        toFileUri: (path: string) => `file:///schema-context/${path}`,
        send(message: string) {
          sent.push(JSON.parse(message))
          notifications = notifications.then(async () => {
            await language({
              type: 'sendMessages',
              sessionId,
              messages: [new TextEncoder().encode(message)]
            })
          })
        },
        async query(query: LanguageQuery) {
          await notifications
          const response = await language({ type: 'query', sessionId, query })
          if (response.type !== 'queryResult') throw new Error('Missing schema result')
          return response.result
        }
      } as unknown as Pick<LanguageServerConnection, 'ready' | 'query' | 'send' | 'toFileUri'>
      for (const [condition, expected, excluded] of [
        ['random_chance', 'chance', 'value'],
        ['has_mark_variant', 'value', 'chance']
      ] as const) {
        const table = {
          pools: [
            {
              conditions: [{ condition, chance: 0.5, value: 2 }],
              entries: [{ type: 'item', name: 'minecraft:stone' }]
            }
          ]
        }
        const context = schemaLookupContext('/pools/0/conditions/0', null, JSON.stringify(table))
        const [model] = await requestDraftJsonEditorModels(
          connection,
          'BP/loot_tables/table.json',
          context.source,
          [context.pointer],
          { skipValidation: true }
        )
        expect(model?.fileType).toBe('lootTable')
        expect(model?.properties.some(property => property.name === expected)).toBe(true)
        expect(model?.properties.some(property => property.name === excluded)).toBe(false)
        await notifications
      }
      expect(sent.map(message => message.method)).toEqual([
        'textDocument/didOpen',
        'textDocument/didClose',
        'textDocument/didOpen',
        'textDocument/didClose'
      ])
      const uris = sent
        .filter(message => message.method === 'textDocument/didOpen')
        .map(message => message.params.textDocument.uri)
      expect(uris[0]).not.toBe(uris[1])
      expect(
        uris.every(
          uri =>
            uri.includes('/__salp_agent_schema__/') && uri.endsWith('/BP/loot_tables/table.json')
        )
      ).toBe(true)
    } finally {
      await language({ type: 'disposeSession', sessionId })
    }
  },
  30_000
)
