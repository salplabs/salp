import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { TabHost } from '~/workbench/editor/tabHost'
import {
  createEditorDefinitionRegistry,
  workbenchSessionDefinitions
} from '../../../test/editorRegistry'
import { openTabGroupView } from '~/workbench/editor/savedTabViews'
import { textureSessionDefinition } from './textureSessionDefinition'
import { createTextureTab } from './textureContracts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})
function setup(exists = async (_path: string) => true) {
  const documents = useIdeWorkspace([], {
    tabHost: new TabHost({
      registry: createEditorDefinitionRegistry([
        ...workbenchSessionDefinitions,
        textureSessionDefinition
      ])
    })
  })
  const project = {
    locationKey: '/project',
    fs: { exists }
  } as unknown as OpenedProject
  const left = documents.focusedGroupId()
  const anchor = documents.open({ path: 'anchor.ts', content: 'anchor', preview: false }).tab
  documents.createGroupBeside(left, 'after')
  const open = (path: string) =>
    documents.open({ path, content: 'disk source', preview: false, reuseAcrossGroups: false }).tab
  const host = { documents, project, paneId: left, anchorTabId: anchor.id, isCurrent: () => true }
  cleanups.push(() => documents.disposeActivation())
  return { documents, open, host }
}

describe('texture group-owned views', () => {
  it('copies a texture with its texture set into another group', async () => {
    const test = setup()
    const source = createTextureTab({
      path: 'RP/shared.png',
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
      textureSetPath: source.textureSetPath
    })
    expect(copy).not.toBe(source)
    expect(test.documents.tabGroups.groupForTab(source.id)?.tabIds).toEqual(originalIds)
  })

  it('opens nothing if the request ends while the file is looked up', async () => {
    let current = true
    const test = setup(async () => {
      current = false
      return true
    })
    const source = createTextureTab({ path: 'RP/shared.png', preview: false })
    test.documents.openEditorTab(source)
    await whenSettled()
    await expect(
      openTabGroupView({ ...test.host, isCurrent: () => current }, source.id)
    ).rejects.toThrow('stale')
    expect(
      test.documents
        .tabs()
        .filter(tab => tab.kind === 'image')
        .map(tab => tab.id)
    ).toEqual([source.id])
  })
})
