import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createIdentifierChoices, IdentifierField } from './ModelIdentifierField'
import type { ModelPreviewController } from './useModelRuntime'

function setup(accepts = true, keepTyped = false) {
  const [value, setValue] = createSignal('step')
  const onCommit = vi.fn((next: string) => {
    if (accepts) setValue(next)
  })
  render(() => (
    <IdentifierField
      label="Sound"
      value={value()}
      choices={['step', 'jump', 'mob.pig.say']}
      onCommit={onCommit}
      keepTyped={keepTyped}
    />
  ))
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Sound' })
  const type = (text: string) => {
    fireEvent.input(field, { target: { value: text } })
    flush()
  }
  const leave = () => {
    fireEvent.focusOut(field, { relatedTarget: document.body })
    flush()
  }
  return { value, setValue, onCommit, field, type, leave }
}

it('drops a search that picked nothing when it is left', async () => {
  const { value, onCommit, field, type, leave } = setup()
  await waitFor(() => expect(field.value).toBe('step'))
  for (const text of ['pig', '']) {
    type(text)
    leave()
    await waitFor(() => expect(field.value).toBe('step'))
  }
  expect(onCommit).not.toHaveBeenCalled()
  expect(value()).toBe('step')
})

it('commits typed text when a draft field is left, unless Escape dropped it', async () => {
  const { value, onCommit, field, type, leave } = setup(true, true)
  await waitFor(() => expect(field.value).toBe('step'))
  for (const text of ['demo:new', '']) {
    type(text)
    leave()
    await waitFor(() => expect(value()).toBe(text))
    await waitFor(() => expect(field.value).toBe(text))
  }
  type('half typed')
  fireEvent.keyDown(field, { key: 'Escape' })
  flush()
  leave()
  await waitFor(() => expect(field.value).toBe(''))
  leave()
  expect(onCommit.mock.calls).toEqual([['demo:new'], ['']])
})

it('saves a typed name with Enter', async () => {
  const { value, field, type } = setup()
  await waitFor(() => expect(field.value).toBe('step'))
  type('demo:new')
  await screen.findByRole('option', { name: 'Use demo:new' })
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(value()).toBe('demo:new'))
})

it('drops typed text when it shows another value', async () => {
  const { setValue, onCommit, field, type, leave } = setup()
  await waitFor(() => expect(field.value).toBe('step'))
  type('half typed')
  setValue('jump')
  flush()
  await waitFor(() => expect(field.value).toBe('jump'))
  leave()
  type('half typed')
  setValue('')
  flush()
  await waitFor(() => expect(field.value).toBe(''))
  expect(onCommit).not.toHaveBeenCalled()
})

it('saves the same pick again after a save that failed', async () => {
  const { onCommit, field, type, leave } = setup(false)
  await waitFor(() => expect(field.value).toBe('step'))
  for (const times of [1, 2]) {
    type('mob.pig')
    fireEvent.click(await screen.findByRole('option', { name: 'mob.pig.say' }))
    await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(times))
    leave()
    await waitFor(() => expect(field.value).toBe('step'))
  }
})

it('empties after adding what was picked or typed', async () => {
  const [query, setQuery] = createSignal('')
  const onCommit = vi.fn()
  render(() => (
    <IdentifierField
      label="Bones"
      choices={['head', 'leg0']}
      query={query()}
      onQueryChange={setQuery}
      onCommit={onCommit}
    />
  ))
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Bones' })
  // The same option twice: a rule list may name a bone again.
  for (const [text, option] of [
    ['hea', 'head'],
    ['hea', 'head'],
    ['leg*', 'Use leg*']
  ]) {
    fireEvent.input(field, { target: { value: text } })
    flush()
    fireEvent.click(await screen.findByRole('option', { name: option }))
    await waitFor(() => expect(field.value).toBe(''))
    expect(query()).toBe('')
  }
  expect(onCommit.mock.calls).toEqual([['head'], ['head'], ['leg*']])
})

it("keeps typed text for the caller's own Add button", async () => {
  const [query, setQuery] = createSignal('')
  render(() => (
    <>
      <IdentifierField
        label="Bones"
        choices={['head', 'leg0']}
        query={query()}
        onQueryChange={setQuery}
        onCommit={() => {}}
      />
      <button type="button">Add</button>
    </>
  ))
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Bones' })
  field.focus()
  fireEvent.input(field, { target: { value: 'leg*' } })
  flush()
  await screen.findByRole('listbox')
  screen.getByRole('button', { name: 'Add' }).focus()
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(field.value).toBe('leg*')
  expect(query()).toBe('leg*')
})

it('loads its names again once the project index answers', async () => {
  const [ready, setReady] = createSignal(false)
  const preview = { exposed: { projectIndexReady: ready } } as unknown as ModelPreviewController
  const load = vi.fn(async () => (ready() ? ['demo:smoke'] : []))
  let choices!: () => readonly string[] | null
  render(() => {
    choices = createIdentifierChoices(
      () => preview,
      () => 'particle',
      load
    )
    return null
  })
  await waitFor(() => expect(choices()).toEqual([]))
  setReady(true)
  await waitFor(() => expect(choices()).toEqual(['demo:smoke']))
  expect(load).toHaveBeenCalledTimes(2)
})
