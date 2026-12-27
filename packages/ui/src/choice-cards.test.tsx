import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { OBSERVE } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ChoiceCards } from './choice-cards'

describe('rich controlled choices', () => {
  it('navigates enabled radios and retains the focused card across descriptor replacements', () => {
    const capture = OBSERVE!.diagnostics.capture()
    let relabel!: (value: string) => void
    const view = render(() => {
      const [value, setValue] = createSignal('a')
      const [label, setLabel] = createSignal('Custom')
      relabel = setLabel
      return (
        <ChoiceCards
          ariaLabel="Body"
          options={[
            { value: 'a', label: 'Animal', icon: 'dog' },
            { value: 'b', label: 'Unavailable', disabled: true },
            { value: 'c', label: label(), description: 'Use your model', badge: 'Advanced' }
          ]}
          value={value()}
          onValueChange={setValue}
        />
      )
    })
    const first = view.getByRole('radio', { name: 'Animal' })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    flush()
    const custom = view.getByRole('radio', { name: 'Custom' })
    expect(custom.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(custom)
    relabel('Own model')
    flush()
    expect(view.getByRole('radio', { name: 'Own model' })).toBe(custom)
    expect(document.activeElement).toBe(custom)
    expect(custom.getAttribute('tabindex')).toBe('0')
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
    view.unmount()
    capture.stop()
  })

  it('toggles multiple choices without admitting disabled options or mutating host values', () => {
    const initial = Object.freeze(['a'])
    const changed = vi.fn()
    const view = render(() => (
      <ChoiceCards
        multiple
        ariaLabel="Traits"
        value={initial}
        onValueChange={changed}
        options={[
          { value: 'a', label: 'Swims' },
          { value: 'b', label: 'Flies' },
          { value: 'c', label: 'Locked', disabled: true }
        ]}
      />
    ))
    fireEvent.click(view.getByRole('checkbox', { name: 'Flies' }))
    expect(changed).toHaveBeenLastCalledWith(['a', 'b'])
    fireEvent.click(view.getByRole('checkbox', { name: 'Swims' }))
    expect(changed).toHaveBeenLastCalledWith([])
    fireEvent.click(view.getByRole('checkbox', { name: 'Locked' }))
    expect(changed).toHaveBeenCalledTimes(2)
    expect(initial).toEqual(['a'])
  })
})
