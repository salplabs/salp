import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { flowFileOpeners } from '~/features/flow/flowFileOpeners'
import { dialogueEditor } from '~/features/dialogue/ui/definition'
import { jsonFormFileOpeners } from '~/features/json-form/jsonFormFileOpeners'
import type { FileOpenerHost, FileOpenRequest } from '~/files/fileOpeners'
import { openSourceDocument } from '~/files/documentOpeners'
import { isSourceDocumentTab } from '~/workbench/tabs/ideTabs'
import { editorCatalog } from '~/workbench/editor/editorCatalog'

const owners: ReturnType<typeof createIdeDocuments>[] = []
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.dispose()
})
function fixture(readText = vi.fn(async () => '{}')) {
  const documents = createIdeDocuments()
  owners.push(documents)
  const project = { fs: { readText } }
  let current: typeof project | null = project
  const host = {
    documents,
    project: () => current,
    showEditor: vi.fn(),
    placeEditor: vi.fn(),
    fail: vi.fn()
  } as unknown as FileOpenerHost
  return {
    documents,
    project,
    host,
    readText,
    replace() {
      current = { fs: { readText: vi.fn() } }
    }
  }
}

describe('feature-owned source editors', () => {
  it.each([
    ['dialogue', dialogueEditor.openers![0]!],
    ['json-form', jsonFormFileOpeners[0]!]
  ] as const)(
    'shares canonical source and history with text through the %s contribution',
    async (kind, opener) => {
      const f = fixture()
      f.documents.tabHost.configureRegistry(editorCatalog())
      const path = 'BP/dialogue/example.json'
      const text = f.documents.open({ path, content: '{"scenes":[]}', preview: false })
      const source = f.documents.getResource(path)!
      await source.commit('{"scenes":[{"scene_tag":"unsaved"}]}', { allowInvalid: true })
      await opener.open!({ path, fileType: 'dialogue', intent: 'explicit' }, f.host)
      const tab = f.documents.tabs().find(tab => tab.kind === kind)!
      const session = f.documents.tabHost.acquire(tab)
      expect(session.resources).toContain(source)
      expect(f.documents.getResource(path)).toBe(source)
      expect(source.dirty.value).toBe(true)
      expect(f.readText).not.toHaveBeenCalled()
      f.documents.closeTab(text.tab.id)
      expect(f.documents.getResource(path)).toBe(source)
      await source.undo()
      expect(source.source.value).toBe('{"scenes":[]}')
      await f.documents.tabHost.clear()
    }
  )

  it.each([
    ['flow', flowFileOpeners[0]!, 'BP/entities/cow.json'],
    ['dialogue', dialogueEditor.openers![0]!, 'BP/dialogue/example.json'],
    ['json-form', jsonFormFileOpeners[0]!, 'BP/settings.json']
  ] as const)(
    'honors explicit pane placement for %s while retaining shared source and default global reuse',
    async (kind, opener, path) => {
      for (const placement of ['focused', 'split', 'beside', 'default-target'] as const) {
        const f = fixture()
        await opener.open!({ path, fileType: null, intent: 'explicit' }, f.host)
        const original = f.documents.activeTab()!
        const home = f.documents.focusedGroupId()
        const peer = f.documents.open({ path: 'peer.txt', content: 'peer', preview: false }).tab
        f.documents.tabGroups.merge(peer.id, original.id)
        const originalGroup = f.documents.tabGroups.groupForTab(original.id)!
        const source = f.documents.getResource(path)!
        await source.commit('{"draft":true}', { allowInvalid: true })
        let target = placement === 'beside' ? '' : f.documents.createGroupBeside(home, 'after')!
        if (placement === 'split') f.documents.focusGroup(home)
        vi.mocked(f.host.placeEditor).mockImplementation(({ beside, split }) => {
          if (beside) target = f.documents.createGroupBeside(beside.groupId, beside.side)!
          else if (split) f.documents.focusGroup(target)
        })
        const request: FileOpenRequest = {
          path,
          fileType: null,
          intent: placement === 'default-target' ? 'default' : 'explicit',
          ...(placement === 'split' ? { split: true } : {}),
          ...(placement === 'beside' ? { beside: { groupId: home, side: 'after' } } : {}),
          ...(placement === 'default-target' ? { reuseAcrossGroups: false } : {})
        }
        await opener.open!(request, f.host)
        const independent = f.documents.activeTab()!
        expect(f.host.fail).not.toHaveBeenCalled()
        expect(independent.kind).toBe(kind)
        expect(independent.id).not.toBe(original.id)
        expect(f.documents.focusedGroupId()).toBe(target)
        expect(f.documents.groupStore.getGroup(target)?.tabIds).toContain(independent.id)
        expect(f.documents.groupStore.getGroup(home)?.tabIds).toContain(original.id)
        expect(originalGroup.tabIds).toEqual(expect.arrayContaining([original.id, peer.id]))
        expect(originalGroup.tabIds).toHaveLength(2)
        expect(f.documents.getResource(path)).toBe(source)
        if (!isSourceDocumentTab(independent) || !isSourceDocumentTab(original))
          throw new Error('Expected canonical source editor views')
        expect(f.documents.resources.documentsWithin(path)).toEqual([source])
        expect(source.source.value).toBe('{"draft":true}')
        expect(source.dirty.value).toBe(true)
        await opener.open!({ path, fileType: null, intent: 'explicit' }, f.host)
        expect(f.documents.activeTab()?.id).toBe(independent.id)
        // An ordinary open from a third pane still activates the existing grouped view.
        f.documents.createGroupBeside(target, 'after')
        await opener.open!({ path, fileType: null, intent: 'default' }, f.host)
        expect(f.documents.activeTab()?.id).toBe(original.id)
        expect(f.documents.focusedGroupId()).toBe(home)
        expect(f.documents.tabs().filter(tab => tab.kind === kind)).toHaveLength(2)
        expect(f.documents.getResource(path)).toBe(source)
        expect(f.readText).toHaveBeenCalledOnce()
      }
    }
  )

  it('publishes the latest canonical edit rather than disk bytes arriving later', async () => {
    const disk = Promise.withResolvers<string>()
    const f = fixture(vi.fn(() => disk.promise))
    const opened = vi.fn()
    const pending = openSourceDocument(f.host, 'same.json', 'Open failed', opened)
    await vi.waitFor(() => expect(f.readText).toHaveBeenCalled())
    f.documents.openInBackground({ path: 'same.json', content: '{"latest":true}', dirty: true })
    disk.resolve('{}')
    await pending
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({ content: '{"latest":true}', dirty: true }),
      f.documents
    )
  })

  it.each(['project', 'activation', 'cancel'] as const)(
    'discards delayed opens after %s replacement',
    async replacement => {
      const disk = Promise.withResolvers<string>()
      const f = fixture(vi.fn(() => disk.promise))
      const opened = vi.fn()
      let current = true
      const pending = openSourceDocument(f.host, 'same.json', 'Open failed', opened, {
        isCurrent: () => current
      })
      await vi.waitFor(() => expect(f.readText).toHaveBeenCalled())
      if (replacement === 'project') f.replace()
      if (replacement === 'activation') await f.documents.disposeActivation()
      if (replacement === 'cancel') current = false
      disk.resolve('{}')
      await pending
      expect(opened).not.toHaveBeenCalled()
      expect(f.host.placeEditor).not.toHaveBeenCalled()
      expect(f.host.showEditor).not.toHaveBeenCalled()
      expect(f.host.fail).not.toHaveBeenCalled()
    }
  )

  it('does not publish errors from retired source opens', async () => {
    const disk = Promise.withResolvers<string>()
    const f = fixture(vi.fn(() => disk.promise))
    const pending = openSourceDocument(f.host, 'same.json', 'Open failed', vi.fn())
    await vi.waitFor(() => expect(f.readText).toHaveBeenCalled())
    f.replace()
    disk.reject(new Error('old storage failed'))
    await pending
    expect(f.host.fail).not.toHaveBeenCalled()
  })
})
