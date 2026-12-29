import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { expect, it } from 'vitest'
import { createUiExtensionHost } from '@salpland/ide-extension-api'
import { activate } from '@salpland/example-ui-extension'
import notesManifest from '../../../../packages/example-ui-extension/manifest.json'
import { SolidSidebarProvider } from '../sidebar/SidebarContext'
import { ExtensionSurfaces } from './ExtensionSurfaces'

it('shares a real example draft across contributed sidebar/window and releases both on unload', async () => {
  const values = new Map<string, string>()
  const runtime = createUiExtensionHost({
    storage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value)
      },
      removeItem: key => {
        values.delete(key)
      }
    }
  })
  runtime.install(notesManifest, activate)
  await runtime.enable(notesManifest.id)
  const outlet = document.createElement('div')
  document.body.append(outlet)
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => (
    <SolidSidebarProvider request={null}>
      <ExtensionSurfaces runtime={runtime} mount={() => outlet} />
    </SolidSidebarProvider>
  ))
  try {
    flush()
    const sidebar = screen.getByRole('textbox', { name: 'Extension notes' }) as HTMLTextAreaElement
    sidebar.focus()
    fireEvent.input(sidebar, { target: { value: 'Shared extension draft' } })
    flush()
    expect(document.activeElement).toBe(sidebar)
    expect(await runtime.runCommand('extension.example-ui-extension.window')).toBe(true)
    flush()
    await screen.findByRole('dialog', { name: 'Example Notes' })
    const fields = screen.getAllByRole('textbox', {
      name: 'Extension notes',
      hidden: true
    }) as HTMLTextAreaElement[]
    expect(fields).toHaveLength(2)
    expect(fields.map(field => field.value)).toEqual([
      'Shared extension draft',
      'Shared extension draft'
    ])
    fireEvent.input(fields[1]!, { target: { value: 'Edited in the window' } })
    flush()
    expect(fields[0]!.value).toBe('Edited in the window')
    runtime.disable(notesManifest.id)
    flush()
    expect(document.querySelector('[data-extension-sidebar]')).toBeNull()
    expect(document.querySelector('[data-extension-window]')).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(await runtime.runCommand('extension.example-ui-extension.window')).toBe(false)
    await runtime.enable(notesManifest.id)
    flush()
    expect(
      (screen.getByRole('textbox', { name: 'Extension notes' }) as HTMLTextAreaElement).value
    ).toBe('Edited in the window')
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(event.code)
      )
    ).toEqual([])
  } finally {
    view.unmount()
    runtime.dispose()
    outlet.remove()
    capture.stop()
  }
})
