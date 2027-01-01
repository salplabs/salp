import { FileChangedError } from '@salplabs/ide-core/workspace'
import { expect, it, vi } from 'vitest'
import {
  executeIdeTool,
  scopeAgentWorkspace,
  type AgentWorkspace
} from '~/workbench/agent/tools/tools'

it('passes the source read by StrReplace to the scoped write and reports conflicts', async () => {
  const writeText = vi.fn().mockRejectedValue(new FileChangedError('a.txt'))
  const workspace = {
    readText: async () => 'old',
    writeText
  } as unknown as AgentWorkspace
  const result = await executeIdeTool(
    scopeAgentWorkspace(workspace, () => true),
    'StrReplace',
    {
      path: 'a.txt',
      old_string: 'old',
      new_string: 'agent'
    }
  )
  expect(writeText).toHaveBeenCalledExactlyOnceWith('a.txt', 'agent', { source: 'old' })
  expect(result).toMatchObject({
    ok: false,
    output: expect.stringContaining('changed since it was read')
  })
})
