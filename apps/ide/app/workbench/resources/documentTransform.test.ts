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
async function document(source = '{ "count": 0 }') {
  const overlay = vi.fn()
  const resource = createDocumentResource({
    identity: 'transform',
    initialSource: source,
    onOverlay: overlay,
    parse: async text => JSON.parse(text.replace(/\/\/[^\n]*/g, '')) as { count: number }
  })
  resources.push(resource)
  await resource.flush()
  return { resource, overlay }
}

it('supersedes an older transform with admitted source text and preserves JSONC', async () => {
  const { resource } = await document('{\n // authored comment\n "count": 0\n}\n')
  const increment = (source: string, value: { count: number } | null) =>
    replaceJsoncValue(source, '/count', value!.count + 1)
  const first = resource.transform(increment)
  const typing = resource.commitSource('{\n // edited comment\n "count": 40\n}\n')
  const second = resource.transform(increment)
  await expect(Promise.all([first, typing, second])).resolves.toEqual([false, true, true])
  expect(resource.source.value).toBe('{\n // edited comment\n "count": 41\n}\n')
  expect(resource.history.undoSize).toBe(2)
  await resource.undo()
  expect(resource.parsed.value?.count).toBe(40)
})

it('captures gesture groups at admission and keeps independent gestures separate', async () => {
  const { resource } = await document()
  const first = resource.transform(source => replaceJsoncValue(source, '/count', 1), {
    historyGroup: 'scrub-1'
  })
  const second = resource.transform(source => replaceJsoncValue(source, '/count', 2), {
    historyGroup: 'scrub-1'
  })
  const third = resource.transform(source => replaceJsoncValue(source, '/count', 3), {
    historyGroup: 'scrub-2'
  })
  await Promise.all([first, second, third])
  expect(resource.history.undoSize).toBe(2)
  await resource.undo()
  expect(resource.parsed.value?.count).toBe(2)
})

it('does not run or publish a queued transform after its pane ownership is revoked', async () => {
  const { resource, overlay } = await document()
  let current = true
  const update = vi.fn(source => source.replace('0', '9'))
  const writing = resource.commitSource('{ "count": 1 }')
  const transformed = resource.transform(update, { isCurrent: () => current })
  current = false
  await writing
  await expect(transformed).resolves.toBe(false)
  expect(update).not.toHaveBeenCalled()
  expect(overlay).toHaveBeenCalledTimes(1)
  expect(resource.parsed.value?.count).toBe(1)
})

it('rechecks ownership after asynchronous transform preparation', async () => {
  const { resource, overlay } = await document()
  let current = true
  let finish!: (source: string) => void
  const transformed = resource.transform(
    () =>
      new Promise(resolve => {
        finish = resolve
      }),
    { isCurrent: () => current }
  )
  current = false
  finish('{ "count": 9 }')
  await expect(transformed).resolves.toBe(false)
  expect(resource.parsed.value?.count).toBe(0)
  expect(overlay).not.toHaveBeenCalled()
})

it('allows explicit invalid-source edits, while strict structured transforms refuse invalid results', async () => {
  const { resource } = await document()
  await expect(resource.transform(() => '{ invalid')).resolves.toBe(false)
  expect(resource.parsed.value?.count).toBe(0)
  await expect(resource.transform(() => '{ invalid', { allowInvalid: true })).resolves.toBe(true)
  expect(resource.sourceError.value).toBeTruthy()
  await resource.transform((source, parsed) => {
    expect(source).toBe('{ invalid')
    expect(parsed).toBeNull()
    return '{ "count": 2 }'
  })
  expect(resource.parsed.value?.count).toBe(2)
  expect(resource.sourceError.value).toBeNull()
})

it('observes deferred text parsing before exposing a structured value', async () => {
  vi.useFakeTimers()
  const { resource } = await document()
  await resource.commitSource('{ "count": 10 }', { deferParse: true })
  const editing = resource.transform((source, value) =>
    replaceJsoncValue(source, '/count', value!.count + 1)
  )
  await vi.advanceTimersByTimeAsync(50)
  await editing
  expect(resource.parsed.value?.count).toBe(11)
})

it('does not publish or create history for no-op/refused edits and recovers after a thrown transform', async () => {
  const { resource, overlay } = await document()
  const revision = resource.revision.value
  await expect(resource.transform(() => null)).resolves.toBe(false)
  await expect(resource.transform(source => source)).resolves.toBe(true)
  await expect(
    resource.transform(() => {
      throw new Error('bad field')
    })
  ).rejects.toThrow('bad field')
  expect(resource.revision.value).toBe(revision)
  expect(resource.history.undoSize).toBe(0)
  expect(overlay).not.toHaveBeenCalled()
  await resource.transform(source => replaceJsoncValue(source, '/count', 1))
  expect(resource.parsed.value?.count).toBe(1)
})
