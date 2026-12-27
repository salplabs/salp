import { render } from '@solidjs/web'
import { fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { ComponentWorkbench } from '../ComponentWorkbench'

// Mounting the complete gallery takes seconds in jsdom.
it('retains the shared example model across separate fields and dialog owners', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <ComponentWorkbench />, root)
  try {
    flush()
    const projectName = screen.getByRole('textbox', { name: 'Project name' }) as HTMLInputElement
    fireEvent.input(projectName, { target: { value: 'Cinder coast' } })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open dialog' }))
    flush()
    // The modal makes the page inert, which Testing Library's queries don't treat as hidden.
    const dialog = await screen.findByRole('dialog')
    const resourceName = within(dialog).getByRole('textbox', { name: 'Name' }) as HTMLInputElement
    expect(resourceName.value).toBe('Cinder coast')
    fireEvent.input(resourceName, { target: { value: 'Coastal fog' } })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    flush()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('textbox', { name: 'Project name' })).toBe(projectName)
    expect(projectName.value).toBe('Coastal fog')
    expect(screen.getByRole('tablist', { name: 'Editor modes' })).not.toBeNull()
    expect(screen.getByRole('tablist', { name: 'Panel modes' })).not.toBeNull()
  } finally {
    dispose()
    root.remove()
  }
}, 30_000)
