import { savesWith } from '../../../test/savedFiles'
import { whenSettled as settled } from '~/runtime/settled'
import { createEffect, createRoot } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { createDocumentResource } from './documentResource'
import type { DocumentResourceOptions } from './editorResourceTypes'
import { ParsedValue } from './parsedValue'

const owners: Array<() => void> = []
afterEach(() => {
  owners
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.useRealTimers()
  vi.restoreAllMocks()
})
function owned<T>(create: () => T): T {
  return createRoot(dispose => {
    owners.push(dispose)
    return create()
  })
}
function ownedJson(options: DocumentResourceOptions) {
  const resource = owned(() => createDocumentResource(options))
  resource.readJson()
  return resource
}
it('keeps an immediate transaction draft and publishes an atomic native document snapshot', async () => {
  const resource = ownedJson({
    identity: 'native-draft',
    initialSource: '0'
  })
  await resource.flush()
  const history = resource.history
  const seen: Array<{ source: string; parsed: unknown; dirty: boolean }> = []
  owned(() =>
    createEffect(resource.read, state => {
      seen.push({ source: state.source, parsed: state.parsed, dirty: state.dirty })
    })
  )
  await settled()
  const before = resource.read()
  expect(resource.stageSource('1', resource.snapshot().revision)).toBe(true)
  expect(resource.snapshot()).toMatchObject({
    source: '1',
    dirty: true,
    revision: before.revision + 1
  })
  expect(resource.read()).toBe(before)
  expect(resource.canStageSource(before.revision)).toBe(false)
  await resource.publishSource()
  expect(resource.read()).toMatchObject({ source: '1', parsed: 1, dirty: true })
  expect(resource.history).toBe(history)
  await resource.undo()
  expect(resource.read()).toMatchObject({ source: '0', parsed: 0, dirty: false })
  expect(seen.some(state => state.source === '1' && state.parsed === 1 && state.dirty)).toBe(true)
})

it('aborts the initial read on retirement and refuses queued edits without late publication', async () => {
  const answer = Promise.withResolvers<string>()
  let signal!: AbortSignal
  const publish = vi.fn()
  const resource = ownedJson({
    identity: 'native-cancel',
    initialSource: '0',
    initialRead: cancellation => {
      signal = cancellation
      return answer.promise
    },
    onOverlay: publish
  })
  const reservation = resource.reserveTransaction()
  await reservation.ready
  const edit = resource.commit('1')
  resource.dispose()
  expect(signal.aborted).toBe(true)
  reservation.release()
  await expect(edit).resolves.toBe(false)
  await expect(resource.flush()).resolves.toBeUndefined()
  answer.resolve('2')
  await Promise.resolve()
  expect(resource.snapshot()).toMatchObject({ source: '0', parsed: 0, dirty: false })
  expect(publish).not.toHaveBeenCalled()
})

async function numberDocument() {
  const publish = vi.fn()
  const resource = ownedJson({
    identity: 'native-retry',
    path: 'BP/number.json',
    initialSource: '0',
    onOverlay: publish
  })
  await resource.flush()
  async function retry() {
    await expect(resource.commit('1')).resolves.toBe(true)
    expect(resource.read()).toMatchObject({ source: '1', parsed: 1, error: null, dirty: true })
    expect(resource.history.undoSize).toBe(1)
  }
  return { resource, publish, retry }
}

it('keeps the previous revision when a strict replacement is broken', async () => {
  const { resource, publish, retry } = await numberDocument()
  await expect(resource.commit('{')).resolves.toBe(false)
  expect(resource.snapshot()).toMatchObject({
    source: '0',
    parsed: 0,
    error: 'This file is not valid JSON.',
    dirty: false
  })
  expect(resource.history.undoSize).toBe(0)
  expect(publish).not.toHaveBeenCalled()
  await retry()
  expect(publish).toHaveBeenCalledOnce()
})

it('reads a file again after a load that was broken', async () => {
  const { resource, retry } = await numberDocument()
  await expect(resource.load('{')).resolves.toBe(false)
  expect(resource.snapshot()).toMatchObject({ source: '{', parsed: null })
  expect(resource.snapshot().sourceError).toBeTruthy()
  await expect(resource.load('0', true)).resolves.toBe(true)
  expect(resource.snapshot()).toMatchObject({ source: '0', parsed: 0, error: null })
  await retry()
})

it('owns the initial project read and ignores its late failure after disposal', async () => {
  let rejectRead!: (cause: unknown) => void
  let signal!: AbortSignal
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-project-read',
      initialRead: cancellation => {
        signal = cancellation
        return new Promise((_resolve, reject) => {
          rejectRead = reject
        })
      }
    })
  )
  resource.readJson()
  expect(resource.hasPendingWork!()).toBe(true)
  resource.dispose()
  expect(signal.aborted).toBe(true)
  await resource.flush()
  rejectRead(new Error('departed source unavailable'))
  await Promise.resolve()
  expect(resource.snapshot()).toMatchObject({ source: '', parsed: null, error: null, dirty: false })
  expect(resource.hasPendingWork!()).toBe(false)
})

it('announces accepted edits synchronously without treating initial reads or saves as edits', async () => {
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-admission',
      initialSource: '0',
      save: savesWith(() => {})
    })
  )
  const admitted = vi.fn()
  const release = resource.subscribeEdits!(admitted)
  expect(resource.hasPendingEdits!()).toBe(false)
  await resource.flush()
  expect(admitted).not.toHaveBeenCalled()
  const reservation = resource.reserveTransaction()
  await reservation.ready
  const edit = resource.commit('1')
  expect(admitted).toHaveBeenCalledOnce()
  expect(resource.hasPendingEdits!()).toBe(true)
  expect(resource.hasUnsavedChangesNow!()).toBe(true)
  expect(resource.snapshot().dirty).toBe(false)
  reservation.release()
  await edit
  expect(resource.hasPendingEdits!()).toBe(false)
  await resource.save()
  resource.markClean()
  await resource.load('2', true)
  expect(admitted).toHaveBeenCalledOnce()
  await resource.edit(() => null)
  await resource.restoreDraft('3', '2', '2')
  expect(admitted).toHaveBeenCalledTimes(3)
  release()
  release()
  resource.dispose()
  await expect(resource.commit('4')).resolves.toBe(false)
  expect(admitted).toHaveBeenCalledTimes(3)
})

it('reports an active initial read failure and keeps the document editable', async () => {
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-read-failure',
      initialSource: '0',
      initialRead: async () => {
        throw new Error('project read unavailable')
      }
    })
  )
  resource.readJson()
  await resource.flush()
  expect(resource.snapshot()).toMatchObject({
    source: '0',
    parsed: 0,
    error: 'project read unavailable'
  })
  await expect(resource.commit('1')).resolves.toBe(true)
  expect(resource.snapshot()).toMatchObject({ source: '1', parsed: 1, error: null, dirty: true })
})

it('keeps projections readonly and guards explicit error and conflict commands by resource lifetime and revision', async () => {
  const resource = ownedJson({
    identity: 'native-readonly',
    initialSource: '0'
  })
  await resource.flush()
  expect(resource.value).toBe(resource.parsed)
  expect(Reflect.set(resource.source, 'value', 'bypass')).toBe(false)
  expect(Reflect.set(resource.revision, 'value', 99)).toBe(false)
  expect(resource.snapshot()).toMatchObject({ source: '0', revision: 1 })
  expect(resource.observeExternalSource('2')).toBe(false)
  await resource.commit('1')
  expect(await resource.applyExternal('2')).toBe('conflict')
  const revision = resource.snapshot().revision
  const admission = vi.fn()
  resource.subscribeEdits!(admission)
  resource.setEditError('field preparation failed')
  expect(resource.snapshot()).toMatchObject({
    editError: 'field preparation failed',
    source: '1',
    revision
  })
  expect(resource.observeExternalSource('3', revision + 1)).toBe(false)
  expect(resource.snapshot().externalSourceText).toBe('2')
  expect(resource.observeExternalSource('3', revision)).toBe(true)
  expect(resource.snapshot()).toMatchObject({
    source: '1',
    revision,
    externalSourceText: '3',
    sourceConflict: true
  })
  expect(admission).not.toHaveBeenCalled()
  await expect(resource.resolveConflict(true, revision)).resolves.toBe(true)
  expect(resource.snapshot()).toMatchObject({ source: '3', parsed: 3, dirty: false, error: null })
  resource.dispose()
  resource.setEditError('retired error')
  expect(resource.observeExternalSource('4')).toBe(false)
  expect(resource.snapshot()).toMatchObject({ source: '3', error: null })
})

it.each(['commit', 'load'] as const)(
  'does not let an older deferred parse cancel a newer strict %s',
  async operation => {
    vi.useFakeTimers()
    const parse = vi.spyOn(ParsedValue.prototype, 'refresh')
    const resource = ownedJson({
      identity: `native-deferred-${operation}`,
      initialSource: '0'
    })
    await resource.flush()
    await resource.commit('1', { allowInvalid: true, deferParse: true })
    const latest = operation === 'commit' ? resource.commit('2') : resource.load('2', true)
    await expect(latest).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    await resource.flush()
    expect(parse).toHaveBeenCalledTimes(3)
    expect(resource.snapshot()).toMatchObject({ source: '2', parsed: 2 })
  }
)

it.each(['baseline', 'draft'] as const)(
  'does not mutate recovery flags after disposal following the %s read',
  async phase => {
    const started = Promise.withResolvers<void>()
    const resource = ownedJson({
      identity: `native-recovery-cancel-${phase}`,
      initialSource: '2'
    })
    await resource.flush()
    resource.document.subscribe(({ after }) => {
      if (after.toString() === (phase === 'baseline' ? '0' : '1')) started.resolve()
    })
    const retired = started.promise.then(() => {
      resource.dispose()
      return resource.snapshot()
    })
    await expect(resource.restoreDraft('1', '0', '9')).resolves.toBe(false)
    expect(resource.snapshot()).toEqual(await retired)
  }
)
