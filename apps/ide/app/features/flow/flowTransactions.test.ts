import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { FlowEditingSession } from './flowTransactions'

const documents: DocumentResource<string>[] = []
afterEach(() => {
  for (const document of documents.splice(0)) document.dispose()
})

function document(source: string) {
  const resource = createDocumentResource({
    identity: source,
    initialSource: source,
    parse: async value => value
  })
  documents.push(resource)
  return resource
}

function editing() {
  const source = document('before')
  const layout = document('before')
  const state = { document: source, editable: true, selection: 'before' }
  const conflict = vi.fn()
  const settle = vi.fn(async () => {})
  const session = new FlowEditingSession<string>({
    document: () => state.document,
    layout: () => layout,
    layoutSource: selection => selection,
    prepareSource: async () => {},
    view: selection => selection,
    restoreView: selection => {
      state.selection = selection
    },
    committed: () => {},
    editable: () => state.editable,
    capture: () => state.selection,
    restore: selection => {
      state.selection = selection
    },
    settle,
    conflict
  })
  return { source, state, session, settle, conflict }
}

describe('Flow editing session', () => {
  it('replays detached drafts and source edits through canonical source and sidecar transaction identities', async () => {
    const f = editing()
    const sourceUndo = vi.spyOn(f.source, 'undo')
    expect(
      await f.session.commit('after', 'before', () => {
        f.state.selection = 'after'
      })
    ).toBe(true)
    f.session.recordLocal('after', 'detached draft')
    f.state.selection = 'detached draft'

    expect(await f.session.undo()).toBe(true)
    expect(sourceUndo).not.toHaveBeenCalled()
    expect(f.source.source.value).toBe('after')
    expect(f.state.selection).toBe('after')
    expect(await f.session.undo()).toBe(true)
    expect(f.source.source.value).toBe('before')
    expect(f.state.selection).toBe('before')
    expect(await f.session.redo()).toBe(true)
    expect(f.source.source.value).toBe('after')
    expect(f.state.selection).toBe('after')
    expect(await f.session.redo()).toBe(true)
    expect(f.state.selection).toBe('detached draft')
    expect(f.session.canRedo).toBe(false)
  })

  it('rejects a queued snapshot after a source-editor change and plans functional edits against current text', async () => {
    const f = editing()
    let release!: () => void
    const blocked = f.session.serialize(
      () =>
        new Promise<void>(resolve => {
          release = resolve
        })
    )
    const stale = f.session.commit('stale canvas edit')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await f.source.commitSource('external edit')
    release()
    await blocked
    expect(await stale).toBe(false)
    expect(f.source.source.value).toBe('external edit')
    expect(f.conflict).toHaveBeenCalledOnce()
    expect(await f.session.commit(current => `${current}!`)).toBe(true)
    expect(f.source.source.value).toBe('external edit!')
  })

  it('cancels queued edits when their view retires before admission', async () => {
    const f = editing()
    const commit = vi.spyOn(f.source, 'transform')
    let release!: () => void
    const blocked = f.session.serialize(
      () =>
        new Promise<void>(resolve => {
          release = resolve
        })
    )
    const late = vi.fn()
    const pending = f.session.commit('after', 'before', late)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    f.state.editable = false
    release()
    await blocked
    expect(await pending).toBe(false)
    expect(commit).not.toHaveBeenCalled()
    expect(late).not.toHaveBeenCalled()
    expect(f.session.canUndo).toBe(false)
  })

  it('does not publish view selection or history into a replacement source document', async () => {
    const f = editing()
    const replacement = document('replacement')
    f.settle.mockImplementationOnce(async () => {
      f.state.document = replacement
    })
    const selectNewNode = vi.fn()
    expect(await f.session.commit('after', 'before', selectNewNode)).toBe(false)
    expect(f.source.source.value).toBe('before')
    expect(replacement.source.value).toBe('replacement')
    expect(selectNewNode).not.toHaveBeenCalled()
    expect(f.session.canUndo).toBe(false)
  })
})
