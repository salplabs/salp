import { afterEach, expect, it, vi } from 'vitest'
import { editors } from './editors'
import { replaceEditors } from '../../test/editors'
import { recoveryFixture } from '../../test/recoveryFixture'
import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import type { WorkspaceRecoveryStore } from '~/workbench/recovery/workspaceRecovery'
import { createStructureTab } from '~/features/structure/structureContracts'
import { createTextureTab } from '~/features/texture/textureContracts'

const PATH = 'BP/room.mcstructure'
const draft = { kind: 'binary', path: PATH, bytes: new Uint8Array([1]), baseline: null } as const

let cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup()
  cleanups = []
})

/** Starts with a stored structure and picture, and with unsaved work of the structure. */
async function restart(loadStructures: () => Promise<void>) {
  const load = (editor: EditorDefinition): EditorDefinition =>
    editor.kind === 'structure' && editor.load
      ? { ...editor, load: async () => (await loadStructures(), editor.load()) }
      : editor
  cleanups.push(replaceEditors(editors.map(load)))
  const before = recoveryFixture()
  cleanups.push(before.close)
  await before.recovery.open(before.project.projectNow()!)
  before.documents.openEditorTab(createStructureTab({ path: PATH, mode: 'edit', preview: false }))
  before.documents.openEditorTab(createTextureTab({ path: 'RP/a.png', preview: false }))
  await before.recovery.checkpoint()
  const stored = { ...structuredClone(before.snapshot()!), drafts: [draft] }
  const save = vi.fn<WorkspaceRecoveryStore['save']>(async () => true)
  const test = recoveryFixture({ load: async () => stored, save })
  cleanups.push(test.close)
  test.disk.set('RP/a.png', new Uint8Array([1]))
  const acquire = vi.spyOn(test.documents.tabHost, 'acquire').mockImplementation(() => {
    throw new Error('Opened')
  })
  const layout = Promise.withResolvers<void>()
  const opening = test.recovery.open(test.project.projectNow()!, { layoutRestored: layout.resolve })
  return { ...test, acquire, save, opening, layoutRestored: layout.promise }
}

it('shows the stored tabs before their editors have loaded, and then gives them their unsaved work', async () => {
  const gate = Promise.withResolvers<void>()
  const test = await restart(() => gate.promise)
  await test.layoutRestored
  expect(test.documents.groupStore.listTabs()).toMatchObject([
    { kind: 'structure', path: PATH },
    { kind: 'image', path: 'RP/a.png' }
  ])
  expect(test.documents.tabHost.hasDefinition('structure')).toBe(false)
  expect(test.acquire).not.toHaveBeenCalled()
  gate.resolve()
  await test.opening
  expect(test.acquire).toHaveBeenCalledWith(test.documents.groupStore.listTabs()[0])
  expect(test.documents.groupStore.listTabs()).toHaveLength(2)
})

it('keeps unsaved work whose editor fails to load', async () => {
  const test = await restart(() => Promise.reject(new Error('Offline')))
  await test.opening
  expect(test.recovery.error()).toBe('Offline')
  expect(test.acquire).not.toHaveBeenCalled()
  expect(test.documents.groupStore.listTabs()).toHaveLength(2)
  await test.recovery.checkpoint()
  const drafts = test.save.mock.calls.flatMap(([, change]) => [...change.drafts.values()])
  expect(drafts).not.toContain(null)
})
