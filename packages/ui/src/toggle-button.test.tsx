import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { IconToggleButton, ToggleButton } from './index'

describe('controlled toggle buttons', () => {
  it('requests changes without maintaining hidden state and retains the named button and icon', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const changed = vi.fn()
    let setPressed!: (value: boolean) => unknown
    const view = render(() => {
      const [pressed, update] = createSignal(false)
      setPressed = update
      return (
        <ToggleButton pressed={pressed()} onPressedChange={changed} icon="replace">
          Replace
        </ToggleButton>
      )
    })
    try {
      flush()
      const button = view.getByRole('button', { name: 'Replace', pressed: false })
      const icon = button.querySelector('[data-icon="replace"]')
      fireEvent.click(button)
      expect(changed).toHaveBeenLastCalledWith(true)
      expect(view.getByRole('button', { name: 'Replace', pressed: false })).toBe(button)
      setPressed(true)
      flush()
      expect(view.getByRole('button', { name: 'Replace', pressed: true })).toBe(button)
      expect(button.querySelector('[data-icon="replace"]')).toBe(icon)
      fireEvent.click(button)
      expect(changed).toHaveBeenLastCalledWith(false)
      expect(changed).toHaveBeenCalledTimes(2)
      expect(capture.events).toEqual([])
    } finally {
      capture.stop()
    }
  })

  it('keeps icon-only names, focus and native keyboard activation without submitting its form', () => {
    const changed = vi.fn()
    const keydown = vi.fn()
    const submitted = vi.fn((event: SubmitEvent) => event.preventDefault())
    const view = render(() => {
      const [pressed, setPressed] = createSignal(true)
      return (
        <form onSubmit={submitted}>
          <IconToggleButton
            icon="case-sensitive"
            label="Match case"
            pressed={pressed()}
            onPressedChange={value => {
              changed(value)
              setPressed(value)
            }}
            onKeyDown={keydown}
          />
        </form>
      )
    })
    flush()
    const button = view.getByRole('button', {
      name: 'Match case',
      pressed: true
    }) as HTMLButtonElement
    expect(button.type).toBe('button')
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    button.focus()
    // jsdom does not synthesize native button activation from keyboard events.
    for (const key of ['Enter', ' ']) {
      fireEvent.keyDown(button, { key })
      fireEvent.keyUp(button, { key })
      fireEvent.click(button, { detail: 0 })
      flush()
    }
    expect(changed.mock.calls).toEqual([[false], [true]])
    expect(keydown).toHaveBeenCalledTimes(2)
    expect(view.getByRole('button', { name: 'Match case', pressed: true })).toBe(button)
    expect(document.activeElement).toBe(button)
    expect(submitted).not.toHaveBeenCalled()
  })

  it('guards disabled, busy and aria-disabled activation and honors a cancelling bound click handler', () => {
    const changed = vi.fn()
    const clicked = vi.fn((_value: string, event: MouseEvent) => event.preventDefault())
    let setDisabled!: (value: boolean) => unknown
    let setLoading!: (value: boolean) => unknown
    const view = render(() => {
      const [disabled, updateDisabled] = createSignal(true)
      const [loading, updateLoading] = createSignal(false)
      setDisabled = updateDisabled
      setLoading = updateLoading
      return (
        <>
          <ToggleButton
            disabled={disabled()}
            loading={loading()}
            pressed={false}
            onPressedChange={changed}
            onClick={[clicked, 'replace']}
          >
            Replace
          </ToggleButton>
          <IconToggleButton
            icon="regex"
            label="Regular expression"
            aria-disabled="true"
            pressed={true}
            onPressedChange={changed}
          />
        </>
      )
    })
    flush()
    const button = view.getByRole('button', { name: 'Replace' }) as HTMLButtonElement
    button.click()
    expect(button.disabled).toBe(true)
    setDisabled(false)
    setLoading(true)
    flush()
    button.click()
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(changed).not.toHaveBeenCalled()
    expect(clicked).not.toHaveBeenCalled()
    setLoading(false)
    flush()
    fireEvent.click(button)
    expect(clicked.mock.calls[0]?.[0]).toBe('replace')
    expect(changed).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: 'Regular expression', pressed: true }))
    expect(changed).not.toHaveBeenCalled()
  })
})

it('keeps neutral appearance separate from availability and supports current semantic or custom active icon colors', () => {
  const changed = vi.fn()
  const [pressed, setPressed] = createSignal(false)
  const [disabled, setDisabled] = createSignal(false)
  const [iconColor, setIconColor] = createSignal<string | undefined>(undefined)
  const view = render(() => (
    <ToggleButton
      activeAppearance="neutral"
      icon="circle-x"
      iconTone="danger"
      iconColor={iconColor()}
      pressed={pressed()}
      disabled={disabled()}
      onPressedChange={value => {
        changed(value)
        setPressed(value)
      }}
    >
      Errors
    </ToggleButton>
  ))
  flush()
  const button = view.getByRole('button', { name: 'Errors', pressed: false }) as HTMLButtonElement
  const icon = button.querySelector('.salp-icon')
  expect(button.disabled).toBe(false)
  expect(button.style.getPropertyValue('--salp-toggle-icon-color')).toBe('var(--salp-danger)')
  button.focus()
  fireEvent.keyDown(button, { key: 'Enter' })
  fireEvent.click(button, { detail: 0 })
  flush()
  expect(view.getByRole('button', { name: 'Errors', pressed: true })).toBe(button)
  expect(button.querySelector('.salp-icon')).toBe(icon)
  expect(document.activeElement).toBe(button)
  setIconColor('#663399')
  flush()
  expect(button.style.getPropertyValue('--salp-toggle-icon-color')).toBe('#663399')
  setDisabled(true)
  flush()
  button.click()
  expect(changed).toHaveBeenCalledExactlyOnceWith(true)
  expect(button.disabled).toBe(true)
})
