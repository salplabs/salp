import { expect, it } from 'vite-plus/test'
import { SerialQueue } from './index'

it('preserves immediate admission and serializes later operations through failures', async () => {
  const queue = new SerialQueue()
  const events: string[] = []
  let release!: () => void
  const first = queue.enqueue(async () => {
    events.push('first')
    await new Promise<void>(resolve => {
      release = resolve
    })
    throw new Error('failed')
  })
  const rejected = expect(first).rejects.toThrow('failed')
  const second = queue.enqueue(() => {
    events.push('second')
    return 2
  })
  expect(events).toEqual(['first'])
  release()
  await rejected
  expect(await second).toBe(2)
  await queue.flush()
  expect(events).toEqual(['first', 'second'])
  expect(queue.pending).toBeNull()
})

it('keeps deferred admission and flushes operations added while draining', async () => {
  const queue = new SerialQueue({ defer: true })
  const events: string[] = []
  const first = queue.enqueue(() => {
    events.push('first')
    void queue.enqueue(() => {
      events.push('second')
    })
  })
  expect(events).toEqual([])
  await queue.flush()
  await first
  expect(events).toEqual(['first', 'second'])
  expect(queue.pending).toBeNull()
})

it('reports synchronous failures through promises and remains usable', async () => {
  const queue = new SerialQueue()
  const failed = queue.enqueue(() => {
    throw new Error('sync failure')
  })
  await expect(failed).rejects.toThrow('sync failure')
  expect(await queue.enqueue(() => 'recovered')).toBe('recovered')
})

it('queues synchronous nested work behind the active operation and flushes it', async () => {
  const queue = new SerialQueue()
  const events: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let nested!: Promise<void>
  const first = queue.enqueue(() => {
    events.push('start')
    nested = queue.enqueue(async () => {
      events.push('nested')
      await gate
      events.push('done')
    })
    events.push('end')
  })
  expect(events).toEqual(['start', 'end'])
  await first
  expect(queue.pending).toBe(nested)
  const flush = queue.flush().then(() => {
    events.push('flushed')
  })
  await Promise.resolve()
  release()
  await flush
  expect(events).toEqual(['start', 'end', 'nested', 'done', 'flushed'])
  expect(queue.pending).toBeNull()
})
