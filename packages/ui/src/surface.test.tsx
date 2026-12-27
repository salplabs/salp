import { render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it } from 'vite-plus/test'
import { Surface } from './surface'

describe('Surface', () => {
  it('composes one named floating panel without wrapping or recreating its content', () => {
    let change!: (value: string) => unknown
    let mounts = 0
    const Content = () => {
      mounts++
      return <input aria-label="Editor" />
    }
    const view = render(() => {
      const [label, setLabel] = createSignal('First group')
      change = setLabel
      return (
        <Surface as="section" variant="floating" aria-label={label()} class="flex flex-col">
          <Content />
        </Surface>
      )
    })
    flush()
    const region = view.getByRole('region', { name: 'First group' })
    const input = view.getByRole('textbox')
    expect(input.parentElement).toBe(region)
    expect(region.className).toContain('rounded-[var(--salp-floating-radius)]')
    change('Second group')
    flush()
    expect(view.getByRole('region', { name: 'Second group' })).toBe(region)
    expect(view.getByRole('textbox')).toBe(input)
    expect(mounts).toBe(1)
  })

  it('leaves plain composition free of floating paint and implicit landmarks', () => {
    const view = render(() => (
      <Surface data-testid="canvas">
        <button>Open</button>
      </Surface>
    ))
    flush()
    const surface = view.getByTestId('canvas')
    expect(surface.tagName).toBe('DIV')
    expect(surface.hasAttribute('role')).toBe(false)
    expect(surface.className).not.toContain('border')
    expect(view.getByRole('button').parentElement).toBe(surface)
  })
})
