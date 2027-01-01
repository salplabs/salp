import { onTexts } from '@salplabs/json-source/testing'
import { afterEach, expect, it, vi } from 'vitest'
import * as jsonSource from '@salplabs/json-source'
import { createDocumentResource } from './documentResource'

const { replaceJsoncValue } = onTexts(jsonSource)

const resources: Array<{ dispose(): void }> = []
afterEach(() => {
  resources.splice(0).forEach(resource => resource.dispose())
  vi.useRealTimers()
})
const countOf = (value: unknown) => (value as { count: number }).count

async function document(source = '{ "count": 0 }') {
  const overlay = vi.fn()
  const resource = createDocumentResource({
    identity: 'transform',
    file: { path: 'transform.json' },
    initialSource: source,
    onOverlay: overlay
  })
  resource.readJson()
  resources.push(resource)
  await resource.flush()
  return { resource, overlay }
}

it('supersedes an older transform with admitted source text and preserves JSONC', async () => {
  const { resource } = await document('{\n // authored comment\n "count": 0\n}\n')
  const increment = () =>
    resource.edit(({ text }, value) =>
      replaceJsoncValue(text.toString(), '/count', countOf(value()) + 1)
    )
  const first = increment()
  const typing = resource.commit('{\n // edited comment\n "count": 40\n}\n', { allowInvalid: true })
  const second = increment()
  await expect(Promise.all([first, typing, second])).resolves.toEqual([false, true, true])
  expect(resource.source.value).toBe('{\n // edited comment\n "count": 41\n}\n')
  expect(resource.history.undoSize).toBe(2)
  await resource.undo()
  expect(countOf(resource.parsed.value)).toBe(40)
})

it('captures gesture groups at admission and keeps independent gestures separate', async () => {
  const { resource } = await document()
  const scrub = (count: number, historyGroup: string) =>
    resource.edit(({ text }) => replaceJsoncValue(text.toString(), '/count', count), {
      historyGroup
    })
  const first = scrub(1, 'scrub-1')
  const second = scrub(2, 'scrub-1')
  const third = scrub(3, 'scrub-2')
  await Promise.all([first, second, third])
  expect(resource.history.undoSize).toBe(2)
  await resource.undo()
  expect(countOf(resource.parsed.value)).toBe(2)
})

it('does not run or publish a queued transform after its pane ownership is revoked', async () => {
  const { resource, overlay } = await document()
  let current = true
  const update = vi.fn(() => '{ "count": 9 }')
  const writing = resource.commit('{ "count": 1 }', { allowInvalid: true })
  const transformed = resource.edit(update, { isCurrent: () => current })
  current = false
  await writing
  await expect(transformed).resolves.toBe(false)
  expect(update).not.toHaveBeenCalled()
  expect(overlay).toHaveBeenCalledTimes(1)
  expect(countOf(resource.parsed.value)).toBe(1)
})

it('rechecks ownership after asynchronous transform preparation', async () => {
  const { resource, overlay } = await document()
  let current = true
  let finish!: (source: string) => void
  const transformed = resource.edit(
    () =>
      new Promise<string>(resolve => {
        finish = resolve
      }),
    { isCurrent: () => current }
  )
  current = false
  finish('{ "count": 9 }')
  await expect(transformed).resolves.toBe(false)
  expect(countOf(resource.parsed.value)).toBe(0)
  expect(overlay).not.toHaveBeenCalled()
})

it('allows explicit invalid-source edits, while strict structured transforms refuse invalid results', async () => {
  const { resource } = await document()
  await expect(resource.edit(() => '{ invalid')).resolves.toBe(false)
  expect(countOf(resource.parsed.value)).toBe(0)
  await expect(resource.edit(() => '{ invalid', { allowInvalid: true })).resolves.toBe(true)
  expect(resource.sourceError.value).toBeTruthy()
  await resource.edit(({ text }, value) => {
    expect(text.toString()).toBe('{ invalid')
    expect(value()).toBeNull()
    return '{ "count": 2 }'
  })
  expect(countOf(resource.parsed.value)).toBe(2)
  expect(resource.sourceError.value).toBeNull()
})

it('observes deferred text parsing before exposing a structured value', async () => {
  vi.useFakeTimers()
  const { resource } = await document()
  await resource.commit('{ "count": 10 }', { allowInvalid: true, deferParse: true })
  const editing = resource.edit(({ text }, value) =>
    replaceJsoncValue(text.toString(), '/count', countOf(value()) + 1)
  )
  await vi.advanceTimersByTimeAsync(50)
  await editing
  expect(countOf(resource.parsed.value)).toBe(11)
})

it('does not publish or create history for no-op/refused edits and recovers after a thrown transform', async () => {
  const { resource, overlay } = await document()
  const revision = resource.revision.value
  await expect(resource.edit(() => null)).resolves.toBe(false)
  await expect(resource.edit(({ text }) => text.toString())).resolves.toBe(true)
  await expect(
    resource.edit(() => {
      throw new Error('bad field')
    })
  ).rejects.toThrow('bad field')
  expect(resource.revision.value).toBe(revision)
  expect(resource.history.undoSize).toBe(0)
  expect(overlay).not.toHaveBeenCalled()
  await resource.edit(({ text }) => replaceJsoncValue(text.toString(), '/count', 1))
  expect(countOf(resource.parsed.value)).toBe(1)
})
