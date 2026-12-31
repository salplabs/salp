import { expect, it, vi } from 'vite-plus/test'
import {
  captureOwnedOperation,
  isOperationRetired,
  OperationRetiredError
} from './capturedOperation'
import { WorkspaceController } from './workspaceController'

function capture() {
  let current = true
  const owner = {}
  const operation = captureOwnedOperation({ owner, generation: 4, isCurrent: () => current })
  return {
    operation,
    owner,
    replace() {
      current = false
    }
  }
}
it('captures owner/generation and classifies supersession separately from real failures', async () => {
  const f = capture()
  expect(f.operation.owner).toBe(f.owner)
  expect(f.operation.generation).toBe(4)
  const disk = new Error('disk read failed')
  await expect(
    f.operation.run(() => {
      throw disk
    })
  ).rejects.toBe(disk)
  expect(isOperationRetired(disk)).toBe(false)
  f.replace()
  expect(f.operation.isCurrent()).toBe(false)
  expect(f.operation.retirement).toBe('superseded')
  await expect(f.operation.run(() => 'obsolete')).rejects.toBeInstanceOf(OperationRetiredError)
})
it('takes several failures for a retirement only if none of them is a real one', () => {
  const retired = new OperationRetiredError('superseded')
  expect(isOperationRetired(new AggregateError([retired, retired]))).toBe(true)
  expect(isOperationRetired(new AggregateError([retired, new Error('disk')]))).toBe(false)
  expect(isOperationRetired(new AggregateError([]))).toBe(false)
})
it('aborts a cooperative read and rejects an uncancellable read without publishing a late answer', async () => {
  const f = capture()
  let finish!: (value: string) => void
  const publish = vi.fn()
  const read = f.operation
    .run(() => {
      expect(f.operation.signal.aborted).toBe(false)
      return new Promise<string>(resolve => {
        finish = resolve
      })
    })
    .then(publish)
  const rejected = expect(read).rejects.toMatchObject({
    name: 'AbortError',
    retirement: 'cancelled'
  })
  f.operation.cancel()
  await rejected
  expect(f.operation.signal.aborted).toBe(true)
  finish('too late')
  await Promise.resolve()
  expect(publish).not.toHaveBeenCalled()
})
it('releases only its own subscriptions/leases and owns cleanup idempotently', () => {
  const first = capture().operation,
    second = capture().operation
  const releaseFirst = vi.fn(),
    releaseSecond = vi.fn()
  const stop = first.own(releaseFirst)
  second.own(releaseSecond)
  first.dispose()
  first.dispose()
  stop()
  expect(releaseFirst).toHaveBeenCalledOnce()
  expect(releaseSecond).not.toHaveBeenCalled()
  expect(second.isCurrent()).toBe(true)
  second.dispose()
  expect(releaseSecond).toHaveBeenCalledOnce()
})

function emptyWorkspace() {
  return new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument() {
      throw new Error('unused')
    },
    readText: async () => ''
  })
}

it('retires owned work immediately on activation reset even if its transport never settles', async () => {
  const workspace = emptyWorkspace()
  const operation = workspace.captureOperation()
  const cleanup = vi.fn()
  operation.own(cleanup)
  const read = operation.run(() => new Promise<string>(() => {}))
  const rejected = expect(read).rejects.toThrow('Workspace operation is stale')
  workspace.reset()
  await rejected
  expect(operation.signal.aborted).toBe(true)
  expect(operation.retirement).toBe('superseded')
  expect(cleanup).toHaveBeenCalledOnce()
  workspace.close()
})
it.each([
  { action: 'reset', retirement: 'superseded' },
  { action: 'close', retirement: 'disposed' },
  { action: 'cancel', retirement: 'cancelled' },
  { action: 'dispose', retirement: 'disposed' },
  { action: 'consumer abort', retirement: 'cancelled' }
] as const)(
  'keeps workspace error and signal retirement consistent after $action',
  async ({ action, retirement }) => {
    const workspace = emptyWorkspace()
    const consumer = new AbortController()
    const operation = workspace.captureOperation(undefined, undefined, { signal: consumer.signal })
    const follower = captureOwnedOperation({
      owner: operation.owner,
      generation: operation.generation,
      isCurrent: () => true,
      signal: operation.signal
    })
    const reading = operation.run(() => new Promise<void>(() => {}))
    const following = follower.run(() => new Promise<void>(() => {}))
    const rejected = expect(reading).rejects.toMatchObject({
      retirement,
      message: 'Workspace operation is stale'
    })
    const rejectedFollower = expect(following).rejects.toMatchObject({ retirement })
    if (action === 'reset' || action === 'close') workspace[action]()
    else if (action === 'consumer abort') consumer.abort()
    else operation[action]()
    await Promise.all([rejected, rejectedFollower])
    expect(operation.retirement).toBe(retirement)
    expect(follower.retirement).toBe(retirement)
    workspace.close()
  }
)

it('does not claim cancellation or rollback of an already admitted write', async () => {
  const f = capture()
  let finish!: (value: string) => void
  const write = f.operation.runWrite(
    () =>
      new Promise<string>(resolve => {
        finish = resolve
      })
  )
  f.operation.dispose()
  finish('persisted')
  await expect(write).resolves.toBe('persisted')
  const notAdmitted = vi.fn()
  await expect(f.operation.runWrite(notAdmitted)).rejects.toBeInstanceOf(OperationRetiredError)
  expect(notAdmitted).not.toHaveBeenCalled()
})
it('preserves the genuine failure of a retired, accepted write for recovery', async () => {
  const f = capture()
  let fail!: (error: Error) => void
  const write = f.operation.runWrite(
    () =>
      new Promise<void>((_, reject) => {
        fail = reject
      })
  )
  f.operation.dispose()
  const disk = new Error('Cannot persist the admitted write')
  fail(disk)
  await expect(write).rejects.toBe(disk)
  expect(isOperationRetired(disk)).toBe(false)
})
it('allows the consumer signal to retire reads without retiring another consumer', async () => {
  const parent = new AbortController(),
    consumer = new AbortController()
  const first = captureOwnedOperation({
    owner: parent,
    generation: 1,
    isCurrent: () => true,
    signal: AbortSignal.any([parent.signal, consumer.signal])
  })
  const sibling = captureOwnedOperation({
    owner: parent,
    generation: 1,
    isCurrent: () => true,
    signal: parent.signal
  })
  const reading = first.run(() => new Promise<void>(() => {}))
  const rejected = expect(reading).rejects.toBeInstanceOf(OperationRetiredError)
  consumer.abort()
  await rejected
  expect(sibling.isCurrent()).toBe(true)
  sibling.dispose()
})

it('passes cancellation to a cooperative transport through its exposed signal', async () => {
  const f = capture(),
    cancelled = vi.fn()
  const reading = f.operation.run(
    () =>
      new Promise<void>((_, reject) => {
        f.operation.signal.addEventListener(
          'abort',
          () => {
            cancelled()
            reject(f.operation.signal.reason)
          },
          { once: true }
        )
      })
  )
  const rejected = expect(reading).rejects.toBeInstanceOf(OperationRetiredError)
  f.operation.cancel()
  await rejected
  expect(cancelled).toHaveBeenCalledOnce()
})

it.each(['dispose', 'external abort'] as const)(
  'releases every lease after a cleanup failure during %s',
  async retirement => {
    const parent = new AbortController()
    const report = vi.fn()
    const operation = captureOwnedOperation({
      owner: parent,
      generation: 1,
      isCurrent: () => true,
      signal: parent.signal,
      onCleanupError: report
    })
    const failure = new Error('First lease could not be released'),
      otherFailure = new Error('Third lease failed')
    const first = vi.fn(() => {
        throw failure
      }),
      second = vi.fn(),
      third = vi.fn(() => {
        throw otherFailure
      })
    const stop = operation.own(first)
    operation.own(second)
    operation.own(third)
    const read = operation.run(() => new Promise<void>(() => {}))
    const rejected = expect(read).rejects.toBeInstanceOf(OperationRetiredError)
    expect(() => (retirement === 'dispose' ? operation.dispose() : parent.abort())).not.toThrow()
    await rejected
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    expect(third).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ errors: [failure, otherFailure] })
    )
    operation.dispose()
    stop()
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    expect(third).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ errors: [failure, otherFailure] })
    )
  }
)

it('reports cleanup failures by default without obscuring retirement', () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const operation = capture().operation
    const failure = new Error('Lease cleanup failed')
    operation.own(() => {
      throw failure
    })
    operation.dispose()
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'Could not release captured operation resources',
      failure
    )
    expect(operation.retirement).toBe('disposed')
  } finally {
    report.mockRestore()
  }
})
