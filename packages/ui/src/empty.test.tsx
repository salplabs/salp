import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, onSettled } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Button, Empty, EmptyState, SidebarEmptyState } from './index'

describe('shared empty presentation', () => {
  it('connects explicit announcement semantics while keeping its icon decorative and action native', () => {
    const create = vi.fn()
    const view = render(() => (
      <Empty
        role="status"
        icon="folder"
        title="No project open"
        description="Choose a folder to get started."
        actions={<Button onClick={create}>Open folder</Button>}
      />
    ))
    flush()
    const state = view.getByRole('status', {
      name: 'No project open',
      description: 'Choose a folder to get started.'
    })
    expect(view.queryByRole('img')).toBeNull()
    expect(state.contains(view.getByRole('button', { name: 'Open folder' }))).toBe(true)
    fireEvent.click(view.getByRole('button', { name: 'Open folder' }))
    expect(create).toHaveBeenCalledOnce()
  })

  it('owns title, custom content and actions once through variant and tone changes', () => {
    const mounted = vi.fn(),
      disposed = vi.fn()
    let update!: () => void
    function Content() {
      mounted()
      onSettled(() => disposed)
      return <input aria-label="Recovery note" />
    }
    const view = render(() => {
      const [compact, setCompact] = createSignal(false)
      update = () => setCompact(true)
      return (
        <Empty
          title="No matches"
          variant={compact() ? 'sidebar' : 'default'}
          compact={compact()}
          tone={compact() ? 'warning' : 'neutral'}
          actions={<Button>Clear filter</Button>}
        >
          <Content />
        </Empty>
      )
    })
    flush()
    const input = view.getByRole('textbox', { name: 'Recovery note' }) as HTMLInputElement
    const action = view.getByRole('button', { name: 'Clear filter' })
    input.value = 'Keep this draft'
    update()
    flush()
    expect(view.getByRole('textbox', { name: 'Recovery note' })).toBe(input)
    expect(input.value).toBe('Keep this draft')
    expect(view.getByRole('button', { name: 'Clear filter' })).toBe(action)
    expect(mounted).toHaveBeenCalledOnce()
    expect(disposed).not.toHaveBeenCalled()
    view.unmount()
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('keeps both compatibility names on the canonical implementation without unsolicited live regions', () => {
    const view = render(() => (
      <>
        <EmptyState title="Empty editor" />
        <SidebarEmptyState icon="search" title="No matching files" compact />
      </>
    ))
    flush()
    expect(
      view
        .getByText('Empty editor')
        .closest('[data-variant="default"]')
        ?.classList.contains('salp-empty')
    ).toBe(true)
    expect(
      view
        .getByText('No matching files')
        .closest('[data-variant="sidebar"]')
        ?.classList.contains('salp-empty')
    ).toBe(true)
    expect(view.queryByRole('status')).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
  })
})
