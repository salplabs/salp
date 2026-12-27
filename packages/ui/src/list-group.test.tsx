import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  ActionCard,
  Badge,
  ListGroup,
  ListItem,
  ListItemSeparator,
  PageSection,
  ToolbarButton
} from './index'

describe('page lists and action cards', () => {
  it('activates the whole item while nested actions remain sibling controls', () => {
    const open = vi.fn(),
      more = vi.fn()
    const view = render(() => (
      <PageSection title="Recent" count={2}>
        <ListGroup>
          <ListItem
            as="article"
            headingLevel={3}
            title="Castle Builders"
            titleExtra={<Badge label="Open" size="xs" />}
            meta={
              <>
                <span>Salp workspace</span>
                <ListItemSeparator />
                <span>Opened 5 hr. ago</span>
              </>
            }
            onActivate={open}
            activateLabel="Open Castle Builders"
            actions={
              <ToolbarButton
                icon="ellipsis"
                label="More actions for Castle Builders"
                onClick={more}
              />
            }
          />
          <ListItem title="Weather Systems" footer={<Badge label="Invalid project" size="xs" />} />
        </ListGroup>
      </PageSection>
    ))
    flush()
    const section = view.getByRole('region', { name: 'Recent' })
    expect(section.textContent).toContain('2')
    const activate = view.getByRole('button', { name: 'Open Castle Builders' })
    const action = view.getByRole('button', { name: 'More actions for Castle Builders' })
    // A button inside the activation target would be invalid nested interactive content.
    expect(activate.contains(action)).toBe(false)
    expect(view.getByRole('heading', { level: 3, name: 'Castle Builders' })).toBeTruthy()
    fireEvent.click(action)
    expect(more).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(activate)
    expect(open).toHaveBeenCalledOnce()
    // Items without onActivate expose no extra button.
    expect(view.getAllByRole('button')).toHaveLength(2)
  })

  it('names an action card by its title, describes it and guards loading and disabled states', () => {
    const create = vi.fn()
    const view = render(() => (
      <>
        <ActionCard
          data-testid="create"
          emphasis="primary"
          icon="plus"
          title="Create a new project"
          description="Start from a template."
          onClick={create}
        />
        <ActionCard icon="folder-open" title="Open an existing project" loading onClick={create} />
      </>
    ))
    flush()
    const card = view.getByTestId('create')
    expect(card.getAttribute('data-emphasis')).toBe('primary')
    expect(view.getByRole('button', { name: /^Create a new project/ })).toBe(card)
    fireEvent.click(card)
    expect(create).toHaveBeenCalledOnce()
    const busy = view.getByRole('button', {
      name: /^Open an existing project/
    }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBe('true')
  })
})
