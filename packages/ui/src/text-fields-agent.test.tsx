import { render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Field, Input, Textarea } from './controls'

const agent = createAgent()

it('lets an agent find and fill every text field by its label', async () => {
  const [name, setName] = createSignal('Apollo')
  const [notes, setNotes] = createSignal('')
  const [query, setQuery] = createSignal('')
  const view = render(() => (
    <>
      <Field label="Project name" required>
        <Input value={name()} onValueChange={setName} />
      </Field>
      <Textarea label="Release notes" value={notes()} onValueChange={setNotes} />
      <Input ariaLabel="Search assets" value={query()} onValueChange={setQuery} clearable />
    </>
  ))
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const labels = entries.map(entry => entry.label)
  for (const label of ['Project name', 'Release notes', 'Search assets'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)

  const result = await agent.act({
    steps: [
      { ref: 'Project name', action: 'setValue', args: ['Atlas'] },
      { ref: 'Release notes', action: 'setValue', args: ['First release'] },
      { ref: 'Search assets', action: 'setValue', args: ['zombie'] }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await settled()
  expect(name()).toBe('Atlas')
  expect(notes()).toBe('First release')
  expect(query()).toBe('zombie')
  expect((screen.getByRole('textbox', { name: 'Project name' }) as HTMLInputElement).value).toBe(
    'Atlas'
  )
  view.unmount()
})
