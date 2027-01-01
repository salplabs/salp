import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { expect, it } from 'vitest'
import { createProjectDocumentResource } from './documentResource'

it('keeps the draft and disk baseline through conflicts, undo and recovery', async () => {
  let saved = 'original'
  const file = createProjectDocumentResource({
    identity: 'document:text:notes.txt',
    file: { path: 'notes.txt' },
    services: editorServices({
      saveText: savesText((_, source) => {
        saved = source
        return true
      })
    })
  })
  const steps = [
    ['open', () => file.load(saved), 'original', false, 'original', null],
    ['edit', () => file.commit('mine'), 'mine', true, 'original', null],
    ['save', file.save, 'mine', false, 'mine', null],
    ['outside change', () => file.applyExternal('new'), 'new', false, 'new', null],
    ['edit again', () => file.commit('draft'), 'draft', true, 'new', null],
    ['conflict', () => file.applyExternal('theirs'), 'draft', true, 'new', 'theirs'],
    ['keep mine', () => file.resolveConflict(false), 'draft', true, 'theirs', null],
    ['undo', file.undo, 'new', true, 'theirs', null],
    ['recover', () => file.restoreDraft('lost', 'theirs', 'now'), 'lost', true, 'theirs', 'now'],
    ['accept disk', () => file.resolveConflict(true), 'now', false, 'now', null]
  ] as const
  try {
    for (const [step, run, source, dirty, baseline, externalSourceText] of steps) {
      await run()
      expect(file.snapshot(), step).toMatchObject({
        source,
        dirty,
        sourceConflict: externalSourceText !== null,
        externalSourceText,
        recovered: step === 'recover'
      })
      expect(file.diskBaseline(), step).toBe(baseline)
    }
    expect(saved).toBe('mine')
  } finally {
    file.dispose()
  }
})

async function pendingSave() {
  const disk = { text: 'initial' }
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    file: { path: 'a' },
    initialSource: disk.text,
    services: editorServices({
      saveText: savesText(async (_path, source) => {
        started.resolve()
        await finish.promise
        disk.text = source
      }),
      readExternalText: async () => disk.text
    })
  })
  await resource.commit('saved', { allowInvalid: true })
  const save = resource.save()
  await started.promise
  return { disk, resource, save, finishSave: finish.resolve }
}

it('checks the requested revision after flushing queued edits, even if the text matches again', async () => {
  const writes: string[] = []
  const resource = createProjectDocumentResource({
    identity: 'document:text:config.json',
    file: { path: 'config.json' },
    initialSource: '{}',
    services: editorServices({
      saveText: savesText(async (_path, source) => {
        writes.push(source)
      })
    })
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
    if (operation.endsWith('transform')) await resource.edit(() => 'newest')
    else await resource.commit('newest', { allowInvalid: true })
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
    file: { path: 'a' },
    initialSource: 'initial',
    services: editorServices({
      saveText: savesText(async () => {
        started()
        await new Promise<void>(resolve => {
          finishSave = resolve
        })
      })
    })
  })
  await resource.commit('saved', { allowInvalid: true })
  const save = resource.save()
  await saving
  const edit = resource.commit('edited', { allowInvalid: true })
  await resource.flushEdits()
  expect(resource.snapshot().source).toBe('edited')
  finishSave()
  await Promise.all([save, edit])
  expect(await resource.undo()).toBe(true)
  expect(resource.source.value).toBe('saved')
  expect(resource.dirty.value).toBe(false)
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
      file: { path: 'a' },
      initialSource: disk,
      services: editorServices({
        saveText: savesText(async (_path, source) => {
          started.resolve()
          await finish.promise
          disk = source
        }),
        readExternalText: async () => disk
      })
    })
    await resource.commit('saved', { allowInvalid: true })
    if (action === 'undo') {
      disk = 'outside'
      await resource.applyExternal(disk)
      await resource.resolveConflict(false)
    }
    const save = resource.save()
    await started.promise
    const draft = action === 'undo' ? 'initial' : 'edited'
    await resource.commit(draft, { allowInvalid: true })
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
    expect(resource.hasUnsavedChangesNow!()).toBe(true)
    expect(await resource.applyExternal('later')).toBe('conflict')
    resource.dispose()
  }
)

it('keeps Undo dirty after Keep Mine moves the disk baseline', async () => {
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    file: { path: 'a' },
    initialSource: 'original',
    services: editorServices({})
  })
  await resource.commit('edited', { allowInvalid: true })
  expect(await resource.applyExternal('outside')).toBe('conflict')
  expect(await resource.resolveConflict(false)).toBe(true)
  expect(await resource.undo()).toBe(true)
  expect(resource.source.value).toBe('original')
  expect(resource.dirty.value).toBe(true)
  expect(await resource.applyExternal('later')).toBe('conflict')
  resource.dispose()
})

it('starts a clean history on invalid external JSON', async () => {
  const resource = createProjectDocumentResource({
    identity: 'document:text:example.json',
    file: { path: 'example.json' },
    initialSource: '{}',
    services: editorServices({ saveText: savesText(async () => true) })
  })
  resource.readJson()
  await resource.flush()
  expect(await resource.commit('{"saved":true}')).toBe(true)
  expect(await resource.save()).toBe(true)
  expect(await resource.applyExternal('{')).toBe('applied')
  expect(resource.snapshot().sourceError).toBeTruthy()
  expect(resource.snapshot().parsed).toBeNull()
  expect(resource.read().parsed).toEqual({ saved: true })
  expect(await resource.undo()).toBe(false)
  expect(resource.diskBaseline()).toBe('{')
  expect(resource.source.value).toBe('{')
  expect(resource.dirty.value).toBe(false)
  expect(await resource.applyExternal('{"valid":true}')).toBe('applied')
  expect(resource.sourceConflict.value).toBe(false)
  expect(resource.snapshot().sourceError).toBeNull()
  resource.dispose()
})

it.each([false, true])(
  'keeps an explicit revert queued after a matching read (saving %s)',
  async saving => {
    let disk = 'initial'
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const resource = createProjectDocumentResource({
      identity: 'document:text:a',
      file: { path: 'a' },
      initialSource: disk,
      services: editorServices({
        saveText: savesText(async (_path, source) => {
          started.resolve()
          await finish.promise
          disk = source
        }),
        readExternalText: async () => disk
      })
    })
    await resource.commit('saved', { allowInvalid: true })
    const save = saving && resource.save()
    if (save) await started.promise
    expect(await resource.applyExternal('conflict')).toBe('conflict')
    const reservation = resource.reserveTransaction()
    await reservation.ready
    const edit = resource.commit('draft', { allowInvalid: true })
    disk = 'draft'
    const matching = resource.applyExternal(disk)
    const revert = resource.revert()
    reservation.release()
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

it('has no changes after an undo back to what was saved while somebody typed', async () => {
  const { resource, save, finishSave } = await pendingSave()
  await resource.commit('typed on', { allowInvalid: true })
  finishSave()
  expect(await save).toBe(false)
  expect(resource.snapshot()).toMatchObject({ source: 'typed on', dirty: true })
  await resource.undo()
  expect(resource.snapshot()).toMatchObject({ source: 'saved', dirty: false })
  await resource.undo()
  expect(resource.snapshot()).toMatchObject({ source: 'initial', dirty: true })
  resource.dispose()
})

it('has no changes once another window has saved the same text', async () => {
  const overlays: { source: string; dirty: boolean }[] = []
  const resource = createProjectDocumentResource({
    identity: 'document:text:a',
    file: { path: 'a' },
    initialSource: 'initial',
    services: editorServices({
      publishOverlay: async (_path, source, dirty) => {
        overlays.push({ source: source.toString(), dirty })
      }
    })
  })
  await resource.restoreDraft('draft', 'initial', 'initial')
  expect(resource.snapshot()).toMatchObject({ dirty: true, recovered: true })
  expect(await resource.applyExternal('draft')).toBe('ignored')
  expect(resource.snapshot()).toMatchObject({ source: 'draft', dirty: false, recovered: false })
  expect(overlays.at(-1)).toEqual({ source: 'draft', dirty: false })
  resource.dispose()
})

it('has no conflict left once the file is known to hold the draft', async () => {
  const file = createProjectDocumentResource({
    identity: 'document:text:a.ts',
    file: { path: 'a.ts' },
    initialSource: 'original',
    services: editorServices({ saveText: savesText(async () => true) })
  })
  await file.commit('edited')
  expect(await file.applyExternal('outside')).toBe('conflict')
  file.markClean()
  expect(file.snapshot().sourceConflict).toBe(false)
  await file.commit('edited again')
  expect(await file.save()).toBe(true)
  file.dispose()
})
