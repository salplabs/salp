import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { workbenchEditorDefinitions } from '~/workbench/editor/builtinEditorDefinitions'
import { openTabGroupView } from '~/workbench/editor/savedTabViews'
import { textureEditorDefinitions } from './textureEditorDefinitions'
import { createTextureTab } from './textureContracts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})
function setup() {
  const documents = useIdeWorkspace([], {
    tabHost: new TabHost({
      registry: createEditorDefinitionRegistry([
        ...workbenchEditorDefinitions,
        ...textureEditorDefinitions
      ])
    })
  })
  const project = {
    locationKey: '/project',
    fs: { readBytes: async () => new Uint8Array([1]) }
  } as unknown as OpenedProject
  const left = documents.focusedGroupId()
  const anchor = documents.open({ path: 'anchor.ts', content: 'anchor', preview: false }).tab
  documents.createGroupBeside(left, 'after')
  const open = (path: string) =>
    documents.open({ path, content: 'disk source', preview: false, reuseAcrossGroups: false }).tab
  const host = { documents, project, paneId: left, anchorTabId: anchor.id, isCurrent: () => true }
  cleanups.push(() => documents.clear())
  return { documents, open, host }
}

describe('texture group-owned views', () => {
  it('reconstructs a texture preview and association through its cold factory with independent URL ownership', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-texture')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const test = setup()
    const source = createTextureTab({
      path: 'RP/shared.png',
      objectUrl: 'blob:foreign-texture',
      mime: 'image/png',
      textureSetPath: 'RP/shared.texture_set.json',
      preview: false
    })
    test.documents.openEditorTab(source)
    const sibling = test.open('other.ts')
    test.documents.tabGroups.merge(source.id, sibling.id)
    await whenSettled()
    const originalIds = [...test.documents.tabGroups.groupForTab(source.id)!.tabIds]
    const opened = await openTabGroupView(test.host, source.id)
    await whenSettled()
    const copy = test.documents.tabs().find(tab => tab.id === opened)!
    expect(copy).toMatchObject({
      kind: 'image',
      path: source.path,
      textureSetPath: source.textureSetPath,
      objectUrl: 'blob:local-texture'
    })
    expect(copy).not.toBe(source)
    expect(create).toHaveBeenCalledOnce()
    expect(test.documents.tabGroups.groupForTab(source.id)?.tabIds).toEqual(originalIds)
    test.documents.closeTab(copy.id)
    expect(revoke).toHaveBeenCalledWith('blob:local-texture')
    expect(revoke).not.toHaveBeenCalledWith('blob:foreign-texture')
    test.documents.closeTab(source.id)
    expect(revoke).toHaveBeenCalledWith('blob:foreign-texture')
  })

  it('releases a cancelled texture allocation without changing the original view', async () => {
    let current = true
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      current = false
      return 'blob:cancelled-local'
    })
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const test = setup()
    const source = createTextureTab({
      path: 'RP/shared.png',
      objectUrl: 'blob:foreign',
      mime: 'image/png',
      preview: false
    })
    test.documents.openEditorTab(source)
    await whenSettled()
    expect(await openTabGroupView({ ...test.host, isCurrent: () => current }, source.id)).toBeNull()
    expect(
      test.documents
        .tabs()
        .filter(tab => tab.kind === 'image')
        .map(tab => tab.id)
    ).toEqual([source.id])
    expect(source.objectUrl).toBe('blob:foreign')
    expect(revoke).toHaveBeenCalledWith('blob:cancelled-local')
    expect(revoke).not.toHaveBeenCalledWith('blob:foreign')
  })
})
