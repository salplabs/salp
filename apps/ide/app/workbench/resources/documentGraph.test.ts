import { whenSettled as settled } from '~/runtime/settled'
import { createEffect, createRoot } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { createDocumentResource, createProjectDocumentResource } from './documentResource'

const owners: Array<() => void> = []
afterEach(() => {
  owners
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.useRealTimers()
})
function owned<T>(create: () => T): T {
  return createRoot(dispose => {
    owners.push(dispose)
    return create()
  })
}
it('keeps an immediate transaction draft and publishes an atomic native document snapshot', async () => {
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-draft',
      initialSource: '0',
      readValue: doc => Number(doc.text.toString())
    })
  )
  await resource.flush()
  const history = resource.history
  const seen: Array<{ source: string; parsed: number | null; dirty: boolean }> = []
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
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-cancel',
      initialSource: '0',
      initialRead: cancellation => {
        signal = cancellation
        return answer.promise
      },
      onOverlay: publish,
      readValue: doc => Number(doc.text.toString())
    })
  )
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
  const read = vi.fn((source: string) => Number(source))
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-retry',
      initialSource: '0',
      readValue: doc => read(doc.text.toString()),
      onOverlay: publish
    })
  )
  await resource.flush()
  const failOnce = () =>
    read.mockImplementationOnce(() => {
      throw new Error('temporary parse failure')
    })
  async function retry(expected: string[]) {
    await expect(resource.commit('1')).resolves.toBe(true)
    expect(resource.read()).toMatchObject({ source: '1', parsed: 1, error: null, dirty: true })
    expect(read.mock.calls.map(([source]) => source)).toEqual(expected)
    expect(resource.history.undoSize).toBe(1)
  }
  return { resource, publish, failOnce, retry }
}

it('keeps the previous revision when a strict replacement fails its reader', async () => {
  const { resource, publish, failOnce, retry } = await numberDocument()
  failOnce()
  await expect(resource.commit('1')).resolves.toBe(false)
  expect(resource.snapshot()).toMatchObject({
    source: '0',
    parsed: 0,
    error: 'temporary parse failure',
    dirty: false
  })
  expect(resource.history.undoSize).toBe(0)
  expect(publish).not.toHaveBeenCalled()
  await retry(['0', '1', '1'])
  expect(publish).toHaveBeenCalledOnce()
})

it('rejects invalid candidates and retries a failed load for the same source', async () => {
  const { resource, failOnce, retry } = await numberDocument()
  await expect(resource.commit('{')).resolves.toBe(false)
  expect(resource.snapshot()).toMatchObject({
    source: '0',
    parsed: 0,
    error: 'This file is not valid JSON.',
    dirty: false
  })
  expect(resource.history.undoSize).toBe(0)
  failOnce()
  await expect(resource.load('1')).resolves.toBe(false)
  expect(resource.snapshot().sourceError).toBe('temporary parse failure')
  await expect(resource.load('0', true)).resolves.toBe(true)
  await retry(['0', '1', '0', '1'])
})

it('owns the initial project read and ignores its late failure after disposal', async () => {
  let rejectRead!: (cause: unknown) => void
  let signal!: AbortSignal
  const readValue = vi.fn(() => 0)
  const resource = owned(() =>
    createProjectDocumentResource({
      identity: 'native-project-read',
      path: () => 'number.txt',
      readValue,
      load: cancellation => {
        signal = cancellation!
        return new Promise((_resolve, reject) => {
          rejectRead = reject
        })
      }
    })
  )
  expect(resource.hasPendingWork!()).toBe(true)
  resource.dispose()
  expect(signal.aborted).toBe(true)
  await resource.flush()
  rejectRead(new Error('departed source unavailable'))
  await Promise.resolve()
  expect(resource.snapshot()).toMatchObject({ source: '', parsed: null, error: null, dirty: false })
  expect(resource.hasPendingWork!()).toBe(false)
  expect(readValue).not.toHaveBeenCalled()
})

it('announces accepted edits synchronously without treating initial reads or saves as edits', async () => {
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-admission',
      initialSource: '0',
      save: async () => {},
      readValue: doc => Number(doc.text.toString())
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
  expect(resource.hasUnsavedChanges!()).toBe(true)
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
    createProjectDocumentResource({
      identity: 'native-read-failure',
      path: () => 'number.txt',
      initialSource: '0',
      readValue: doc => Number(doc.text.toString()),
      load: async () => {
        throw new Error('project read unavailable')
      }
    })
  )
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
  const resource = owned(() =>
    createDocumentResource({
      identity: 'native-readonly',
      initialSource: '0',
      readValue: doc => Number(doc.text.toString())
    })
  )
  await resource.flush()
  expect(resource.value).toBe(resource.parsed)
  expect(Reflect.set(resource.source, 'value', 'bypass')).toBe(false)
  expect(Reflect.set(resource.revision, 'value', 99)).toBe(false)
  expect(resource.snapshot()).toMatchObject({ source: '0', revision: 1 })
  expect(resource.observeExternalSource('2')).toBe(false)
  await resource.commit('1')
  expect(resource.detectDiskConflict('2')).toBe(true)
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
    const read = vi.fn((source: string) => Number(source))
    const resource = owned(() =>
      createDocumentResource({
        identity: `native-deferred-${operation}`,
        initialSource: '0',
        readValue: doc => read(doc.text.toString())
      })
    )
    await resource.flush()
    await resource.commit('1', { allowInvalid: true, deferParse: true })
    const latest = operation === 'commit' ? resource.commit('2') : resource.load('2', true)
    await expect(latest).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    await resource.flush()
    expect(read.mock.calls).toEqual([['0'], ['1'], ['2']])
    expect(resource.snapshot()).toMatchObject({ source: '2', parsed: 2 })
  }
)

it.each(['baseline', 'draft'] as const)(
  'does not mutate recovery flags after disposal following the %s read',
  async phase => {
    const started = Promise.withResolvers<void>()
    let restoring = false
    const resource = owned(() =>
      createDocumentResource({
        identity: `native-recovery-cancel-${phase}`,
        initialSource: '0',
        readValue: doc => {
          const source = doc.text.toString()
          if (restoring && source === (phase === 'baseline' ? '0' : '1')) started.resolve()
          return Number(source)
        }
      })
    )
    await resource.flush()
    restoring = true
    const retired = started.promise.then(() => {
      resource.dispose()
      return resource.snapshot()
    })
    await expect(resource.restoreDraft('1', '0', '9')).resolves.toBe(false)
    expect(resource.snapshot()).toEqual(await retired)
  }
)
