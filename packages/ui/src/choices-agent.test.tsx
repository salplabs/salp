import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { ChoiceCards } from './choice-cards'
import { Checkbox, RadioGroup, Switch } from './controls/choices'

const agent = createAgent()

function Settings() {
  const [mfa, setMfa] = createSignal(false)
  const [digest, setDigest] = createSignal(true)
  const [plan, setPlan] = createSignal<string | null>('monthly')
  const [preset, setPreset] = createSignal<string | null>(null)
  return (
    <>
      <Switch label="Two-factor authentication" checked={mfa()} onCheckedChange={setMfa} />
      <Checkbox
        label="Weekly digest"
        description="Every Monday"
        checked={digest()}
        onCheckedChange={setDigest}
      />
      <RadioGroup
        label="Plan"
        value={plan()}
        onValueChange={setPlan}
        options={[
          { value: 'monthly', label: 'Monthly' },
          { value: 'yearly', label: 'Yearly' },
          { value: 'lifetime', label: 'Lifetime', disabled: true }
        ]}
      />
      <ChoiceCards
        ariaLabel="Starter"
        value={preset()}
        onValueChange={setPreset}
        options={[
          { value: 'zombie', label: 'Zombie', description: 'Hostile mob' },
          { value: 'cow', label: 'Cow' }
        ]}
      />
    </>
  )
}

it('names every choice, toggles from the keyboard and moves radios with arrows', async () => {
  render(() => <Settings />)
  flush()
  await Promise.resolve()
  flush()
  const mfa = screen.getByRole('switch', { name: 'Two-factor authentication' })
  const digest = screen.getByRole('checkbox', { name: 'Weekly digest' })
  expect(digest.getAttribute('aria-checked')).toBe('true')
  expect(
    document.getElementById(digest.getAttribute('aria-describedby')!.split(' ')[0]!)?.textContent
  ).toBe('Every Monday')

  fireEvent.click(mfa)
  fireEvent.click(digest)
  flush()
  expect(mfa.getAttribute('aria-checked')).toBe('true')
  expect(digest.getAttribute('aria-checked')).toBe('false')

  // Pressing the label toggles the control it names.
  fireEvent.click(screen.getByText('Weekly digest'))
  flush()
  expect(digest.getAttribute('aria-checked')).toBe('true')

  expect(screen.getByRole('radiogroup', { name: 'Plan' })).toBeTruthy()
  const monthly = screen.getByRole('radio', { name: 'Monthly' })
  const yearly = screen.getByRole('radio', { name: 'Yearly' })
  expect([monthly, yearly].filter(radio => radio.tabIndex === 0)).toEqual([monthly])
  monthly.focus()
  fireEvent.keyDown(monthly, { key: 'ArrowDown' })
  flush()
  expect(yearly.getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(yearly)
  // The disabled option is skipped, so the arrow wraps back to the first.
  fireEvent.keyDown(yearly, { key: 'ArrowDown' })
  flush()
  expect(monthly.getAttribute('aria-checked')).toBe('true')

  const zombie = screen.getByRole('radio', { name: 'Zombie' })
  expect(zombie.getAttribute('aria-describedby')).toBeTruthy()
  fireEvent.click(zombie)
  flush()
  expect(zombie.getAttribute('aria-checked')).toBe('true')
})

it('lets an agent set every choice by its label', async () => {
  const view = render(() => <Settings />)
  flush()
  await Promise.resolve()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const labels = entries.map(entry => entry.label)
  for (const label of ['Two-factor authentication', 'Weekly digest', 'Plan', 'Starter'])
    expect(labels, `${label} is missing from the snapshot`).toContain(label)
  const result = await agent.act({
    steps: [
      { ref: 'Two-factor authentication', action: 'setChecked', args: [true] },
      { ref: 'Plan', action: 'setValue', args: ['Yearly'] },
      { ref: 'Starter', action: 'setValue', args: ['Cow'] }
    ]
  })
  expect(result.ok, result.error?.message).toBe(true)
  flush()
  expect(
    screen.getByRole('switch', { name: 'Two-factor authentication' }).getAttribute('aria-checked')
  ).toBe('true')
  expect(screen.getByRole('radio', { name: 'Yearly' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('radio', { name: 'Cow' }).getAttribute('aria-checked')).toBe('true')
  view.unmount()
})
