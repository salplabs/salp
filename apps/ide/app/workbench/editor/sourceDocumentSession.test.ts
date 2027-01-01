import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDocumentResource, type DocumentResourceOptions } from '../resources/editorResources'

const resources: Array<{ dispose(): void }> = []
afterEach(() => {
  resources.splice(0).forEach(resource => resource.dispose())
})
function createTestDocumentResource<T>(options: Omit<DocumentResourceOptions<T>, 'identity'>) {
  const resource = createDocumentResource({ identity: 'test-document', ...options })
  resources.push(resource)
  return resource
}

describe('DocumentResource', () => {
  it('parses, overlays, and keeps history bounded', async () => {
    const overlays: Array<{ source: string; dirty: boolean }> = []
    const session = createTestDocumentResource<number>({
      historyLimit: 3,
      parse: async source => {
        const value = Number(source)
        if (!Number.isFinite(value)) throw new Error('invalid number')
        return value
      },
      onOverlay: overlay => {
        overlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })

    expect(await session.load('0', true)).toBe(true)
    expect(await session.commit('1')).toBe(true)
    expect(await session.commit('2')).toBe(true)
    expect(await session.commit('3')).toBe(true)
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('2')
    expect(session.dirty.value).toBe(true)
    expect(overlays.at(-1)).toEqual({ source: '2', dirty: true })
  })

  it('rejects invalid commits without changing the parsed document', async () => {
    const session = createTestDocumentResource<number>({
      parse: async source => {
        if (!/^\d+$/.test(source)) throw new Error('invalid')
        return Number(source)
      }
    })
    await session.load('1', true)
    expect(await session.commit('x')).toBe(false)
    expect(session.source.value).toBe('1')
    expect(session.value.value).toBe(1)
    expect(session.editError.value).toBe('invalid')
  })

  it('does not apply stale commits', async () => {
    let resolveParse: ((value: number) => void) | undefined
    let calls = 0
    const parse = vi.fn((source: string) => {
      calls++
      if (calls === 1) return Promise.resolve(1)
      return new Promise<number>(resolve => {
        resolveParse = () => resolve(Number(source))
      })
    })
    const session = createTestDocumentResource<number>({ parse })
    await session.load('1', true)
    const pending = session.commit('2', { isCurrent: () => false })
    await vi.waitFor(() => expect(resolveParse).toBeTypeOf('function'))
    resolveParse?.(2)
    expect(await pending).toBe(false)
    expect(session.source.value).toBe('1')
  })

  it('does not apply a commit that finishes after disposal', async () => {
    let releaseParse: ((value: number) => void) | undefined
    const session = createTestDocumentResource<number>({
      parse: async source =>
        new Promise(resolve => {
          releaseParse = () => resolve(Number(source))
        })
    })
    const pending = session.commit('2')
    await vi.waitFor(() => expect(releaseParse).toBeTypeOf('function'))

    session.dispose()
    releaseParse?.(2)

    expect(await pending).toBe(false)
    expect(session.source.value).toBe('')
    expect(session.value.value).toBeNull()
  })

  it('serializes rapid edits so history follows editor order', async () => {
    const session = createTestDocumentResource<number>({
      parse: async source => {
        await Promise.resolve()
        return Number(source)
      }
    })
    await session.load('0', true)

    const first = session.commit('1')
    const second = session.commit('2')
    await Promise.all([first, second])

    expect(session.source.value).toBe('2')
    expect(session.history.position).toBe(2)
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('1')
  })

  it('coalesces adjacent editor input groups into one undo step', async () => {
    const session = createTestDocumentResource<string>({
      parse: async source => source
    })
    await session.load('', true)

    await session.commit('a', { historyGroup: 'typing' })
    await session.commit('ab', { historyGroup: 'typing' })
    await session.commit('abc', { historyGroup: 'typing' })

    expect(session.history.position).toBe(1)
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('')
    expect(await session.redo()).toBe(true)
    expect(session.source.value).toBe('abc')
  })

  it('keeps raw editor text while its parsed projection is invalid', async () => {
    const session = createTestDocumentResource<{ value: number }>({
      parse: async source => JSON.parse(source) as { value: number }
    })
    await session.load('{"value":1}', true)

    expect(await session.commitSource('{', { historyGroup: 'typing' })).toBe(true)
    expect(session.source.value).toBe('{')
    // Invalid source keeps the last valid projection available to visual
    // consumers while the resource exposes the current parse error.
    expect(session.value.value).toEqual({ value: 1 })
    expect(session.sourceError.value).toBeTruthy()
    expect(session.dirty.value).toBe(true)

    expect(await session.commitSource('{"value":2}', { historyGroup: 'typing' })).toBe(true)
    expect(session.history.position).toBe(1)
    expect(session.value.value).toEqual({ value: 2 })
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('{"value":1}')
    expect(await session.redo()).toBe(true)
    expect(session.source.value).toBe('{"value":2}')
    expect(session.value.value).toEqual({ value: 2 })

    await session.commitSource('{', { historyGroup: 'typing' })
    expect(await session.undo()).toBe(true)
    expect(session.value.value).toEqual({ value: 2 })
    expect(await session.redo()).toBe(true)
    expect(session.value.value).toEqual({ value: 2 })
  })

  it('starts a new group after saving', async () => {
    const session = createTestDocumentResource<string>({
      parse: async source => source
    })
    await session.load('', true)

    await session.commit('a', { historyGroup: 'typing' })
    session.markClean()
    await session.commit('ab', { historyGroup: 'typing' })

    expect(session.history.position).toBe(2)
    expect(session.dirty.value).toBe(true)
    await session.undo()
    expect(session.source.value).toBe('a')
    expect(session.dirty.value).toBe(false)
  })

  it('does not move history when an undo becomes stale', async () => {
    const session = createTestDocumentResource<number>({
      parse: async source => Number(source)
    })
    await session.load('0', true)
    await session.commit('1')
    await session.commit('2')

    expect(await session.undo({ isCurrent: () => false })).toBe(false)
    expect(session.source.value).toBe('2')

    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('1')
  })

  it('resets history and the clean baseline for an authoritative reload', async () => {
    const session = createTestDocumentResource<number>({
      parse: async source => Number(source)
    })
    await session.load('0', true)
    await session.commit('1')
    session.markClean()

    expect(await session.load('3', true)).toBe(true)
    expect(session.source.value).toBe('3')
    expect(session.dirty.value).toBe(false)
  })

  it('centralizes external document updates and conflict resolution', async () => {
    const session = createTestDocumentResource<number>({ parse: async source => Number(source) })
    await session.load('1', true)

    expect(await session.applyExternal('2')).toBe('applied')
    expect(session.value.value).toBe(2)
    await session.commit('3')
    expect(await session.applyExternal('4')).toBe('conflict')
    expect(session.externalSourceText.value).toBe('4')
    expect(await session.resolveConflict(false)).toBe(true)
    expect(session.source.value).toBe('3')
    await session.applyExternal('4')
    expect(await session.resolveConflict(true)).toBe(true)
    expect(session.source.value).toBe('4')
    expect(session.dirty.value).toBe(false)
  })
})
