import { expect, it } from 'vitest'
import { editorCatalog } from '../../test/editors'
import { createStructureTab } from '~/features/structure/structureContracts'
import { createWorldTab } from '~/features/world/worldContracts'
import { createAgentTab } from '~/workbench/agent/agentContracts'
import { recentFilePath } from '~/workbench/editor/recentFiles'
import { createFileTab, type EditorTab } from '~/workbench/tabs/editorTabs'

const file = (path: string, readonly = false) => createFileTab({ path, readonly })

it.each<[string, EditorTab, string | null]>([
  ['a file', file('BP/a.json'), 'BP/a.json'],
  ['a studio', createStructureTab({ path: 'BP/a.mcstructure' }), 'BP/a.mcstructure'],
  ['a read-only file', file('BP/a.json', true), null],
  ['a vanilla file', file('__vanilla__/1.21.0/BP/a.json'), null],
  ['a file from outside the project', file('__opened__/1/a.json'), null],
  ['a world, which is a folder', createWorldTab({ path: 'worlds/test' }), null],
  ['the agent', createAgentTab({ threadId: '1', title: 'Agent' }), null]
])('keeps only files of the project that open by their path: %s', (_name, tab, path) => {
  expect(recentFilePath(tab, editorCatalog().tabs)).toBe(path)
})
