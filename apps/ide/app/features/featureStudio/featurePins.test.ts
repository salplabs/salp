import { describe, expect, it, vi } from 'vitest'
import type { FeatureBaseRef } from '~/project/featurePlanning'
import { createFeaturePinStore, PIN_LIMIT } from './featurePins'

const pin = (path: string, extra: Partial<FeatureBaseRef> = {}): FeatureBaseRef => ({
  kind: 'entity',
  source: 'vanilla',
  path,
  ...extra
})

/** A pins file in memory: null is missing. */
function memoryFile(initial: string | null = null) {
  const file = { source: initial, writes: [] as string[] }
  const store = createFeaturePinStore({
    read: async () => {
      if (file.source === null) throw new DOMException('missing', 'NotFoundError')
      return file.source
    },
    write: async source => {
      file.writes.push(source)
      file.source = source
    }
  })
  return { file, store }
}

describe('Pinned features file', () => {
  it('has no pins while the file is missing', async () => {
    const { store } = memoryFile()
    expect(await store.read()).toEqual([])
  })

  it('writes version 1 with each pin’s kind, source and path only', async () => {
    const { file, store } = memoryFile()
    const extra = { ...pin('a.json'), displayName: 'A' } as FeatureBaseRef
    await store.update(() => [extra, pin('b.json', { source: 'project' })])
    expect(file.source!.endsWith('\n')).toBe(true)
    expect(JSON.parse(file.source!)).toEqual({
      version: 1,
      pins: [pin('a.json'), pin('b.json', { source: 'project' })]
    })
    expect(await store.read()).toEqual([pin('a.json'), pin('b.json', { source: 'project' })])
  })

  it('drops unreadable and repeated entries, keeping the file order', async () => {
    const { store } = memoryFile(
      JSON.stringify({
        version: 1,
        pins: [
          pin('b.json'),
          { kind: '', source: 'vanilla', path: 'x.json' },
          { kind: 'entity', source: 'elsewhere', path: 'y.json' },
          { kind: 'entity', source: 'vanilla', path: '' },
          { kind: 'entity', source: 'vanilla', path: 'z'.repeat(1025) },
          'a.json',
          null,
          pin('a.json'),
          pin('b.json'),
          pin('b.json', { kind: 'item' })
        ]
      })
    )
    expect(await store.read()).toEqual([
      pin('b.json'),
      pin('a.json'),
      pin('b.json', { kind: 'item' })
    ])
  })

  it('reads and writes at most the pin limit', async () => {
    const many = Array.from({ length: PIN_LIMIT + 10 }, (_, index) => pin(`p${index}.json`))
    const { file, store } = memoryFile(JSON.stringify({ version: 1, pins: many }))
    expect(await store.read()).toHaveLength(PIN_LIMIT)
    await store.update(() => many)
    expect(JSON.parse(file.source!).pins).toHaveLength(PIN_LIMIT)
  })

  it('keeps a file it cannot read as it is', async () => {
    const { file, store } = memoryFile('{broken')
    await expect(store.read()).rejects.toThrow(
      'Pinned features file is not valid JSON. Its contents were preserved.'
    )
    for (const source of [
      JSON.stringify({ version: 2, pins: [] }),
      JSON.stringify({ pins: [] }),
      JSON.stringify({ version: 1, pins: {} }),
      JSON.stringify([pin('a.json')])
    ]) {
      file.source = source
      await expect(store.read()).rejects.toThrow(
        'Pinned features file uses an unsupported format. Its contents were preserved.'
      )
    }
    expect(file.writes).toEqual([])
  })

  it('rejects other read failures', async () => {
    const store = createFeaturePinStore({
      read: () => Promise.reject(new Error('Permission denied')),
      write: async () => {}
    })
    await expect(store.read()).rejects.toThrow('Permission denied')
  })

  it('writes one at a time in call order, also after a failed write', async () => {
    const started: string[] = []
    const finish: Array<() => void> = []
    let fail = true
    const store = createFeaturePinStore({
      read: () => Promise.reject(new DOMException('missing', 'NotFoundError')),
      write: source =>
        new Promise<void>((resolve, reject) => {
          started.push(
            JSON.parse(source)
              .pins.map((entry: FeatureBaseRef) => entry.path)
              .join()
          )
          finish.push(() => {
            if (fail) {
              fail = false
              reject(new Error('disk full'))
            } else resolve()
          })
        })
    })
    const first = store.update(() => [pin('a.json')])
    const second = store.update(() => [pin('b.json')])
    await vi.waitFor(() => expect(started).toEqual(['a.json']))
    finish.shift()!()
    await expect(first).rejects.toThrow('disk full')
    await vi.waitFor(() => expect(started).toEqual(['a.json', 'b.json']))
    finish.shift()!()
    await expect(second).resolves.toEqual([pin('b.json')])
  })

  it('changes the pins on disk, keeping pins changed outside the IDE', async () => {
    const { file, store } = memoryFile(JSON.stringify({ version: 1, pins: [pin('a.json')] }))
    expect(await store.read()).toEqual([pin('a.json')])
    // A pull adds a pin after the IDE read the file.
    file.source = JSON.stringify({ version: 1, pins: [pin('a.json'), pin('pulled.json')] })
    expect(await store.update(pins => [...pins, pin('b.json')])).toEqual([
      pin('a.json'),
      pin('pulled.json'),
      pin('b.json')
    ])
    expect(JSON.parse(file.source!).pins).toEqual([
      pin('a.json'),
      pin('pulled.json'),
      pin('b.json')
    ])
  })

  it('leaves the file untouched when a change keeps the pins', async () => {
    const { file, store } = memoryFile(JSON.stringify({ version: 1, pins: [pin('a.json')] }))
    expect(await store.update(() => null)).toEqual([pin('a.json')])
    expect(file.writes).toEqual([])
  })
})
