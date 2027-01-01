import { expect, it, vi } from 'vite-plus/test'
import { sanitizeToolData } from '@salplabs/agent-host/toolResults'
import { IDE_TOOLS, MUTATING_TOOLS } from '@salplabs/agent-host/tools'
import { executeIdeTool, type AgentWorkspace } from './tools'
import { executeSemanticTool, type AgentSemanticHost } from './semanticTools'
const plan = {
  id: 'issued-plan',
  title: 'Rename cow',
  revision: 4,
  paths: ['BP/entities/cow.json'],
  resources: [],
  coverage: 'Partial typed semantics.',
  applyAvailable: false
}
function host(): AgentSemanticHost {
  return {
    rename: vi.fn(async () => plan),
    actions: vi.fn(async () => [{ id: 'action:4:abc', title: 'Fix value', preferred: true, plan }]),
    apply: vi.fn(async () => plan.paths)
  }
}
it('registers planning as read-only and application as a mutation', () => {
  expect(IDE_TOOLS.find(tool => tool.name === 'PlanRename')?.mutating).toBe(false)
  expect(MUTATING_TOOLS.has('ListCodeActions')).toBe(false)
  expect(MUTATING_TOOLS.has('ApplySemanticPlan')).toBe(true)
})
it('prints exact plan identity, revision, changed paths and application availability', async () => {
  const f = host()
  const result = await executeSemanticTool(f, 'PlanRename', {
    path: 'BP/entities/cow.json',
    line: 1,
    column: 5,
    new_name: 'demo:pig'
  })
  expect(result.output).toContain('plan_id issued-plan; revision 4; apply unavailable')
  expect(result.output).toContain('text: BP/entities/cow.json')
  expect(result.output).toContain('Partial typed semantics.')
  expect(f.apply).not.toHaveBeenCalled()
})
it('rejects invalid positions, paths and backwards ranges before language queries', async () => {
  const f = host()
  for (const input of [
    { path: '../secret', line: 1, column: 1 },
    { path: 'a.json', line: 0, column: 1 },
    { path: 'a.json', line: 2, column: 1, end_line: 1 }
  ])
    expect((await executeSemanticTool(f, 'ListCodeActions', input)).ok).toBe(false)
  expect(f.actions).not.toHaveBeenCalled()
})
it('runs one diagnostics pass after the complete semantic batch', async () => {
  const f = host(),
    diagnostics = vi.fn(async () => [])
  const result = await executeIdeTool(
    { semantic: f, diagnostics } as unknown as AgentWorkspace,
    'ApplySemanticPlan',
    { plan_id: 'issued-plan' }
  )
  expect(result.ok).toBe(true)
  expect(f.apply).toHaveBeenCalledWith('issued-plan')
  expect(diagnostics).toHaveBeenCalledOnce()
  expect(result.output).toContain(
    IDE_TOOLS.some(tool => tool.name === 'VerifyChanges') ? 'text: passed' : 'Diagnostics: clean'
  )
})

it('verifies a complete semantic plan beyond the explicit VerifyChanges input limit', async () => {
  const paths = Array.from({ length: 33 }, (_, i) => `RP/texts/locale-${i}.lang`)
  const semantic = host()
  semantic.apply = vi.fn(async () => paths)
  const diagnostics = vi.fn(async () => [])
  const workspace = { semantic, diagnostics } as unknown as AgentWorkspace
  const result = await executeIdeTool(workspace, 'ApplySemanticPlan', { plan_id: 'issued-plan' })
  expect(semantic.apply).toHaveBeenCalledOnce()
  expect(result.ok).toBe(true)
  expect(diagnostics).toHaveBeenCalledOnce()
  expect(result.data?.checks?.find(check => check.kind === 'text')?.checkedPaths).toEqual(paths)
  expect((await executeIdeTool(workspace, 'VerifyChanges', { paths })).ok).toBe(false)
})

it('keeps verification metadata within the broker limit for a plan with long paths', async () => {
  const paths = Array.from({ length: 100 }, (_, i) => `RP/texts/${'a'.repeat(165)}-${i}.lang`)
  const semantic = host()
  semantic.apply = vi.fn(async () => paths)
  const workspace = { semantic, diagnostics: async () => [] } as unknown as AgentWorkspace
  const result = await executeIdeTool(workspace, 'ApplySemanticPlan', { plan_id: 'issued-plan' })
  const data = sanitizeToolData(result.data)
  expect(data?.checks?.find(check => check.kind === 'text')?.checkedPaths).toEqual(paths)
})
