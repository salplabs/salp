import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { action, createOptimistic, createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { IconToggleButton } from './toggle-button'
import { TabAction } from './tab-chrome'
import { Alert } from './alert'
import { Button, IconButton } from './button'
import { Icon } from './icon'
import { Kbd } from './kbd'
import { Progress } from './progress'

describe('button composition', () => {
  it('preserves its action and label while busy and prevents duplicate activation', () => {
    const selected = vi.fn()
    let setLoading!: (loading: boolean) => unknown
    const result = render(() => {
      const [loading, changeLoading] = createSignal(false)
      setLoading = changeLoading
      return (
        <Button
          loading={loading()}
          loadingLabel="Saving…"
          leadingIcon="save"
          trailingIcon="chevron-down"
          onClick={selected}
        >
          Save project
        </Button>
      )
    })
    flush()
    const button = result.getByRole('button', { name: 'Save project' }) as HTMLButtonElement
    button.click()
    expect(selected).toHaveBeenCalledTimes(1)
    expect(button.type).toBe('button')
    setLoading(true)
    flush()
    expect(result.getByRole('button', { name: 'Saving…' })).toBe(button)
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBe('true')
    button.click()
    expect(selected).toHaveBeenCalledTimes(1)
    setLoading(false)
    flush()
    expect(result.getByRole('button', { name: 'Save project' })).toBe(button)
    expect(button.disabled).toBe(false)
    button.click()
    expect(selected).toHaveBeenCalledTimes(2)
  })

  it('removes the spinner when a text-only button finishes loading', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => {
      finish = resolve
    })
    const result = render(() => {
      const [loading, setLoading] = createOptimistic(false)
      const apply = action(function* () {
        setLoading(true)
        yield pending
        setLoading(false)
      })
      return (
        <Button loading={loading()} onClick={() => void apply()}>
          Apply
        </Button>
      )
    })
    const button = result.getByRole('button', { name: 'Apply' })
    fireEvent.click(button)
    flush()
    expect(button.querySelector('[data-slot="leading"]')).not.toBeNull()
    finish()
    await waitFor(() => {
      flush()
      expect(button.querySelector('[data-slot="leading"]')).toBeNull()
    })
  })

  it('keeps an icon button named during loading and composes ordinary leading/trailing content', () => {
    const result = render(() => (
      <>
        <IconButton icon="x" label="Close editor" loading />
        <Button
          label="Open project"
          leading={<span aria-hidden="true">◇</span>}
          trailing={<kbd>⌘O</kbd>}
        />
      </>
    ))
    flush()
    const close = result.getByRole('button', { name: 'Close editor' }) as HTMLButtonElement
    expect(close.disabled).toBe(true)
    expect(close.getAttribute('aria-busy')).toBe('true')
    expect(close.querySelectorAll('svg').length).toBe(1)
    expect(result.getByRole('button', { name: 'Open project ⌘O' })).toBeDefined()
  })
})

describe('icons and feedback', () => {
  it('updates local aliased SVGs without network access or accepting arbitrary markup', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    let setName!: (name: string) => unknown
    try {
      const result = render(() => {
        const [name, changeName] = createSignal('i-lucide-search')
        setName = changeName
        return <Icon name={name()} label="View icon" />
      })
      flush()
      const icon = result.getByRole('img', { name: 'View icon' })
      const firstSvg = icon.querySelector('svg')!.innerHTML
      expect(firstSvg.length).toBeGreaterThan(0)
      setName('lucide:settings')
      flush()
      expect(icon.querySelector('svg')!.innerHTML).not.toBe(firstSvg)
      setName('<script>alert(1)</script>')
      flush()
      expect(icon.querySelector('script')).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('names urgent feedback and connects its description while leaving dismissal with the host', () => {
    const closed = vi.fn()
    const result = render(() => (
      <Alert
        tone="danger"
        title="Could not save"
        description="The project folder is read only"
        onClose={closed}
        closeLabel="Dismiss save error"
        actions={<Button>Choose folder</Button>}
      />
    ))
    flush()
    const alert = result.getByRole('alert', {
      name: 'Could not save',
      description: 'The project folder is read only'
    })
    expect(alert.contains(result.getByRole('button', { name: 'Choose folder' }))).toBe(true)
    fireEvent.click(result.getByRole('button', { name: 'Dismiss save error' }))
    expect(closed).toHaveBeenCalledTimes(1)
  })
})

describe('Icon semantics and sizing', () => {
  it('follows its parent by default, then applies explicit semantic and CSS sizes on the same icon', () => {
    let setSize!: (size: string | number | undefined) => unknown
    const result = render(() => {
      const [size, changeSize] = createSignal<string | number | undefined>(undefined)
      setSize = changeSize
      return <Icon name="  I-LUCIDE-SEARCH  " size={size()} label="Search" />
    })
    flush()
    const icon = result.getByRole('img', { name: 'Search' }) as HTMLSpanElement
    expect(icon.getAttribute('data-icon')).toBe('search')
    expect(icon.style.width).toBe('')
    setSize('lg')
    flush()
    expect(result.getByRole('img', { name: 'Search' })).toBe(icon)
    expect(icon.getAttribute('data-size')).toBe('lg')
    expect(icon.style.getPropertyValue('--salp-icon-size')).toBe('1.25rem')
    setSize(18)
    flush()
    expect(icon.style.getPropertyValue('--salp-icon-size')).toBe('18px')
    expect(icon.hasAttribute('data-size')).toBe(false)
    setSize('2rem')
    flush()
    expect(icon.style.getPropertyValue('--salp-icon-size')).toBe('2rem')
    setSize(undefined)
    flush()
    expect(icon.style.getPropertyValue('--salp-icon-size')).toBe('')
  })

  it('allows native style overrides and exposes missing local names without creating a second accessible image', () => {
    const result = render(() => (
      <>
        <Icon
          name="mdi:code-json"
          size="sm"
          label="JSON file"
          style={{ width: '2rem', height: '2rem' }}
        />
        <Icon name="__proto__" data-testid="fallback-icon" />
      </>
    ))
    flush()
    const file = result.getByRole('img', { name: 'JSON file' }) as HTMLSpanElement
    expect(file.style.width).toBe('2rem')
    expect(file.style.height).toBe('2rem')
    expect(file.hasAttribute('data-missing')).toBe(false)
    const fallback = result.getByTestId('fallback-icon')
    expect(fallback.getAttribute('aria-hidden')).toBe('true')
    expect(fallback.hasAttribute('data-missing')).toBe(true)
    expect(fallback.querySelector('svg')!.innerHTML.length).toBeGreaterThan(0)
    expect(result.getAllByRole('img').length).toBe(1)
  })
})

it('keeps action names and keyboard descriptions without native title fallbacks', () => {
  const nativeHint = { title: 'Obsolete browser tooltip' }
  const view = render(() => (
    <>
      <Button {...nativeHint}>Save resource</Button>
      <IconButton {...nativeHint} icon="x" label="Close resource" />
      <IconToggleButton
        {...nativeHint}
        icon="filter"
        label="Filter resources"
        pressed={false}
        onPressedChange={() => {}}
      />
      <TabAction {...nativeHint} label="Close tab">
        <Icon name="x" />
      </TabAction>
      <Kbd {...nativeHint} value="ArrowUp" />
    </>
  ))
  flush()
  for (const name of ['Save resource', 'Close resource', 'Filter resources', 'Close tab']) {
    expect(view.getByRole('button', { name }).hasAttribute('title')).toBe(false)
  }
  expect(view.getByLabelText('Arrow Up').textContent).toBe('Up')
  expect(view.container.querySelector('[title]')).toBeNull()
})

it('reports clamped determinate progress and switches to an indeterminate sweep without a value', () => {
  const [value, setValue] = createSignal<number | undefined>(5)
  const view = render(() => <Progress label="Import files" max={20} value={value()} />)
  flush()
  const bar = view.getByRole('progressbar', { name: 'Import files' })
  expect(bar.getAttribute('aria-valuenow')).toBe('5')
  expect(bar.getAttribute('aria-valuemax')).toBe('20')
  expect((bar.querySelector('[data-slot=progress-indicator]') as HTMLElement).style.width).toBe(
    '25%'
  )
  setValue(40)
  flush()
  expect(bar.getAttribute('aria-valuenow')).toBe('20')
  setValue(undefined)
  flush()
  expect(bar.hasAttribute('aria-valuenow')).toBe(false)
  expect(bar.hasAttribute('data-indeterminate')).toBe(true)
})
