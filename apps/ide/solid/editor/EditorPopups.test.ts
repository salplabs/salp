import { afterEach, expect, it, vi } from 'vitest'
import { closeEditors, connectProject, openEditor, uriOf } from '../../test/codeEditor'

afterEach(closeEditors)

const filePath = 'main.json'
const uri = uriOf(filePath)
const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }

it('renders diagnostic text, severity and safe actions in the editor hover', async () => {
  const { client, server, project } = await connectProject({ codeActionProvider: true })
  const page = vi.fn()
  client.host.openPage = page
  const { editor } = openEditor({ filePath, modelValue: '{}', lspClient: client, lspUri: uri })
  const { hover } = editor.features!
  const diagnostic = {
    range,
    severity: 2,
    message: 'Unexpected `<script>`',
    data: { help: 'Use `<item>`.' },
    source: 'salp',
    code: 0,
    relatedInformation: [
      {
        location: { uri: uriOf('a%20b.json'), range },
        message: '<img> already defined'
      }
    ]
  }
  const publish = (href: string) =>
    server.notify('textDocument/publishDiagnostics', {
      uri,
      diagnostics: [{ ...diagnostic, codeDescription: { href } }]
    })
  publish('https://example.org/rule')
  await vi.waitFor(() => expect(server.methods()).toContain('textDocument/codeAction'))
  server.answer('textDocument/codeAction', [
    { title: 'Fix', kind: 'quickfix', command: { title: 'Fix', command: 'fix' } }
  ])
  await vi.waitFor(() => expect(editor.features!.local?.fixAt).toBe(0))
  await hover.showAt(1)
  const popup = document.querySelector<HTMLElement>('.salp-hover')!
  expect(popup.querySelector('[role="img"][aria-label="warning"]')?.getAttribute('data-icon')).toBe(
    'triangle-alert'
  )
  expect([...popup.querySelectorAll('code')].map(code => code.textContent)).toEqual([
    '<script>',
    '<item>'
  ])
  expect(popup.querySelector('script, item, img')).toBeNull()
  expect(popup.textContent).toContain('<img> already defined')
  expect(popup.textContent).toContain('salp 0')
  const button = (label: string) =>
    [...popup.querySelectorAll<HTMLButtonElement>('button.salp-button')].find(
      item => item.textContent?.trim() === label
    )
  button('a b.json:1:1')!.click()
  await vi.waitFor(() =>
    expect(project.openLocation).toHaveBeenCalledWith('a%20b.json', range.start)
  )
  button('Documentation')!.click()
  expect(page).toHaveBeenCalledWith('https://example.org/rule')
  const root = popup.firstElementChild!
  button('Quick fix')!.click()
  expect(root.childElementCount).toBe(0)
  expect(popup.hidden).toBe(true)
  expect(popup.childElementCount).toBe(0)
  publish('javascript:alert(1)')
  await hover.showAt(1)
  expect(button('Documentation')).toBeUndefined()
})

it('shows the active overload and parameter beside the rendered documentation', async () => {
  const { client, server } = await connectProject({ signatureHelpProvider: {} })
  const { editor, press } = openEditor({
    filePath,
    modelValue: 'f(',
    lspClient: client,
    lspUri: uri
  })
  editor.features!.signature.open()
  server.answer('textDocument/signatureHelp', {
    signatures: [
      { label: 'f(<a>)', parameters: [{ label: '<a>', documentation: '**First**' }] },
      { label: 'f(b)', parameters: [{ label: [2, 3] }], documentation: 'Second' }
    ]
  })
  const popup = () => document.querySelector<HTMLElement>('.salp-signature')!
  await vi.waitFor(() => expect(popup()?.querySelector('.salp-badge')?.textContent).toBe('1/2'))
  expect(popup().querySelector('code')!.textContent).toBe('f(<a>)')
  expect(popup().querySelector('code strong')!.textContent).toBe('<a>')
  expect(popup().querySelector('.salp-doc strong')!.textContent).toBe('First')
  const first = popup().firstElementChild!
  press('ArrowUp', { altKey: true })
  await vi.waitFor(() => expect(popup().querySelector('.salp-badge')?.textContent).toBe('2/2'))
  expect(first.childElementCount).toBe(0)
  expect(popup().querySelector('code strong')!.textContent).toBe('b')
  expect(popup().querySelector('.salp-doc')!.textContent?.trim()).toBe('Second')
  press('Escape')
  expect(popup().childElementCount).toBe(0)
})
