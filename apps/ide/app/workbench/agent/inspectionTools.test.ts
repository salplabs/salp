import { describe, expect, it, vi } from 'vite-plus/test'
import type { SymbolReferencePage } from '@salpland/ide-runtime/protocol'
import { executeInspectionTool, type AgentInspectionHost } from './inspectionTools'
import { executeIdeTool, scopeAgentWorkspace, type AgentWorkspace } from './tools'

const page: SymbolReferencePage = {
  symbol: 'demo:cow',
  kind: 'typed',
  revision: 7,
  offset: 0,
  total: 2,
  nextOffset: 1,
  complete: false,
  coverage: 'Partial catalog coverage; text fallback is explicitly labeled.',
  hits: [
    {
      path: 'BP/entities/cow.json',
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 12 } },
      provenance: 'semantic'
    }
  ]
}
function fixture() {
  const references = vi.fn(async () => page)
  const feature = vi.fn(async () => ({
    entries: [
      {
        seedPath: 'BP/entities/cow.json',
        identifier: 'demo:cow',
        member: {
          path: 'RP/entity/cow.json',
          kind: 'clientEntity',
          role: 'client',
          identifiers: ['demo:cow']
        },
        missing: true
      }
    ],
    total: 3,
    offset: 0,
    nextOffset: 1,
    revision: 'rev-1',
    imports: 'stale' as const
  }))
  return { references, feature, host: { references, feature } satisfies AgentInspectionHost }
}
describe('semantic inspection tool contracts', () => {
  it('reports feature membership, missing files, explicit unresolved coverage and revision continuation', async () => {
    const f = fixture()
    const result = await executeIdeTool(
      { inspection: f.host } as unknown as AgentWorkspace,
      'InspectFeature',
      { path: 'BP/entities/cow.json' }
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('RP/entity/cow.json [clientEntity; client] MISSING FILE')
    expect(result.output).toContain('Unresolved identifiers/relationships are not audited')
    expect(result.output).toContain('imports stale')
    expect(result.output).toContain('offset 1 and revision "rev-1"')
    expect(result).toMatchObject({
      data: { version: 1, completeness: { complete: false, returned: 1, total: 3, nextOffset: 1 } }
    })
  })
  it('reports precise UTF-16 ranges and requests semantic-only references by default', async () => {
    const f = fixture()
    const result = await executeInspectionTool(f.host, 'FindSymbolReferences', {
      path: 'BP/entities/cow.json',
      line: 3,
      column: 6
    })
    expect(f.references).toHaveBeenCalledWith('BP/entities/cow.json', 3, 6, 0, 50, false, undefined)
    expect(result.output).toContain('BP/entities/cow.json:3:5-3:13 [semantic]')
    expect(result.output).toContain('Partial catalog coverage')
    expect(result.output).toContain('offset 1 and revision 7')
    expect(result.data?.completeness.complete).toBe(false)
  })
  it('retains text-fallback provenance and binds continuation to the returned revision', async () => {
    const f = fixture()
    f.references.mockResolvedValue({
      ...page,
      offset: 1,
      nextOffset: null,
      complete: true,
      hits: [
        { ...page.hits[0]!, path: 'BP/functions/spawn.mcfunction', provenance: 'textFallback' }
      ]
    })
    const result = await executeInspectionTool(f.host, 'FindSymbolReferences', {
      path: 'BP/entities/cow.json',
      line: 1,
      column: 1,
      offset: 1,
      revision: 7,
      allow_text_fallback: true
    })
    expect(f.references).toHaveBeenCalledWith('BP/entities/cow.json', 1, 1, 1, 50, true, 7)
    expect(result.output).toContain('[textFallback]')
    expect(result.data?.completeness.complete).toBe(true)
  })
  it.each([
    { path: '../secret', line: 1, column: 1 },
    { path: 'file.json', line: 0, column: 1 },
    { path: 'file.json', line: 1.5, column: 1 },
    { path: 'file.json', line: 1, column: 1, limit: 101 },
    { path: 'file.json', line: 1, column: 1, offset: 1 },
    { path: 'file.json', line: 1, column: 1, allow_text_fallback: 'true' }
  ])('rejects invalid/ambiguous arguments before querying: %j', async input => {
    const f = fixture()
    expect((await executeInspectionTool(f.host, 'FindSymbolReferences', input)).ok).toBe(false)
    expect(f.references).not.toHaveBeenCalled()
  })
  it('rejects late responses from a stopped turn', async () => {
    const f = fixture()
    let current = true,
      resolve!: (page: SymbolReferencePage) => void
    f.references.mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    const workspace = scopeAgentWorkspace(
      { inspection: f.host } as unknown as AgentWorkspace,
      () => current
    )
    const pending = executeIdeTool(workspace, 'FindSymbolReferences', {
      path: 'a.json',
      line: 1,
      column: 1
    })
    current = false
    resolve(page)
    expect(await pending).toMatchObject({
      ok: false,
      output: 'The project changed or the turn was stopped.'
    })
  })
})
