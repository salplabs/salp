import { savesText, unsaved } from '../../../test/savedFiles'
import { describe, expect, it, vi } from 'vitest'
import { bindProjectEditorServices } from './projectEditorServices'

describe('project editor service lifetime', () => {
  it('forwards the local readonly-file import action through the current project binding', async () => {
    const importExternalFile = vi.fn(async () => {})
    const binding = bindProjectEditorServices({ importExternalFile }, () => true)
    await binding.services.importExternalFile!('__vanilla__/source.json')
    expect(importExternalFile).toHaveBeenCalledWith('__vanilla__/source.json')
    binding.revoke()
    await expect(binding.services.importExternalFile!('__vanilla__/source.json')).rejects.toThrow(
      'closed'
    )
    expect(importExternalFile).toHaveBeenCalledTimes(1)
  })
  it('revokes retained IO callbacks and context lookup when their owner is replaced', async () => {
    let current = true
    const write = vi.fn()
    const publish = vi.fn()
    const context = { owner: 'first' }
    const binding = bindProjectEditorServices(
      { saveText: savesText(write), publishOverlay: publish, getContext: () => context },
      () => current
    )
    expect(binding.services.getContext?.('editor')).toBe(context)
    current = false
    await expect(binding.services.saveText?.(unsaved('same.json'), 'old')).rejects.toThrow('closed')
    await expect(binding.services.publishOverlay?.('same.json', 'old', true)).rejects.toThrow(
      'closed'
    )
    expect(binding.services.getContext?.('editor')).toBeNull()
    expect(write).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects delayed source reads and closes sessions created after their owner retired', async () => {
    const text = Promise.withResolvers<string>()
    const session = Promise.withResolvers<{ close: () => Promise<void> }>()
    const close = vi.fn(async () => undefined)
    const binding = bindProjectEditorServices(
      { readText: () => text.promise, openMcstructureSession: () => session.promise as never },
      () => true
    )
    const reading = binding.services.readText!('same.json')
    const opening = binding.services.openMcstructureSession!(new Uint8Array())
    const outcomes = Promise.allSettled([reading, opening])
    binding.revoke()
    text.resolve('old source')
    session.resolve({ close })
    expect((await outcomes).every(result => result.status === 'rejected')).toBe(true)
    expect(close).toHaveBeenCalledOnce()
  })

  it('releases subscriptions once and prevents already queued notifications from crossing activation', () => {
    let deliver!: (path: string) => void
    const release = vi.fn()
    const listener = vi.fn()
    const binding = bindProjectEditorServices(
      {
        subscribeProjectChanges: callback => {
          deliver = callback
          return release
        }
      },
      () => true
    )
    const unsubscribe = binding.services.subscribeProjectChanges!(listener)
    deliver('before.json')
    binding.revoke()
    deliver('after.json')
    unsubscribe()
    binding.revoke()
    expect(listener).toHaveBeenCalledExactlyOnceWith('before.json')
    expect(release).toHaveBeenCalledOnce()
  })
})

it('rebinds future calls while rejecting old requests, late retained sessions and queued notifications', async () => {
  const read = Promise.withResolvers<string>()
  const opening = Promise.withResolvers<{ close(): Promise<void> }>()
  const close = vi.fn(async () => undefined)
  const deliveries: Array<(path: string) => void> = []
  const releaseFirst = vi.fn()
  const releaseNext = vi.fn()
  const firstContext = { owner: 'first' }
  const nextContext = { owner: 'next' }
  let firstCurrent = true
  const binding = bindProjectEditorServices(
    {
      readText: () => read.promise,
      openMcstructureSession: () => opening.promise as never,
      getContext: () => firstContext,
      subscribeProjectChanges: listener => {
        deliveries.push(listener)
        return releaseFirst
      }
    },
    () => firstCurrent
  )
  const listener = vi.fn()
  const stop = binding.services.subscribeProjectChanges!(listener)
  const firstRead = binding.services.readText!('a.json')
  const firstOpen = binding.services.openMcstructureSession!(new Uint8Array())
  const oldResults = Promise.allSettled([firstRead, firstOpen])
  firstCurrent = false
  expect(binding.services.getContext!('model')).toBeNull()
  await expect(binding.services.readText!('a.json')).rejects.toThrow('closed')
  binding.rebind(
    {
      readText: async () => 'next',
      getContext: () => nextContext,
      subscribeProjectChanges: listener => {
        deliveries.push(listener)
        return releaseNext
      }
    },
    () => true
  )
  deliveries[0]!('old.json')
  deliveries[1]!('next.json')
  read.resolve('old')
  opening.resolve({ close })
  expect((await oldResults).every(result => result.status === 'rejected')).toBe(true)
  expect(close).toHaveBeenCalledOnce()
  expect(await binding.services.readText!('a.json')).toBe('next')
  expect(binding.services.getContext!('model')).toBe(nextContext)
  expect(listener).toHaveBeenCalledExactlyOnceWith('next.json')
  expect(releaseFirst).toHaveBeenCalledOnce()
  stop()
  binding.revoke()
  expect(releaseNext).toHaveBeenCalledOnce()
  expect(() => binding.rebind({ readText: async () => 'foreign' })).toThrow('closed')
})

it('lets running requests finish when newer services of the same session take over', async () => {
  const read = Promise.withResolvers<string>()
  const binding = bindProjectEditorServices({ readText: () => read.promise }, () => true)
  const running = binding.services.readText!('a.json')
  binding.rebind({ readText: async () => 'next' })
  read.resolve('first')
  expect(await running).toBe('first')
  expect(await binding.services.readText!('a.json')).toBe('next')
})

it('forwards canonical workspace identity only while its authored owner is current', () => {
  const first = { id: 'workspace-one', fs: {} }
  const second = { id: 'workspace-two', fs: {} }
  const binding = bindProjectEditorServices({ authoredProject: first }, () => true)
  expect(binding.services.authoredProject).toBe(first)
  binding.rebind({ authoredProject: second })
  expect(binding.services.authoredProject).toBe(second)
  binding.revoke()
  expect(binding.services.authoredProject).toBeUndefined()
})
