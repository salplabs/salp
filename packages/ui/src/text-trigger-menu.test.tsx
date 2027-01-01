import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { createTriggerMenuController } from '@ui-sdk/solid/trigger-menu'
import { TextTriggerMenu } from './text-trigger-menu'

// jsdom's synthetic typing doesn't reach ui-sdk's text-field adapter, so the controller opens the
// suggestions for the trigger the text already holds, as typing it would.
it('suggests for the trigger at the caret, keeps keys in the field and removes the query on choosing', async () => {
  const selected = vi.fn()
  const load = vi.fn((query: string) =>
    ['BP/entities/fox.json', 'BP/entities/cow.json']
      .filter(path => path.includes(query))
      .map(path => ({ value: path, label: path }))
  )
  const controller = createTriggerMenuController()
  const [field, setField] = createSignal<HTMLTextAreaElement>()
  const [tick, setTick] = createSignal(0)
  render(() => (
    <>
      <textarea ref={setField} aria-label="Prompt" data-tick={tick()} />
      <TextTriggerMenu
        field={field()}
        char="@"
        label="Attach a file"
        load={load}
        onSelect={selected}
        controller={controller}
      />
    </>
  ))
  await settled()
  const prompt = screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement
  prompt.focus()
  prompt.value = 'Look at @fo'
  prompt.setSelectionRange(11, 11)
  void controller.open({ trigger: '@' })
  await vi.waitFor(() => expect(load).toHaveBeenCalledWith('fo', expect.anything()))
  const option = await screen.findByRole('option', { name: 'BP/entities/fox.json' })
  expect(screen.getByRole('listbox', { name: 'Attach a file' }).contains(option)).toBe(true)
  // Unrelated updates keep the open list.
  setTick(1)
  await settled()
  expect(screen.getByRole('option', { name: 'BP/entities/fox.json' })).toBe(option)
  // ⌘ and Alt arrows stay text navigation while the list shows.
  for (const modifiers of [{ metaKey: true }, { altKey: true }])
    expect(fireEvent.keyDown(prompt, { key: 'ArrowDown', ...modifiers })).toBe(true)
  expect(fireEvent.keyDown(prompt, { key: 'Enter' })).toBe(false)
  await settled()
  expect(selected).toHaveBeenCalledExactlyOnceWith('BP/entities/fox.json')
  expect(prompt.value).toBe('Look at ')
  expect(document.activeElement).toBe(prompt)
})
