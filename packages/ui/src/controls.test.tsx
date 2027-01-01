import { fireEvent, render } from '@solidjs/testing-library'
import { highlightOption } from '../test/highlight'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import {
  Checkbox,
  Combobox,
  Field,
  Input,
  NumberField,
  Select,
  Slider,
  TagsInput,
  Textarea
} from './controls'

describe('controlled fields', () => {
  it('links a composed field label, description, and error to the input', async () => {
    const result = render(() => (
      <Field
        label="Project name"
        description="Used in the library"
        error="A name is required"
        required
      >
        <Input value="" onValueChange={() => {}} />
      </Field>
    ))
    await settled()
    const input = result.getByRole('textbox', { name: 'Project name' }) as HTMLInputElement
    expect(input.required).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const descriptions = input
      .getAttribute('aria-describedby')!
      .split(' ')
      .map(id => document.getElementById(id)?.textContent)
    expect(descriptions).toEqual(['Used in the library', 'A name is required'])
  })

  it('round-trips text and checkbox edits through controlled state', () => {
    const result = render(() => {
      const [name, setName] = createSignal('Before')
      const [checked, setChecked] = createSignal(false)
      return (
        <>
          <Input label="Name" value={name()} onValueChange={setName} />
          <Checkbox label="Enabled" checked={checked()} onCheckedChange={setChecked} />
          <output>
            {name()}:{String(checked())}
          </output>
        </>
      )
    })
    flush()
    fireEvent.input(result.getByRole('textbox', { name: 'Name' }), { target: { value: 'After' } })
    fireEvent.click(result.getByRole('checkbox', { name: 'Enabled' }))
    flush()
    expect(result.getByRole('status').textContent).toBe('After:true')
  })

  it('clears a busy decorated input without submitting its form or losing input focus', async () => {
    const submitted = vi.fn()
    const cleared = vi.fn()
    const result = render(() => {
      const [value, setValue] = createSignal('Search text')
      return (
        <form
          onSubmit={event => {
            event.preventDefault()
            submitted()
          }}
        >
          <Input
            label="Search assets"
            value={value()}
            onValueChange={setValue}
            leading={<span>Search icon</span>}
            trailing={<button type="button">Search help</button>}
            clearable
            onClear={cleared}
            loading
            loadingLabel="Searching assets"
          />
        </form>
      )
    })
    await settled()
    const input = result.getByRole('textbox', { name: 'Search assets' }) as HTMLInputElement
    input.focus()
    fireEvent.click(result.getByRole('button', { name: 'Clear input' }))
    flush()
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(cleared).toHaveBeenCalledOnce()
    expect(submitted).not.toHaveBeenCalled()
    expect(result.getByRole('button', { name: 'Search help' })).toBeDefined()
    expect(result.getByRole('status').textContent).toBe('Searching assets')
    expect(input.getAttribute('aria-busy')).toBe('true')
    expect(result.queryByRole('button', { name: 'Clear input' })).toBeNull()
  })

  it('inherits disabled and read-only field state while keeping validation independent of error text', () => {
    const changed = vi.fn()
    const result = render(() => (
      <>
        <Field label="Disabled name" disabled invalid>
          <Input value="Saved name" onValueChange={changed} clearable />
        </Field>
        <Field label="Read-only notes" readOnly>
          <Textarea value="Saved notes" onValueChange={changed} />
        </Field>
      </>
    ))
    flush()
    const input = result.getByRole('textbox', { name: 'Disabled name' }) as HTMLInputElement
    const textarea = result.getByRole('textbox', { name: 'Read-only notes' }) as HTMLTextAreaElement
    expect(input.disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(textarea.readOnly).toBe(true)
    fireEvent.input(input, { target: { value: 'Changed' } })
    fireEvent.input(textarea, { target: { value: 'Changed' } })
    expect(changed).not.toHaveBeenCalled()
    expect(result.queryByRole('button', { name: 'Clear input' })).toBeNull()
  })

  it('bounds textarea growth and restores the original height when auto-resize is turned off', () => {
    let resize!: (value: boolean) => unknown
    const result = render(() => {
      const [autoResize, setAutoResize] = createSignal(true)
      resize = setAutoResize
      return (
        <Textarea
          label="Description"
          value="A long description"
          onValueChange={() => {}}
          autoResize={autoResize()}
          rows={2}
          maxRows={4}
          inputProps={{
            style: {
              height: '70px',
              'line-height': '20px',
              padding: '0',
              'border-width': '0',
              'box-sizing': 'border-box'
            }
          }}
          inputRef={element =>
            Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => 240 })
          }
        />
      )
    })
    flush()
    const textarea = result.getByRole('textbox', { name: 'Description' }) as HTMLTextAreaElement
    expect(textarea.style.height).toBe('80px')
    expect(textarea.style.overflowY).toBe('auto')
    resize(false)
    flush()
    expect(textarea.style.height).toBe('70px')
    expect(textarea.style.overflowY).toBe('')
  })

  it('composes a plain textarea into a parent surface while retaining field semantics and controlled edits', () => {
    const changed = vi.fn()
    const result = render(() => (
      <Field label="Prompt" description="Message to send" required>
        <Textarea
          appearance="plain"
          rows={1}
          value="First"
          onValueChange={changed}
          leading={<span>Agent icon</span>}
        />
      </Field>
    ))
    flush()
    const input = result.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement
    expect(input.required).toBe(true)
    expect(input.rows).toBe(1)
    expect(input.closest('[data-appearance="plain"]')).toBeTruthy()
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Message to send'
    )
    fireEvent.input(input, { target: { value: 'Follow up' } })
    expect(changed).toHaveBeenCalledWith('Follow up')
    expect(result.getByText('Agent icon').closest('[aria-hidden="true"]')).toBeTruthy()
  })

  it('bounds number-stepper edits and represents an empty number as null', async () => {
    const changed = vi.fn()
    const result = render(() => {
      const [value, setValue] = createSignal<number | null>(2)
      return (
        <NumberField
          label="Count"
          value={value()}
          min={1}
          max={3}
          onValueChange={value => {
            changed(value)
            setValue(value)
          }}
        />
      )
    })
    flush()
    fireEvent.click(result.getByRole('button', { name: 'Increase value' }))
    flush()
    await waitFor(() => expect(changed).toHaveBeenLastCalledWith(3))
    // A number input is a text field with a decimal keyboard, not a spinbutton.
    const input = result.getByRole('textbox', { name: 'Count' })
    fireEvent.input(input, { target: { value: '' } })
    flush()
    expect(changed).toHaveBeenLastCalledWith(null)
  })

  it.each([
    // One separator and any other number of digits is a fraction, whatever the language.
    ['en-US', '0,5', 0.5, '0.5'],
    ['de-DE', '0.5', 0.5, '0,5'],
    // No group starts with a zero or has four digits before it.
    ['en-US', '0,125', 0.125, '0.125'],
    ['de-DE', '1234.125', 1234.125, '1234,125'],
    ['en-US', '1,000', 1000, '1000'],
    ['en-US', '1.125', 1.125, '1.125'],
    ['en-US', '-1,000,000.5', -1000000.5, '-1000000.5'],
    ['de-DE', '1,125', 1.125, '1,125'],
    ['de-DE', '1.000.000,5', 1000000.5, '1000000,5'],
    ['fr-FR', '1\u202f000,5', 1000.5, '1000,5'],
    ['fr-FR', '1 000', 1000, '1000'],
    ['de-CH', '1’000.5', 1000.5, '1000.5'],
    ['de-CH', "1'000", 1000, '1000'],
    ['hi-IN', '1,00,000', 100000, '100000'],
    // A group or a fraction in English: refused, not guessed.
    ['de-DE', '1.000', 7, '7'],
    ['de-DE', '1.125', 7, '7'],
    ['fr-FR', '1.125', 7, '7'],
    ['de-DE', '0.125', 0.125, '0,125'],
    ['de-DE', '1.1255', 1.1255, '1,1255'],
    ['de-DE', '1 000.125', 7, '7'],
    ['de-DE', '1’000.125', 7, '7'],
    ['en-US', '1 000,125', 7, '7'],
    // Neither language writes these.
    ['de-DE', '1,000,000', 7, '7'],
    ['en-US', '1.000,5', 7, '7'],
    ['de-DE', '1,000.5', 7, '7'],
    ['en-US', '1,00,0', 7, '7']
  ] as const)('reads in %s what "%s" means', (language, typed, expected, shown) => {
    const spy = vi.spyOn(navigator, 'language', 'get').mockReturnValue(language)
    const [value, setValue] = createSignal<number | null>(7)
    const view = render(() => (
      <NumberField label="Count" value={value()} onValueChange={setValue} />
    ))
    try {
      const input = view.getByRole('textbox', { name: 'Count' }) as HTMLInputElement
      // Key by key, as a shorter text can be a number of its own.
      for (let end = 1; end <= typed.length; end++) {
        const key = { data: typed[end - 1], bubbles: true, cancelable: true }
        expect(input.dispatchEvent(new InputEvent('beforeinput', key))).toBe(true)
        fireEvent.input(input, { target: { value: typed.slice(0, end) } })
        flush()
      }
      fireEvent.blur(input)
      flush()
      expect(value()).toBe(expected)
      expect(input.value).toBe(shown)
    } finally {
      view.unmount()
      spy.mockRestore()
    }
  })

  it('steps from the value before an edit that is no number', () => {
    const [value, setValue] = createSignal<number | null>(7)
    const view = render(() => (
      <NumberField label="Count" value={value()} onValueChange={setValue} />
    ))
    const input = view.getByRole('textbox', { name: 'Count' })
    for (const typed of ['1', '1.', '1.0,', '1.0,5']) {
      fireEvent.input(input, { target: { value: typed } })
      flush()
    }
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    flush()
    expect(value()).toBe(8)
    view.unmount()
  })

  it('steps from the value that an emptied field still has', () => {
    const [value, setValue] = createSignal(19144)
    const view = render(() => (
      <NumberField
        label="Port"
        value={value()}
        onValueChange={next => next !== null && setValue(next)}
      />
    ))
    const input = view.getByRole('textbox', { name: 'Port' })
    fireEvent.input(input, { target: { value: '' } })
    flush()
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    flush()
    expect(value()).toBe(19145)
    view.unmount()
  })

  it('keeps a value set from elsewhere during an edit that is no number', () => {
    const [value, setValue] = createSignal<number | null>(7)
    const view = render(() => (
      <NumberField label="Count" value={value()} onValueChange={setValue} />
    ))
    const input = view.getByRole('textbox', { name: 'Count' })
    const editWhileItBecomes = (next: number) => {
      fireEvent.input(input, { target: { value: '-' } })
      flush()
      setValue(next)
      flush()
    }
    editWhileItBecomes(9)
    fireEvent.blur(input)
    flush()
    expect(value()).toBe(9)
    editWhileItBecomes(20)
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    flush()
    expect(value()).toBe(21)
    view.unmount()
  })

  it('retains a read-only number when a stepper or input is activated', () => {
    const changed = vi.fn()
    const result = render(() => (
      <NumberField label="Locked count" value={2} readOnly onValueChange={changed} />
    ))
    flush()
    const increase = result.getByRole('button', { name: 'Increase value' })
    expect(increase.hasAttribute('data-disabled')).toBe(true)
    fireEvent.click(increase)
    fireEvent.input(result.getByRole('textbox', { name: 'Locked count' }), {
      target: { value: '3' }
    })
    flush()
    expect(changed).not.toHaveBeenCalled()
  })

  it('exposes one named native range with bounded values and a distinct commit event', () => {
    const committed = vi.fn()
    const result = render(() => {
      const [value, setValue] = createSignal(5)
      return (
        <Slider
          label="Volume"
          value={value()}
          min={0}
          max={10}
          onValueChange={setValue}
          onValueCommit={committed}
        />
      )
    })
    flush()
    const slider = result.getByRole('slider', { name: 'Volume' }) as HTMLInputElement
    expect(result.getAllByRole('slider').length).toBe(1)
    expect(slider.type).toBe('range')
    expect(slider.min).toBe('0')
    expect(slider.max).toBe('10')
    expect(slider.step).toBe('1')
    fireEvent.input(slider, { target: { value: '20' } })
    flush()
    expect(slider.valueAsNumber).toBe(10)
    expect(committed).not.toHaveBeenCalled()
    fireEvent.input(slider, { target: { value: '9' } })
    fireEvent.change(slider)
    flush()
    expect(committed).toHaveBeenCalledWith(9)
    fireEvent.input(slider, { target: { value: '-10' } })
    flush()
    expect(slider.valueAsNumber).toBe(0)
  })

  it('prevents read-only range edits while retaining keyboard focus', () => {
    const changed = vi.fn()
    const result = render(() => (
      <Slider label="Locked volume" value={5} readOnly onValueChange={changed} />
    ))
    flush()
    const slider = result.getByRole('slider', { name: 'Locked volume' }) as HTMLInputElement
    slider.focus()
    const key = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    slider.dispatchEvent(key)
    expect(key.defaultPrevented).toBe(true)
    fireEvent.input(slider, { target: { value: '8' } })
    expect(changed).not.toHaveBeenCalled()
    expect(slider.valueAsNumber).toBe(5)
    expect(document.activeElement).toBe(slider)
  })
})

describe('choice controls', () => {
  it.each(['select', 'combobox'] as const)(
    'keeps %s option navigation inside its viewport without scrolling page ancestors',
    async kind => {
      // jsdom cannot scroll ancestors. Record the browser API that does so instead
      // of allowing the test setup's no-op scrollIntoView to hide this regression.
      const ancestorScroll = vi.spyOn(Element.prototype, 'scrollIntoView')
      const options = Array.from({ length: 12 }, (_, index) => ({
        value: `item-${index}`,
        label: `Item ${index}`
      }))
      let viewport: HTMLUListElement | undefined
      const viewportRef = (element: HTMLUListElement) => {
        viewport = element
        // jsdom has no stylesheet, so mark the list as the scroll container it is in a browser.
        element.style.overflowY = 'auto'
        Object.defineProperty(element, 'clientHeight', { configurable: true, value: 96 })
        Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 384 })
      }
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          const index =
            this.getAttribute('role') === 'option'
              ? Number(this.textContent?.match(/Item (\d+)/)?.[1] ?? 0)
              : 0
          const top =
            400 +
            index * 32 -
            (this.getAttribute('role') === 'option' ? (viewport?.scrollTop ?? 0) : 0)
          const height = this.getAttribute('role') === 'listbox' ? 96 : 32
          return {
            top,
            bottom: top + height,
            height,
            left: 20,
            right: 220,
            width: 200,
            x: 20,
            y: top,
            toJSON() {}
          }
        })
      const result = render(() => {
        const [value, setValue] = createSignal<string | null>('item-1')
        const [query, setQuery] = createSignal('')
        return kind === 'select' ? (
          <Select
            label="Resource kind"
            name="kind"
            value={value()}
            onValueChange={setValue}
            options={options}
            viewportRef={viewportRef}
          />
        ) : (
          <Combobox
            label="Search resources"
            name="resource"
            value={value()}
            onValueChange={setValue}
            query={query()}
            onQueryChange={setQuery}
            options={options}
            filter="none"
            viewportRef={viewportRef}
          />
        )
      })
      try {
        flush()
        const trigger =
          kind === 'select'
            ? result.getByRole('combobox', { name: 'Resource kind' })
            : result.getByRole('button', { name: 'Show Search resources options' })
        const input =
          kind === 'combobox'
            ? result.getByRole('combobox', { name: 'Search resources' })
            : undefined
        ;(input ?? trigger).focus()
        fireEvent.keyDown(input ?? trigger, { key: 'ArrowDown' })
        flush()
        await screen.findByRole('listbox')
        // An editable combobox leaves Home and End to its text, so it arrows to the last option.
        if (input) highlightOption(input, 'Item 11')
        else fireEvent.keyDown(document.activeElement!, { key: 'End' })
        flush()
        expect(ancestorScroll).not.toHaveBeenCalled()
        expect(viewport!.scrollTop).toBeGreaterThan(0)
        const last = screen.getByRole('option', { name: 'Item 11' })
        if (input) {
          expect(document.activeElement).toBe(input)
          expect(input.getAttribute('aria-activedescendant')).toBe(last.id)
        } else expect(document.activeElement).toBe(last)
        fireEvent.keyDown(input ?? last, { key: input ? 'ArrowDown' : 'Home' })
        flush()
        expect(viewport!.scrollTop).toBe(0)
        fireEvent.keyDown(input ?? document.activeElement!, { key: 'Enter' })
        flush()
        if (input)
          expect(
            result.container.querySelector<HTMLInputElement>('[data-slot="combobox-form-input"]')
              ?.value
          ).toBe('item-0')
        else expect(trigger.textContent).toBe('Item 0')
      } finally {
        result.unmount()
        ancestorScroll.mockRestore()
        bounds.mockRestore()
      }
    }
  )
  it('places the independent Select toggle after Clear and anchors its popup to the whole field', async () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const width = this.classList.contains('salp-select-control') ? 240 : 160
        return {
          x: 20,
          y: 100,
          top: 100,
          bottom: 132,
          left: 20,
          right: 20 + width,
          width,
          height: 32,
          toJSON() {}
        }
      })
    const result = render(() => {
      const [value, setValue] = createSignal<string | null>('entity')
      return (
        <Select
          label="Resource kind"
          value={value()}
          onValueChange={setValue}
          clearable
          options={[
            { value: 'entity', label: 'Entity' },
            { value: 'block', label: 'Block' }
          ]}
        />
      )
    })
    try {
      flush()
      const field = result.getByRole('combobox', { name: 'Resource kind' })
      expect(field.textContent).toBe('Entity')
      const toggle = result.getByRole('button', { name: 'Show Resource kind options' })
      const clear = result.getByRole('button', { name: 'Clear selection' })
      const chevron = toggle.querySelector('.salp-picker-chevron')!
      expect(field.querySelector('[data-icon="chevrons-up-down"]')).toBeNull()
      expect(clear.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      expect(toggle.parentElement?.closest('button')).toBeNull()
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(toggle)
      flush()
      const list = await screen.findByRole('listbox')
      expect(toggle.getAttribute('aria-controls')).toBe(list.id)
      expect(field.getAttribute('aria-expanded')).toBe('true')
      expect(chevron.hasAttribute('data-expanded')).toBe(true)
      await waitFor(() =>
        expect(
          list
            .closest<HTMLElement>('[data-slot="select-content"]')
            ?.style.getPropertyValue('--anchor-width')
        ).toBe('240px')
      )
      // Let the outside-pointer listener attach: the sibling toggle must close,
      // rather than first dismissing and reopening on its subsequent click.
      // ui-sdk closes on the press and keeps its click from reopening.
      await new Promise(resolve => setTimeout(resolve, 0))
      fireEvent.pointerDown(toggle, { button: 0, pointerType: 'mouse' })
      fireEvent.click(toggle)
      flush()
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
      expect(document.activeElement).toBe(field)
      expect(toggle.querySelector('.salp-picker-chevron')).toBe(chevron)
      expect(chevron.hasAttribute('data-expanded')).toBe(false)
      fireEvent.click(clear)
      flush()
      expect(document.activeElement).toBe(field)
      expect(field.textContent).toBe('Select…')
      fireEvent.click(toggle)
      flush()
      const emptySelectionList = await screen.findByRole('listbox')
      expect(emptySelectionList.classList.contains('outline-none')).toBe(true)
    } finally {
      result.unmount()
      rect.mockRestore()
    }
  })

  it('opens Combobox on focus and on a closed input click, while selection and toggle-close keep it closed', async () => {
    const result = render(() => {
      const [value, setValue] = createSignal<string | null>(null)
      const [query, setQuery] = createSignal('')
      return (
        <>
          <button type="button">Other field</button>
          <Combobox
            label="Search resources"
            value={value()}
            onValueChange={setValue}
            query={query()}
            onQueryChange={setQuery}
            options={[
              { value: 'entity', label: 'Entity' },
              { value: 'block', label: 'Block' }
            ]}
          />
        </>
      )
    })
    flush()
    const input = result.getByRole('combobox', { name: 'Search resources' }) as HTMLInputElement
    const toggle = result.getByRole('button', { name: 'Show Search resources options' })
    const chevron = toggle.querySelector('.salp-picker-chevron')!
    input.focus()
    flush()
    await screen.findByRole('listbox')
    expect(chevron.hasAttribute('data-expanded')).toBe(true)
    fireEvent.click(toggle)
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(document.activeElement).toBe(input)
    expect(chevron.hasAttribute('data-expanded')).toBe(false)
    fireEvent.click(input)
    flush()
    await screen.findByRole('listbox')
    fireEvent.keyDown(input, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    fireEvent.click(input)
    flush()
    await screen.findByRole('listbox')
    highlightOption(input, 'Block')
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(input.value).toBe('Block')
    expect(document.activeElement).toBe(input)
    expect(toggle.querySelector('.salp-picker-chevron')).toBe(chevron)
    expect(chevron.hasAttribute('data-expanded')).toBe(false)
    result.getByRole('button', { name: 'Other field' }).focus()
    input.focus()
    flush()
    await screen.findByRole('listbox')
  })

  it('shows all choices for an untouched selected label and preserves filtering for an intentional query', async () => {
    const result = render(() => {
      const [value, setValue] = createSignal<string | null>('entity')
      const [query, setQuery] = createSignal('')
      return (
        <>
          <button type="button">Other field</button>
          <Combobox
            label="Kinds"
            value={value()}
            onValueChange={setValue}
            query={query()}
            onQueryChange={setQuery}
            options={[
              { value: 'entity', label: 'Entity' },
              { value: 'block', label: 'Block' }
            ]}
          />
        </>
      )
    })
    flush()
    // Initial selection sync can restore focus; a later native focus/click is
    // a new user intent and must reveal the complete choice collection.
    await Promise.resolve()
    const input = result.getByRole('combobox', { name: 'Kinds' }) as HTMLInputElement
    const toggle = result.getByRole('button', { name: 'Show Kinds options' })
    result.getByRole('button', { name: 'Other field' }).focus()
    input.focus()
    flush()
    expect(input.value).toBe('Entity')
    await screen.findByRole('option', { name: 'Block' })
    expect(screen.getAllByRole('option').length).toBe(2)
    // An input event denotes intentional editing even when the label is equal.
    fireEvent.input(input, { target: { value: 'Entity' } })
    flush()
    expect(screen.queryByRole('option', { name: 'Block' })).toBeNull()
    fireEvent.input(input, { target: { value: 'Bl' } })
    flush()
    await screen.findByRole('option', { name: 'Block' })
    expect(screen.queryByRole('option', { name: 'Entity' })).toBeNull()
    fireEvent.click(toggle)
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    // Closing without choosing puts the selected label back, so reopening shows every option.
    expect(input.value).toBe('Entity')
    await Promise.resolve()
    result.getByRole('button', { name: 'Other field' }).focus()
    input.focus()
    flush()
    await screen.findByRole('option', { name: 'Block' })
    expect(screen.getAllByRole('option').length).toBe(2)
  })

  it('lets a Combobox opt into type-to-open without opening on focus or input click', async () => {
    const result = render(() => {
      const [query, setQuery] = createSignal('')
      return (
        <Combobox
          label="Manual focus search"
          value={null}
          onValueChange={() => {}}
          query={query()}
          onQueryChange={setQuery}
          openOnFocus={false}
          options={[{ value: 'entity', label: 'Entity' }]}
        />
      )
    })
    flush()
    const input = result.getByRole('combobox', { name: 'Manual focus search' })
    input.focus()
    fireEvent.click(input)
    flush()
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.input(input, { target: { value: 'Ent' } })
    flush()
    expect(await screen.findByRole('option', { name: 'Entity' })).toBeDefined()
  })

  it.each(['disabled', 'readOnly'] as const)(
    'keeps %s picker focus and toggle attempts from opening or changing options',
    mode => {
      const changed = vi.fn()
      const result = render(() => (
        <>
          <Select
            label="Locked select"
            value={null}
            onValueChange={changed}
            options={[{ value: 'one', label: 'One' }]}
            disabled={mode === 'disabled'}
            readOnly={mode === 'readOnly'}
          />
          <Combobox
            label="Locked search"
            value={null}
            onValueChange={changed}
            query=""
            onQueryChange={changed}
            options={[{ value: 'one', label: 'One' }]}
            disabled={mode === 'disabled'}
            readOnly={mode === 'readOnly'}
          />
        </>
      ))
      flush()
      const field = result.getByRole('combobox', { name: 'Locked select' }) as HTMLButtonElement
      const selectToggle = result.getByRole('button', {
        name: 'Show Locked select options'
      }) as HTMLButtonElement
      const comboToggle = result.getByRole('button', {
        name: 'Show Locked search options'
      }) as HTMLButtonElement
      const input = result.getByRole('combobox', { name: 'Locked search' })
      // A read-only select stays focusable, like a read-only input.
      expect(field.disabled).toBe(mode === 'disabled')
      expect(selectToggle.disabled).toBe(true)
      expect(comboToggle.disabled).toBe(true)
      input.focus()
      fireEvent.click(input)
      fireEvent.click(selectToggle)
      fireEvent.click(comboToggle)
      fireEvent.keyDown(field, { key: 'ArrowDown' })
      flush()
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(changed).not.toHaveBeenCalled()
    }
  )

  it('clears a selected value using a separate button and returns focus to its select trigger', () => {
    const result = render(() => {
      const [value, setValue] = createSignal<string | null>('text')
      return (
        <Select
          label="Editor mode"
          value={value()}
          onValueChange={setValue}
          clearable
          options={[{ value: 'text', label: 'Text' }]}
        />
      )
    })
    flush()
    const clear = result.getByRole('button', { name: 'Clear selection' })
    expect(clear.closest('.salp-select-trigger')).toBeNull()
    fireEvent.click(clear)
    flush()
    expect(result.queryByRole('button', { name: 'Clear selection' })).toBeNull()
    expect(document.activeElement).toBe(result.getByRole('combobox', { name: 'Editor mode' }))
  })

  it('clears combobox query and selection together without opening an option list', () => {
    const cleared = vi.fn()
    const result = render(() => {
      const [value, setValue] = createSignal<string | null>('text')
      const [query, setQuery] = createSignal('Text')
      return (
        <Combobox
          label="Search editor"
          value={value()}
          onValueChange={setValue}
          query={query()}
          onQueryChange={setQuery}
          clearable
          onClear={cleared}
          options={[{ value: 'text', label: 'Text' }]}
        />
      )
    })
    flush()
    fireEvent.click(result.getByRole('button', { name: 'Clear selection' }))
    flush()
    const input = result.getByRole('combobox', { name: 'Search editor' }) as HTMLInputElement
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(cleared).toHaveBeenCalledOnce()
    expect(result.queryByRole('button', { name: 'Clear selection' })).toBeNull()
    expect(screen.queryByRole('listbox')).toBeNull()
  })
  it('selects an option from the keyboard and keeps disabled options unavailable', async () => {
    const changed = vi.fn()
    render(() => (
      <Select
        label="Editor"
        value={null}
        open
        onValueChange={changed}
        options={[
          { value: 'text', label: 'Text' },
          { value: 'flow', label: 'Flow', disabled: true }
        ]}
      />
    ))
    flush()
    const option = await screen.findByRole('option', { name: 'Text' })
    option.focus()
    // Keys act on the highlighted option; the disabled Flow is skipped.
    fireEvent.keyDown(option, { key: 'ArrowDown' })
    fireEvent.keyDown(option, { key: 'Enter' })
    flush()
    expect(changed).toHaveBeenCalledWith('text')
    expect(screen.getByRole('option', { name: 'Flow' }).getAttribute('aria-disabled')).toBe('true')
  })

  it('synchronizes an externally changed query and exposes loading, creation, and its viewport', async () => {
    const create = vi.fn()
    const viewport = vi.fn()
    let setQuery!: (query: string) => unknown
    let setLoading!: (loading: boolean) => unknown
    const result = render(() => {
      const [query, updateQuery] = createSignal('Alpha')
      const [loading, updateLoading] = createSignal(true)
      setQuery = updateQuery
      setLoading = updateLoading
      return (
        <Combobox
          label="Asset"
          options={[]}
          value={null}
          onValueChange={() => {}}
          query={query()}
          onQueryChange={updateQuery}
          loading={loading()}
          onCreate={create}
          viewportRef={viewport}
          open
        />
      )
    })
    flush()
    expect((result.getByRole('combobox', { name: 'Asset' }) as HTMLInputElement).value).toBe(
      'Alpha'
    )
    expect((await screen.findByRole('status')).textContent).toBe('Loading…')
    await settled()
    expect(viewport).toHaveBeenCalledWith(screen.getByRole('listbox'))
    setQuery('New texture')
    setLoading(false)
    flush()
    const input = result.getByRole('combobox', { name: 'Asset' }) as HTMLInputElement
    expect(input.value).toBe('New texture')
    // The list filters, and offers to create, once someone types.
    fireEvent.input(input, { target: { value: 'New texture' } })
    flush()
    const option = await screen.findByRole('option', { name: 'Create “New texture”' })
    fireEvent.click(option)
    flush()
    expect(create).toHaveBeenCalledWith('New texture')
  })

  it('keeps typed text that counts when it is left, and drops it on Escape', async () => {
    const [query, setQuery] = createSignal('')
    const result = render(() => (
      <>
        <button type="button">Other field</button>
        <Combobox
          label="Identifier"
          options={[{ value: 'demo:crab', label: 'demo:crab' }]}
          value={null}
          onValueChange={() => {}}
          query={query()}
          onQueryChange={setQuery}
          keepTyped
        />
      </>
    ))
    flush()
    const input = result.getByRole<HTMLInputElement>('combobox', { name: 'Identifier' })
    const type = async (text: string) => {
      input.focus()
      fireEvent.input(input, { target: { value: text } })
      flush()
      await screen.findByRole('listbox')
    }
    const closed = () => waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    await type('demo:new')
    result.getByRole('button', { name: 'Other field' }).focus()
    await closed()
    expect(input.value).toBe('demo:new')
    expect(query()).toBe('demo:new')
    await type('demo:newer')
    fireEvent.keyDown(input, { key: 'Escape' })
    await closed()
    expect(input.value).toBe('')
    expect(query()).toBe('')
  })

  it('bounds virtual option DOM and mounts the keyboard-highlighted result with its full collection position', async () => {
    const changed = vi.fn()
    const result = render(() => (
      <Combobox
        label="Assets"
        options={Array.from({ length: 1000 }, (_, index) => ({
          value: `asset-${index}`,
          label: `Asset ${index}`
        }))}
        value={null}
        onValueChange={changed}
        query=""
        onQueryChange={() => {}}
        open
        virtualization={{ rowHeight: 32, maxHeight: 160, overscan: 2 }}
      />
    ))
    flush()
    await screen.findByRole('listbox')
    expect(screen.getAllByRole('option').length).toBeLessThanOrEqual(9)
    const input = result.getByRole('combobox', { name: 'Assets' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    flush()
    const last = await screen.findByRole('option', { name: 'Asset 999' })
    expect(last.getAttribute('aria-posinset')).toBe('1000')
    expect(last.getAttribute('aria-setsize')).toBe('1000')
    expect(input.getAttribute('aria-activedescendant')).toBe(last.id)
    expect(screen.getAllByRole('option').length).toBeLessThanOrEqual(9)
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(changed).toHaveBeenCalledWith('asset-999')
  })

  it('requests the next page once near the viewport end and respects loading', async () => {
    let resolve!: () => void
    const nextPage = vi.fn(
      () =>
        new Promise<void>(done => {
          resolve = done
        })
    )
    let setLoading!: (value: boolean) => unknown
    render(() => {
      const [loading, updateLoading] = createSignal(false)
      setLoading = updateLoading
      return (
        <Combobox
          label="Pages"
          options={[{ value: 'one', label: 'One' }]}
          value={null}
          onValueChange={() => {}}
          query=""
          onQueryChange={() => {}}
          onLoadMore={nextPage}
          hasMore
          loading={loading()}
          open
        />
      )
    })
    flush()
    const viewport = await screen.findByRole('listbox')
    fireEvent.scroll(viewport)
    fireEvent.scroll(viewport)
    await waitFor(() => expect(nextPage).toHaveBeenCalledTimes(1))
    setLoading(true)
    resolve()
    await Promise.resolve()
    flush()
    fireEvent.scroll(viewport)
    expect(nextPage).toHaveBeenCalledTimes(1)
  })

  it('replaces asynchronously supplied options and selects the replacement collection', async () => {
    const changed = vi.fn()
    let replace!: (options: { value: string; label: string }[]) => unknown
    const result = render(() => {
      const [options, setOptions] = createSignal([{ value: 'old', label: 'Old asset' }])
      replace = setOptions
      return (
        <Combobox
          label="Async assets"
          options={options()}
          value={null}
          onValueChange={changed}
          query=""
          onQueryChange={() => {}}
          open
        />
      )
    })
    flush()
    await screen.findByRole('option', { name: 'Old asset' })
    replace([{ value: 'new', label: 'New asset' }])
    flush()
    const replacement = await screen.findByRole('option', { name: 'New asset' })
    expect(screen.queryByRole('option', { name: 'Old asset' })).toBeNull()
    const input = result.getByRole('combobox', { name: 'Async assets' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    expect(input.getAttribute('aria-activedescendant')).toBe(replacement.id)
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(changed).toHaveBeenCalledWith('new')
  })
})

describe('TagsInput', () => {
  it('navigates tags with arrow keys and deletes the focused token without entering its text', () => {
    const result = render(() => {
      const [tags, setTags] = createSignal(['one', 'two'])
      return (
        <TagsInput
          label="Navigable tags"
          value={tags()}
          onValueChange={setTags}
          query=""
          onQueryChange={() => {}}
        />
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Navigable tags' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(result.getByRole('button', { name: 'Remove two' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(result.getByRole('button', { name: 'Remove one' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' })
    flush()
    expect(result.queryByRole('button', { name: 'Remove one' })).toBeNull()
    expect(result.getByRole('button', { name: 'Remove two' })).toBeDefined()
    expect(document.activeElement).toBe(input)
  })
  it('adds unique tags with Enter and removes tags with Backspace and named buttons', () => {
    const result = render(() => {
      const [tags, setTags] = createSignal<string[]>(['one'])
      const [query, setQuery] = createSignal('two')
      return (
        <TagsInput
          label="Keywords"
          value={tags()}
          onValueChange={setTags}
          query={query()}
          onQueryChange={setQuery}
        />
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Keywords' })
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(result.getByRole('button', { name: 'Remove two' })).toBeDefined()
    expect((input as HTMLInputElement).value).toBe('')
    fireEvent.keyDown(input, { key: 'Backspace' })
    flush()
    expect(result.queryByRole('button', { name: 'Remove two' })).toBeNull()
    fireEvent.click(result.getByRole('button', { name: 'Remove one' }))
    flush()
    expect(result.queryByRole('button', { name: 'Remove one' })).toBeNull()
    expect(document.activeElement).toBe(input)
  })

  it('retains read-only tags without applying keyboard or removal edits', () => {
    const changed = vi.fn()
    const queryChanged = vi.fn()
    const result = render(() => (
      <TagsInput
        label="Read only keywords"
        value={['one']}
        onValueChange={changed}
        query="two"
        onQueryChange={queryChanged}
        readOnly
      />
    ))
    flush()
    const input = result.getByRole('textbox', { name: 'Read only keywords' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Backspace' })
    fireEvent.click(result.getByRole('button', { name: 'Remove one' }))
    expect(changed).not.toHaveBeenCalled()
    expect(queryChanged).not.toHaveBeenCalled()
  })

  it('does not commit composing text or duplicate tags', () => {
    const changed = vi.fn()
    const result = render(() => {
      const [query, setQuery] = createSignal('one')
      return (
        <TagsInput
          label="Unique keywords"
          value={['one']}
          onValueChange={changed}
          query={query()}
          onQueryChange={setQuery}
        />
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Unique keywords' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(changed).not.toHaveBeenCalled()
    fireEvent.input(input, { target: { value: 'two' } })
    flush()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(changed).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(changed).toHaveBeenCalledWith(['one', 'two'])
  })
})
