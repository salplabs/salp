import { describe, expect, it, vi } from 'vite-plus/test'
import type {
  LanguageQuery,
  LanguageQueryResult,
  LanguageServerConnection,
  SemanticEditPlan
} from '@salplabs/ide-runtime/protocol'
import type { ProjectOperation } from '~/project/projectOperation'
import { createAgentSemanticHost } from './ideAgentSemantics'
import { scopeAgentWorkspace, type AgentWorkspace } from './tools'

const plan: SemanticEditPlan = {
  title: 'Rename demo:cow',
  revision: 7,
  changes: [{ path: 'BP/entities/cow.json', expectedSource: 'before', source: 'after' }],
  resources: [],
  coverage: 'Existing typed semantics; incomplete graph coverage.'
}
function fixture(input = plan, connected = true) {
  const files = new Map([['BP/entities/cow.json', 'before']])
  let revision = 7,
    current = true
  const connection = {
    ready: Promise.resolve(),
    query: vi.fn(async (query: LanguageQuery): Promise<LanguageQueryResult> => {
      if (query.type === 'renamePlan') return { type: 'renamePlan', plan: input }
      if (query.type === 'projectRevision') return { type: 'projectRevision', revision }
      if (query.type === 'codeActionPlans')
        return {
          type: 'codeActionPlans',
          actions: [
            {
              id: 'action:7:abc',
              title: input.title,
              preferred: true,
              plan: input,
              unavailable: null
            }
          ]
        }
      throw new Error('Unexpected query')
    })
  } as unknown as LanguageServerConnection
  const capture = (owns: () => boolean = () => true) => {
    const isCurrent = () => current && owns()
    return {
      isCurrent,
      async run<T>(work: () => Promise<T> | T) {
        if (!isCurrent()) throw new Error('stale')
        const result = await work()
        if (!isCurrent()) throw new Error('stale')
        return result
      }
    } as unknown as ProjectOperation
  }
  const readText = vi.fn(async (path: string) => files.get(path) ?? null)
  const effects: string[] = []
  const apply = vi.fn(async (edits: typeof input.changes, owns: () => boolean = () => true) => {
    if (!owns()) throw new Error('stopped before effects')
    for (const edit of edits) {
      files.set(edit.path, edit.source)
      effects.push(edit.path)
    }
  })
  const host = createAgentSemanticHost({
    connection: () => connection,
    capture,
    readText,
    ...(connected ? { applyTextEdits: apply } : {})
  })
  return {
    host,
    files,
    readText,
    apply,
    effects,
    connection,
    capture,
    replaceRevision: () => {
      revision++
    },
    retire: () => {
      current = false
    }
  }
}
describe('source-bound semantic plan tickets', () => {
  it('keeps planning read-only and only applies the issued exact source plan once', async () => {
    const f = fixture()
    const ticket = await f.host.rename('BP/entities/cow.json', 1, 8, 'demo:pig')
    expect(ticket).toMatchObject({
      revision: 7,
      paths: ['BP/entities/cow.json'],
      applyAvailable: true
    })
    expect(f.apply).not.toHaveBeenCalled()
    expect(f.files.get('BP/entities/cow.json')).toBe('before')
    expect(await f.host.apply(ticket.id)).toEqual(['BP/entities/cow.json'])
    expect(f.apply).toHaveBeenCalledWith(plan.changes, expect.any(Function))
    expect(f.files.get('BP/entities/cow.json')).toBe('after')
    await expect(f.host.apply(ticket.id)).rejects.toThrow('already applied')
    expect(f.effects).toHaveLength(1)
  })
  it.each(['revision', 'source', 'project'] as const)(
    'rejects %s changes before the batch boundary',
    async kind => {
      const f = fixture(),
        ticket = await f.host.rename('BP/entities/cow.json', 1, 1, 'demo:pig')
      if (kind === 'revision') f.replaceRevision()
      if (kind === 'source') f.files.set('BP/entities/cow.json', 'user edit')
      if (kind === 'project') f.retire()
      await expect(f.host.apply(ticket.id)).rejects.toThrow(/changed|stale/)
      expect(f.apply).not.toHaveBeenCalled()
    }
  )
  it('previews resource moves and rejects the complete plan before any text effect', async () => {
    const f = fixture({
      ...plan,
      resources: [
        { type: 'rename', from: 'BP/functions/old.mcfunction', to: 'BP/functions/new.mcfunction' }
      ]
    })
    const ticket = await f.host.rename('BP/functions/start.mcfunction', 1, 1, 'new')
    expect(ticket.applyAvailable).toBe(false)
    expect(ticket.resources).toEqual([
      'rename BP/functions/old.mcfunction → BP/functions/new.mcfunction'
    ])
    await expect(f.host.apply(ticket.id)).rejects.toThrow('no text edits were written')
    expect(f.apply).not.toHaveBeenCalled()
  })
  it('has no unsafe per-file fallback when canonical batch application is disconnected', async () => {
    const f = fixture(plan, false),
      ticket = await f.host.rename('BP/entities/cow.json', 1, 1, 'demo:pig')
    expect(ticket.applyAvailable).toBe(false)
    await expect(f.host.apply(ticket.id)).rejects.toThrow('can only be previewed')
    expect(f.effects).toEqual([])
  })
  it('keeps stable action IDs and prevents arbitrary model-authored plan IDs', async () => {
    const f = fixture()
    const first = await f.host.actions(
      'BP/entities/cow.json',
      { line: 0, character: 0 },
      { line: 0, character: 10 }
    )
    const second = await f.host.actions(
      'BP/entities/cow.json',
      { line: 0, character: 0 },
      { line: 0, character: 10 }
    )
    expect(first[0]?.plan?.id).toBe('action:7:abc')
    expect(second[0]?.id).toBe(first[0]?.id)
    await expect(f.host.apply('invented plan')).rejects.toThrow('unavailable')
    expect(f.apply).not.toHaveBeenCalled()
  })
  it('stops at the batch when the turn ends while a plan is checked', async () => {
    const f = fixture()
    let running = true
    const workspace = scopeAgentWorkspace(
      { semantic: f.host } as unknown as AgentWorkspace,
      () => running
    )
    const ticket = await workspace.semantic!.rename('BP/entities/cow.json', 1, 1, 'demo:pig')
    f.readText.mockImplementationOnce(async () => {
      running = false
      return 'before'
    })
    await expect(workspace.semantic!.apply(ticket.id)).rejects.toThrow('stale')
    expect(f.effects).toEqual([])
  })
})
