import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { IDE_TOOLS } from '@salplabs/agent-host/tools'
import { agentToolkits } from '~/features/agentToolkits'
import { createIdeDocuments } from '../../../../test/workspace'
import { captureProjectOperation } from '~/project/projectOperation'
import type {
  LanguageServerConnection,
  OpenedProject,
  ProjectFileSystem
} from '@salplabs/ide-runtime/protocol'
import { createIdeAgentWorkspace } from '../changes/ideAgentWorkspace'
import { createAgentDraft } from '../changes/drafts'
import { memoryProjectDraft } from '../../../../test/agentDrafts'
import { executeIdeTool, scopeAgentWorkspace, type AgentWorkspace } from './tools'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  // This host-integration test uses the local JSONC parser; native/WASM parser binaries are separate.
  parseJsonc: async (source: string) => (await import('./jsonc')).parseJsonc(source)
}))

function fileSystem(files: Map<string, Uint8Array>) {
  return {
    exists: async (path: string) => files.has(path),
    readText: async (path: string) => new TextDecoder().decode(files.get(path)),
    readBytes: async (path: string) => files.get(path)!.slice(),
    list: async () => [],
    writeBytes: vi.fn(async (path: string, bytes: Uint8Array) => {
      files.set(path, bytes.slice())
    }),
    createDirectory: async () => {}
  } as unknown as ProjectFileSystem
}

/** A draft over the production workspace of a project with these files. */
function draftOver(
  id: string,
  fs: ProjectFileSystem,
  documents: ReturnType<typeof createIdeDocuments>,
  files: Map<string, Uint8Array>,
  afterRead: (path: string) => Promise<void> = async () => {}
) {
  const project = { id, origin: 'browser', fs, session: {} } as unknown as OpenedProject
  const live = createIdeAgentWorkspace({
    documents,
    captureOperation: (owns?: () => boolean) =>
      captureProjectOperation(() => project, documents, owns),
    sidebarHost: {
      readText: async (path: string) => (files.has(path) ? await fs.readText(path) : null)
    },
    queries: {
      connection: createSignal({} as LanguageServerConnection)[0],
      indexReady: () => true,
      indexError: () => null
    },
    toolkits: agentToolkits
  } as unknown as Parameters<typeof createIdeAgentWorkspace>[0])
  live.listFiles = async () => [...files.keys()]
  const lint = vi.fn(() => [])
  const stored = memoryProjectDraft({ live: live as unknown as AgentWorkspace, lint }, id)
  const draft = createAgentDraft({
    live,
    draft: {
      ...stored,
      async readText(path) {
        const text = await stored.readText(path)
        await afterRead(path)
        return text
      }
    }
  })
  return { draft, lint, workspace: scopeAgentWorkspace(draft.workspace, () => true) }
}

it.runIf(IDE_TOOLS.some(tool => tool.name === 'ApplyEdits')).each(['model', 'animation'] as const)(
  'applies production %s commands to the draft in one batch with one check',
  async kind => {
    const value =
      kind === 'model'
        ? {
            format_version: '1.12.0',
            'minecraft:geometry': [
              {
                description: { identifier: 'geometry.test' },
                bones: [
                  { name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 2, 3], uv: [0, 0] }] }
                ]
              }
            ]
          }
        : {
            format_version: '1.8.0',
            animations: { 'animation.test': { bones: { body: { rotation: [0, 0, 0] } } } }
          }
    const source = '// preserve comment\n' + JSON.stringify(value, null, 2)
    const path = kind === 'model' ? 'RP/models/test.geo.json' : 'RP/animations/test.animation.json'
    const files = new Map([[path, new TextEncoder().encode(source)]])
    const documents = createIdeDocuments()
    const fs = fileSystem(files)
    const { draft, workspace, lint } = draftOver(kind, fs, documents, files)
    const read = await executeIdeTool(workspace, 'Read', { path })
    const input = {
      path,
      expected_revision: read.data!.revisions![0]!.after,
      ...(kind === 'model'
        ? {
            geometry: 'geometry.test',
            commands: [
              { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [4, 5, 6] }
            ]
          }
        : {
            animation: 'animation.test',
            commands: [
              {
                op: 'set_keyframe',
                bone: 'body',
                channel: 'rotation',
                time: 1,
                value: [10, 20, 30]
              }
            ]
          })
    }
    try {
      const result = await executeIdeTool(
        workspace,
        kind === 'model' ? 'EditModel' : 'EditAnimation',
        input
      )
      expect(result).toMatchObject({
        ok: true,
        data: {
          checks: expect.arrayContaining([
            expect.objectContaining({ kind: 'text', state: 'passed' })
          ])
        }
      })
      const edited = await workspace.readText(path)
      expect(edited).toContain('// preserve comment')
      expect(edited).not.toBe(source)
      // The one check that came with the edit also answers the tool.
      const checks = lint.mock.calls.length
      expect(checks).toBe(2)
      expect(await draft.changes()).toMatchObject([
        { path, before: { kind: 'text', text: source }, after: edited }
      ])
      const stale = await executeIdeTool(
        workspace,
        kind === 'model' ? 'EditModel' : 'EditAnimation',
        input
      )
      expect(stale).toMatchObject({ ok: false, data: { error: { code: 'CONFLICT' } } })
      expect(fs.writeBytes).not.toHaveBeenCalled()
      expect(lint).toHaveBeenCalledTimes(checks)
    } finally {
      await documents.dispose()
    }
  }
)

it.runIf(
  IDE_TOOLS.some(
    tool =>
      tool.name === 'ApplyEdits' &&
      (tool.inputSchema.properties as Record<string, unknown> | undefined)?.guards
  )
)('preserves curve metadata created after planning in the production animation path', async () => {
  const path = 'RP/animations/test.animation.json',
    sidecar = `salp/animation-curves/${path}`
  const source = JSON.stringify({
    animations: { 'animation.test': { bones: { body: { rotation: [0, 0, 0] } } } }
  })
  const bytes = (source: string) => new TextEncoder().encode(source)
  const files = new Map([[path, bytes(source)]])
  const documents = createIdeDocuments()
  const fs = fileSystem(files)
  const { draft, workspace } = draftOver('curves', fs, documents, files, async target => {
    if (target === sidecar) files.set(sidecar, bytes('{"curves":"user change"}'))
  })
  try {
    const result = await executeIdeTool(workspace, 'EditAnimation', {
      path,
      expected_source: source,
      animation: 'animation.test',
      commands: [
        { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 1, value: [10, 20, 30] }
      ]
    })
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining(sidecar) })
    expect(await fs.readText(path)).toBe(source)
    expect(await fs.readText(sidecar)).toBe('{"curves":"user change"}')
    expect(await draft.changes()).toEqual([])
  } finally {
    await documents.dispose()
  }
})
