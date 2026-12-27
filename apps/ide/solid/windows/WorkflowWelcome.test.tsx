import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { SettingsModel, SettingsSnapshot } from './contracts'
import { WorkflowWelcome } from './WorkflowWelcome'

it('asks once how the user works and previews what each workflow opens', () => {
  const chooseWorkflow = vi.fn()
  const snapshot = {
    open: false,
    workflowPending: true,
    fields: [
      {
        id: 'editorWorkflow',
        section: 'editors',
        kind: 'select',
        label: 'How you work',
        value: 'balanced'
      }
    ],
    editorDefaults: [
      {
        id: 'geometry',
        label: 'Models',
        icon: 'box',
        value: 'model-edit',
        options: [
          { value: 'text', label: 'Text Editor' },
          { value: 'model-edit', label: 'Model Studio' }
        ]
      }
    ]
  } as unknown as SettingsSnapshot
  const model = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    commands: { chooseWorkflow }
  } as unknown as SettingsModel
  const view = render(() => <WorkflowWelcome model={model} />)
  try {
    flush()
    const preview = screen.getByRole('list', { name: 'What opens by default' })
    expect(within(preview).getByText('Model Studio')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Code' }))
    flush()
    expect(within(preview).getByText('Text Editor')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start creating' }))
    expect(chooseWorkflow).toHaveBeenCalledWith('coder')
  } finally {
    view.unmount()
  }
})
