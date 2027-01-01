import { afterEach, describe, expect, it } from 'vitest'
import {
  createDocumentResource,
  type DocumentResourceOptions
} from '~/workbench/resources/editorResources'

const resources: Array<{ dispose(): void }> = []
afterEach(() => {
  resources.splice(0).forEach(resource => resource.dispose())
})
function createTestDocumentResource(options: Omit<DocumentResourceOptions, 'identity'> = {}) {
  const resource = createDocumentResource({ identity: 'test-document', ...options })
  resources.push(resource)
  return resource
}

describe('DocumentResource', () => {
  it('parses, overlays, and keeps history bounded', async () => {
    const overlays: Array<{ source: string; dirty: boolean }> = []
    const session = createTestDocumentResource({
      historyLimit: 3,
      onOverlay: overlay => {
        overlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })

    expect(await session.load('0')).toBe(true)
    expect(await session.commit('1')).toBe(true)
    expect(await session.commit('2')).toBe(true)
    expect(await session.commit('3')).toBe(true)
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('2')
    expect(session.dirty.value).toBe(true)
    expect(overlays.at(-1)).toEqual({ source: '2', dirty: true })
  })

  it('rejects invalid commits without changing the parsed document', async () => {
    const session = createTestDocumentResource({ file: { path: 'BP/value.json' } })
    session.readJson()
    await session.load('1')
    expect(await session.commit('x')).toBe(false)
    expect(session.source.value).toBe('1')
    expect(session.value.value).toBe(1)
    expect(session.editError.value).toBe('This file is not valid JSON.')
  })

  it('does not apply stale commits', async () => {
    const session = createTestDocumentResource()
    await session.load('1')
    const reservation = session.reserveTransaction()
    await reservation.ready
    let current = true
    const pending = session.commit('2', { isCurrent: () => current })
    current = false
    reservation.release()
    expect(await pending).toBe(false)
    expect(session.source.value).toBe('1')
  })

  it('does not apply a commit that finishes after disposal', async () => {
    const session = createTestDocumentResource()
    session.readJson()
    const reservation = session.reserveTransaction()
    await reservation.ready
    const pending = session.commit('2')
    session.dispose()
    reservation.release()
    expect(await pending).toBe(false)
    expect(session.source.value).toBe('')
    expect(session.value.value).toBeNull()
  })

  it('serializes rapid edits so history follows editor order', async () => {
    const session = createTestDocumentResource()
    await session.load('0')

    const first = session.commit('1')
    const second = session.commit('2')
    await Promise.all([first, second])

    expect(session.source.value).toBe('2')
    expect(session.history.position).toBe(2)
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('1')
  })

  it('coalesces adjacent editor input groups into one undo step', async () => {
    const session = createTestDocumentResource()
    await session.load('')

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
    const session = createTestDocumentResource()
    session.readJson()
    await session.load('{"value":1}')

    expect(await session.commit('{', { allowInvalid: true, historyGroup: 'typing' })).toBe(true)
    expect(session.source.value).toBe('{')
    // Invalid source keeps the last valid projection available to visual
    // consumers while the resource exposes the current parse error.
    expect(session.value.value).toEqual({ value: 1 })
    expect(session.sourceError.value).toBeTruthy()
    expect(session.dirty.value).toBe(true)

    expect(
      await session.commit('{"value":2}', { allowInvalid: true, historyGroup: 'typing' })
    ).toBe(true)
    expect(session.history.position).toBe(1)
    expect(session.value.value).toEqual({ value: 2 })
    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('{"value":1}')
    expect(await session.redo()).toBe(true)
    expect(session.source.value).toBe('{"value":2}')
    expect(session.value.value).toEqual({ value: 2 })

    await session.commit('{', { allowInvalid: true, historyGroup: 'typing' })
    expect(await session.undo()).toBe(true)
    expect(session.value.value).toEqual({ value: 2 })
    expect(await session.redo()).toBe(true)
    expect(session.value.value).toEqual({ value: 2 })
  })

  it('starts a new group after saving', async () => {
    const session = createTestDocumentResource()
    await session.load('')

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
    const session = createTestDocumentResource()
    await session.load('0')
    await session.commit('1')
    await session.commit('2')

    expect(await session.undo({ isCurrent: () => false })).toBe(false)
    expect(session.source.value).toBe('2')

    expect(await session.undo()).toBe(true)
    expect(session.source.value).toBe('1')
  })

  it('resets history and the clean baseline for an authoritative reload', async () => {
    const session = createTestDocumentResource()
    await session.load('0')
    await session.commit('1')
    session.markClean()

    expect(await session.load('3')).toBe(true)
    expect(session.source.value).toBe('3')
    expect(session.dirty.value).toBe(false)
  })

  it('centralizes external document updates and conflict resolution', async () => {
    const session = createTestDocumentResource()
    session.readJson()
    await session.load('1')

    expect(await session.applyExternal('2')).toBe('applied')
    expect(session.value.value).toBe(2)
    await session.commit('3')
    expect(await session.applyExternal('4')).toBe('conflict')
    expect(session.externalSourceText.value).toBe('4')
    expect(await session.resolveConflict(false)).toBe(true)
    expect(session.source.value).toBe('3')
    // The user has decided about this version.
    expect(await session.applyExternal('4')).toBe('ignored')
    expect(await session.applyExternal('5')).toBe('conflict')
    expect(await session.resolveConflict(true)).toBe(true)
    expect(session.source.value).toBe('5')
    expect(session.dirty.value).toBe(false)
  })
})
