import { describe, expect, it, vi } from 'vite-plus/test'
import { createDocumentResource } from '~/workbench/resources/editorResources'
import { publishOutsideChanges } from './outsideChanges'

function readers() {
  return {
    isCurrent: vi.fn(() => true),
    sources: { invalidate: vi.fn() },
    assets: { invalidateAsset: vi.fn() },
    thumbnails: { invalidate: vi.fn() },
    openText: vi.fn((_path: string): ReturnType<typeof createDocumentResource> | undefined => {
      return undefined
    }),
    openTextPaths: () => ['BP/a.json'],
    readText: vi.fn(async (_path: string) => 'new'),
    emitAssetChange: vi.fn(),
    markProjectIndexDirty: vi.fn()
  }
}

/** Readers with one file open in an editor. */
async function openFile(source: string) {
  const text = createDocumentResource({
    identity: 'BP/a.json'
  })
  await text.load(source, true)
  const all = readers()
  all.openText.mockImplementation(path => (path === 'BP/a.json' ? text : undefined))
  const change = () => publishOutsideChanges({ paths: ['BP/a.json'], everything: false }, all)
  return { all, text, change }
}

/** Pauses the update after the file was read and before it is applied to the document. */
function holdReplacement(text: ReturnType<typeof createDocumentResource>) {
  const pending = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const apply = text.applyExternal
  const finished = Promise.withResolvers<void>()
  vi.spyOn(text, 'applyExternal').mockImplementationOnce(async (...args) => {
    pending.resolve()
    await resume.promise
    return apply(...args).finally(() => finished.resolve())
  })
  return { pending: pending.promise, resume: resume.resolve, finished: finished.promise }
}

describe('changes of other programs', () => {
  it('reads the changed files again, after all of their old bytes are gone', () => {
    const all = readers()
    const paths = ['RP/textures/a.png', 'BP/items/b.json']
    publishOutsideChanges({ paths, everything: false }, all)
    expect(all.sources.invalidate.mock.calls).toEqual(paths.map(path => [path]))
    expect(all.emitAssetChange.mock.calls).toEqual([
      [{ path: 'RP/textures/a.png', kind: 'texture' }],
      [{ path: 'BP/items/b.json', kind: 'unknown' }]
    ])
    expect(all.sources.invalidate.mock.invocationCallOrder[1]).toBeLessThan(
      all.emitAssetChange.mock.invocationCallOrder[0]!
    )
    expect(all.markProjectIndexDirty).toHaveBeenCalledOnce()
    expect(all.assets.invalidateAsset).not.toHaveBeenCalled()
  })

  it('reads everything again when it is unknown what changed', () => {
    const all = readers()
    publishOutsideChanges({ paths: [], everything: true }, all)
    expect(all.sources.invalidate).toHaveBeenCalledExactlyOnceWith('')
    expect(all.assets.invalidateAsset).toHaveBeenCalledExactlyOnceWith()
    expect(all.thumbnails.invalidate).toHaveBeenCalledExactlyOnceWith()
    expect(all.markProjectIndexDirty).toHaveBeenCalledOnce()
    expect(all.emitAssetChange).not.toHaveBeenCalled()
  })

  it('shows the new text of an open file, and only then what is drawn from it', async () => {
    const { all, text, change } = await openFile('old')
    all.emitAssetChange.mockImplementation(() => expect(text.snapshot().source).toBe('new'))
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot()).toMatchObject({ source: 'new', dirty: false, sourceConflict: false })
    expect(text.observedDisk()).toBe('new')

    all.readText.mockResolvedValue('newer')
    all.emitAssetChange.mockReset()
    publishOutsideChanges({ paths: [], everything: true }, all)
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot().source).toBe('newer')
    text.dispose()
  })

  it('leaves unsaved edits alone, even those made during the read', async () => {
    const { all, text, change } = await openFile('old')
    await text.commit('mine', { allowInvalid: true })
    all.readText.mockResolvedValueOnce('theirs')
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot()).toMatchObject({ source: 'mine', dirty: true, sourceConflict: false })

    await text.undo()
    all.readText.mockImplementation(async () => {
      await text.commit('mine again', { allowInvalid: true })
      return 'new'
    })
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledTimes(2))
    expect(text.snapshot()).toMatchObject({ source: 'mine again', sourceConflict: false })
    text.dispose()
  })

  it('has nothing left to save once another program wrote the same text', async () => {
    const { all, text, change } = await openFile('old')
    await text.commit('same', { allowInvalid: true })
    all.readText.mockResolvedValue('same')
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot()).toMatchObject({ source: 'same', dirty: false })
    text.dispose()
  })

  it('shows the last of many changes, whichever read ends first', async () => {
    const { all, text, change } = await openFile('old')
    const reads: ((source: string) => void)[] = []
    all.readText.mockImplementation(() => new Promise(resolve => reads.push(resolve)))
    const shown = vi.fn()
    text.document.subscribe(shown)
    change()
    change()
    reads[1]!('second')
    await vi.waitFor(() => expect(text.snapshot().source).toBe('second'))
    reads[0]!('first')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(all.emitAssetChange).toHaveBeenCalledOnce()
    expect(text.snapshot().source).toBe('second')
    expect(shown).toHaveBeenCalledOnce()
    text.dispose()
  })

  it('drops a pending replacement when another program restores the original file', async () => {
    const { all, text, change } = await openFile('old')
    const held = holdReplacement(text)
    change()
    await held.pending
    all.readText.mockResolvedValue('old')
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    held.resume()
    await held.finished
    expect(text.snapshot().source).toBe('old')
    expect(text.observedDisk()).toBe('old')
    text.dispose()
  })

  it('takes a save of the editor for newer than a read that began before it', async () => {
    const { all, text, change } = await openFile('old')
    all.readText.mockImplementationOnce(async () => {
      await text.commit('saved', { allowInvalid: true })
      text.markClean()
      return 'old text'
    })
    all.readText.mockResolvedValueOnce('saved')
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot()).toMatchObject({ source: 'saved', dirty: false })
    text.dispose()
  })

  it('sends no preview to the next project when a cancelled read fails', async () => {
    const { all, text, change } = await openFile('old')
    all.readText.mockRejectedValue(new Error('Project operation is stale.'))
    change()
    all.isCurrent.mockReturnValue(false)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(all.emitAssetChange).not.toHaveBeenCalled()
    text.dispose()
  })

  it('drops the text and preview when the document closes during replacement', async () => {
    const { all, text, change } = await openFile('old')
    const held = holdReplacement(text)
    change()
    await held.pending
    all.openText.mockReturnValue(undefined)
    held.resume()
    await held.finished
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(text.snapshot().source).toBe('old')
    expect(all.emitAssetChange).not.toHaveBeenCalled()
    text.dispose()
  })

  it('keeps the text of a file that is gone', async () => {
    const { all, text, change } = await openFile('old')
    all.readText.mockRejectedValue(new Error('not found'))
    change()
    await vi.waitFor(() => expect(all.emitAssetChange).toHaveBeenCalledOnce())
    expect(text.snapshot()).toMatchObject({ source: 'old', dirty: false })
    text.dispose()
  })
})
