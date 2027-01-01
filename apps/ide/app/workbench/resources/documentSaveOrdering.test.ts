import { expect, it } from 'vitest'
import { createProjectDocumentResource } from './documentResource'

async function pendingSave() {
  const disk = { text: 'initial' }
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    path: () => 'a',
    initialSource: disk.text,
    parse: async source => source,
    services: {
      saveText: async (_path, source) => {
        started.resolve()
        await finish.promise
        disk.text = source
      },
      readExternalText: async () => disk.text
    }
  })
  await resource.commitSource('saved')
  const save = resource.save()
  await started.promise
  return { disk, resource, save, finishSave: finish.resolve }
}

it('checks the requested revision after flushing queued edits, even if the text matches again', async () => {
  const writes: string[] = []
  const resource = createProjectDocumentResource({
    identity: 'document:text:config.json',
    path: () => 'config.json',
    initialSource: '{}',
    parse: async source => source,
    services: {
      saveText: async (_path, source) => {
        writes.push(source)
      }
    }
  })
  try {
    await resource.commit('{"a":1}')
    const expected = resource.snapshot()
    const save = resource.save(expected)
    const file = resource.document
    file.edit({ changes: [{ from: 0, to: 0, insert: file.text.create(' ') }] })
    file.edit({ changes: [{ from: 0, to: 1, insert: file.text.create('') }] })
    expect(await save).toBe(false)
    expect(writes).toEqual([])
    expect(resource.snapshot()).toMatchObject({ source: expected.source, dirty: true })
  } finally {
    resource.dispose()
  }
})

it('reads the completed disk write when revert follows an in-flight save', async () => {
  const { disk, resource, save, finishSave } = await pendingSave()
  const revert = resource.revert()
  finishSave()
  await Promise.all([save, revert])
  expect(resource.source.value).toBe(disk.text)
  expect(resource.source.value).toBe('saved')
  expect(resource.dirty.value).toBe(false)
  resource.dispose()
})

it('accepts the current disk contents when an in-flight save superseded a conflict snapshot', async () => {
  const { disk, resource, save, finishSave } = await pendingSave()
  disk.text = 'external'
  await resource.applyExternal(disk.text)
  const accept = resource.resolveConflict(true)
  finishSave()
  await Promise.all([save, accept])
  expect(resource.source.value).toBe(disk.text)
  expect(resource.source.value).toBe('saved')
  expect(resource.dirty.value).toBe(false)
  resource.dispose()
})

it.each(['revert', 'accept', 'revert-transform', 'accept-transform'] as const)(
  'keeps a later edit when %s waits behind a save',
  async operation => {
    const { disk, resource, save, finishSave } = await pendingSave()
    if (operation.startsWith('accept')) await resource.applyExternal('external')
    const reload = operation.startsWith('accept')
      ? resource.resolveConflict(true)
      : resource.revert()
    if (operation.endsWith('transform')) await resource.transform(() => 'newest')
    else await resource.commitSource('newest')
    finishSave()
    await save
    expect(await reload).toBe(false)
    expect(disk.text).toBe('saved')
    expect(resource.source.value).toBe('newest')
    expect(resource.dirty.value).toBe(true)
    resource.dispose()
  }
)

it('settles accepted edits without waiting for an in-flight save', async () => {
  let finishSave!: () => void
  let started!: () => void
  const saving = new Promise<void>(resolve => {
    started = resolve
  })
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    path: () => 'a',
    initialSource: 'initial',
    parse: async source => source,
    services: {
      saveText: async () => {
        started()
        await new Promise<void>(resolve => {
          finishSave = resolve
        })
      }
    }
  })
  await resource.commitSource('saved')
  const save = resource.save()
  await saving
  const edit = resource.commitSource('edited')
  await resource.flushEdits()
  expect(resource.snapshot().source).toBe('edited')
  finishSave()
  await Promise.all([save, edit])
  expect(await resource.undo()).toBe(true)
  expect(resource.source.value).toBe('saved')
  expect(await resource.applyExternal('conflict')).toBe('conflict')
  expect(await resource.applyExternal('saved')).toBe('ignored')
  expect(await resource.undo()).toBe(true)
  expect(resource.source.value).toBe('initial')
  expect(resource.dirty.value).toBe(true)
  expect(await resource.applyExternal('later')).toBe('conflict')
  resource.dispose()
})

it.each(['undo', 'accept', 'superseded', 'already cleared'] as const)(
  'protects a matching external read during an older save (%s)',
  async action => {
    let disk = 'initial'
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const resource = createProjectDocumentResource({
      identity: 'document:text:a',
      path: () => 'a',
      initialSource: disk,
      parse: async source => source,
      services: {
        saveText: async (_path, source) => {
          started.resolve()
          await finish.promise
          disk = source
        },
        readExternalText: async () => disk
      }
    })
    await resource.commitSource('saved')
    if (action === 'undo') {
      disk = 'outside'
      await resource.applyExternal(disk)
      await resource.resolveConflict(false)
    }
    const save = resource.save()
    await started.promise
    const draft = action === 'undo' ? 'initial' : 'edited'
    await resource.commitSource(draft)
    disk = 'conflict'
    expect(await resource.applyExternal(disk)).toBe('conflict')
    const queued =
      action === 'superseded' && resource.resolveConflict(true, resource.revision.value)
    disk = draft
    expect(await resource.applyExternal(disk)).toBe('ignored')
    expect(resource.sourceConflict.value).toBe(false)
    if (queued) expect(await resource.applyExternal('another conflict')).toBe('conflict')
    const accept =
      queued || (action !== 'undo' && resource.resolveConflict(true, resource.revision.value))
    if (action === 'already cleared')
      expect(await resource.applyExternal('new conflict')).toBe('conflict')
    finish.resolve()
    await save
    expect(disk).toBe('saved')
    if (accept) expect(await accept).toBe(false)
    else {
      expect(await resource.undo()).toBe(true)
      expect(await resource.undo()).toBe(true)
    }
    expect(resource.source.value).toBe(draft)
    expect(resource.hasUnsavedChanges!()).toBe(true)
    expect(await resource.applyExternal('later')).toBe('conflict')
    resource.dispose()
  }
)

it('keeps Undo dirty after Keep Mine moves the disk baseline', async () => {
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    path: () => 'a',
    initialSource: 'original',
    parse: async source => source
  })
  await resource.commitSource('edited')
  expect(await resource.applyExternal('outside')).toBe('conflict')
  expect(await resource.resolveConflict(false)).toBe(true)
  expect(await resource.undo()).toBe(true)
  expect(resource.source.value).toBe('original')
  expect(resource.dirty.value).toBe(true)
  expect(await resource.applyExternal('later')).toBe('conflict')
  resource.dispose()
})

it.each([false, true])(
  'starts a clean history on invalid external JSON (shared parser: %s)',
  async shared => {
    const resource = createProjectDocumentResource({
      identity: 'document:text:example.json',
      path: () => 'example.json',
      initialSource: '{}',
      parse: async source => JSON.parse(source),
      readValue: shared ? document => JSON.parse(document.text.toString()) : undefined,
      services: { saveText: async () => true }
    })
    await resource.flush()
    expect(await resource.commit('{"saved":true}')).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(await resource.applyExternal('{')).toBe('applied')
    expect(resource.snapshot().sourceError).toBeTruthy()
    expect(await resource.undo()).toBe(false)
    expect(resource.diskBaseline()).toBe('{')
    expect(resource.source.value).toBe('{')
    expect(resource.dirty.value).toBe(false)
    expect(await resource.applyExternal('{"valid":true}')).toBe('applied')
    expect(resource.sourceConflict.value).toBe(false)
    resource.dispose()
  }
)

it.each([false, true])(
  'keeps an explicit revert queued after a matching read (saving %s)',
  async saving => {
    let disk = 'initial'
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const parsing = Promise.withResolvers<void>()
    const parsed = Promise.withResolvers<void>()
    const resource = createProjectDocumentResource({
      identity: 'document:text:a',
      path: () => 'a',
      initialSource: disk,
      parse: async source => {
        if (source === 'draft') {
          parsing.resolve()
          await parsed.promise
        }
        return source
      },
      services: {
        saveText: async (_path, source) => {
          started.resolve()
          await finish.promise
          disk = source
        },
        readExternalText: async () => disk
      }
    })
    await resource.commitSource('saved')
    const save = saving && resource.save()
    if (save) await started.promise
    expect(await resource.applyExternal('conflict')).toBe('conflict')
    const edit = resource.commitSource('draft')
    await parsing.promise
    disk = 'draft'
    const matching = resource.applyExternal(disk)
    const revert = resource.revert()
    parsed.resolve()
    await edit
    expect(await matching).toBe('ignored')
    finish.resolve()
    await save
    expect(await revert).toBe(true)
    expect(resource.source.value).toBe(disk)
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  }
)
