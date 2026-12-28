import { editorPanelLayoutCache } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { emptyFormSchema } from '@salpland/editor-json-form'
import { SolidJsonForm } from '../../../features/json-form/SolidJsonForm'
import { useNativeFeatureModel } from '../../../editor/useNativeFeatureModel'
import { createMemo, createSignal, flush, OBSERVE } from 'solid-js'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled as settledTick } from '../../../../app/runtime/settled'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDocumentResource } from '../../../../app/workbench/resources/editorResources'
import { createJsonFormTab } from '../../../../app/features/json-form/jsonFormContracts'
import { jsonFormEditorDefinition } from '../../../../app/features/json-form/jsonFormEditorDefinition'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import type { JsonVisualModel } from '../../../features/json-form/contracts'
import { JsonVisualEditor } from '../../../features/json-form/JsonVisualEditor'
import { useNativeJsonPane } from './useNativeJsonPane'
import { rangeGeometry } from '../../../../test/rangeGeometry'

const geometry = rangeGeometry()
beforeEach(geometry.install)
const cleanups: Array<() => void> = []
afterEach(() => {
  geometry.restore()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function preparePane(
  session: () => EditorSession | null,
  changes: ReturnType<typeof vi.fn>,
  read: () => Pick<EditorPaneRenderContext, 'session' | 'tab' | 'viewState' | 'readonly'> | null
) {
  const context = createMemo<EditorPaneRenderContext | null>(() => {
    const pane = read()
    return pane
      ? {
          ...pane,
          fontSize: 13,
          tabSize: 4,
          onCursor: vi.fn(),
          actions: { state: {}, actionGroups: [], emit: vi.fn() }
        }
      : null
  })
  const props = createMemo(() =>
    context() ? { ...jsonFormEditorDefinition.getProps(context()), onStateChange: changes } : {}
  )
  return () =>
    useNativeJsonPane({
      key: createMemo(() => session()?.tab.id ?? ''),
      session,
      context,
      props,
      loading: () => false,
      error: () => null,
      retry: vi.fn(),
      isCurrent: (candidate: EditorSession, key: string) =>
        session() === candidate && candidate.tab.id === key,
      binding: {}
    } as unknown as NativePaneAdapterInput)
}

async function fixture(
  shared?: ReturnType<typeof createDocumentResource>,
  id = 'json-view',
  echoChrome = false,
  workspaceKey?: string
) {
  const resource =
    shared ??
    createDocumentResource({
      identity: 'json-resource',
      initialSource: '{"name":"Bee","enabled":false,"settings":{"health":10}}',
      parse: async source => JSON.parse(source)
    })
  await resource.flush()
  const tab = createJsonFormTab({ id, path: 'BP/entity.json', documentId: 'canonical' })
  const current = createSignal<EditorSession | null>({
    workspaceKey,
    tab,
    resources: [resource],
    viewState: {},
    definition: jsonFormEditorDefinition
  } as unknown as EditorSession)
  const readonly = createSignal(false)
  const changes = vi.fn()
  const chrome = createSignal<EditorPaneHandle | null>(null)
  const mount = preparePane(current[0], changes, () => {
    if (echoChrome) void chrome[0]()?.capabilities?.jsonForm?.query?.()
    const session = current[0]()
    return session
      ? { tab: session.tab, session, viewState: session.viewState, readonly: readonly[0]() }
      : null
  })
  const scope = createLifetime()
  const adapter = scope.run(mount)!
  await settledTick()
  const pane = adapter.pane()
  if (pane?.type !== 'feature') throw new Error('Expected admitted Visual Editor')
  const model = pane.model as JsonVisualModel
  chrome[1](adapter.handle())
  cleanups.push(() => {
    scope.dispose()
    if (!shared) resource.dispose()
  })
  return { resource, adapter, model, current, readonly, changes, scope }
}
describe('native visual JSON over canonical resources', () => {
  it('waits for the first canonical source validation before restoring a saved focus, then retains its model', async () => {
    let resolveRead!: (source: string) => void
    const source =
      '{"minecraft:entity":{"description":{"identifier":"test:restored"},"components":{}}}'
    const resource = createDocumentResource({
      identity: 'delayed-visual',
      parse: async source => JSON.parse(source),
      initialRead: () =>
        new Promise<string>(resolve => {
          resolveRead = resolve
        })
    })
    const viewState = { jsonForm: { focus: '/minecraft:entity', expanded: ['/minecraft:entity'] } }
    const tab = createJsonFormTab({
      id: 'restored-visual',
      path: 'BP/entity.json',
      documentId: 'delayed-visual'
    })
    const current = createSignal<EditorSession | null>({
      tab,
      resources: [resource],
      viewState,
      definition: jsonFormEditorDefinition
    } as unknown as EditorSession)
    const changes = vi.fn()
    const scope = createLifetime()
    cleanups.push(() => {
      scope.dispose()
      resource.dispose()
    })
    const adapter = scope.run(() => {
      const mount = preparePane(current[0], changes, () => {
        const session = current[0]()
        return session ? { tab, session, viewState, readonly: false } : null
      })
      return mount()
    })!
    await settledTick()
    expect(adapter.pane()?.type).toBe('loading')
    expect(adapter.handle()).toBeNull()
    expect(changes).not.toHaveBeenCalled()
    resolveRead(source)
    await resource.flush()
    await settledTick()
    const admitted = adapter.pane()
    if (admitted?.type !== 'feature') throw new Error('Visual editor was not admitted')
    const model = admitted.model as JsonVisualModel
    expect(model.getSnapshot()).toMatchObject({ focus: '/minecraft:entity', source })
    await resource.commitSource(source.replace('test:restored', 'test:edited'))
    await settledTick()
    expect(adapter.pane()).toBe(admitted)
    expect(model.getSnapshot().focus).toBe('/minecraft:entity')
    expect(resource.history.undoSize).toBe(1)
  })
  it('edits through the existing source history and keeps independent form gestures distinct across views', async () => {
    const f = await fixture()
    const other = await fixture(f.resource, 'other-view')
    f.model.commands.gesture('start')
    f.model.commands.edit({ kind: 'set', pointer: '/name', value: 'Fox' })
    f.model.commands.gesture('end')
    await f.resource.flush()
    other.model.commands.gesture('start')
    other.model.commands.edit({ kind: 'set', pointer: '/enabled', value: true })
    other.model.commands.gesture('end')
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)).toMatchObject({ name: 'Fox', enabled: true })
    await f.resource.undo()
    expect(JSON.parse(f.resource.source.value)).toMatchObject({ name: 'Fox', enabled: false })
    await f.resource.redo()
    expect(other.model.getSnapshot().value).toMatchObject({ name: 'Fox', enabled: true })
    expect(f.model.getSnapshot()).not.toHaveProperty('resources')
    expect(() => JSON.stringify(f.model.getSnapshot())).not.toThrow()
  })
  it('uses current readonly guards and leaves a retiring view state with its original tab', async () => {
    const f = await fixture()
    f.readonly[1](true)
    await settledTick()
    const identity = f.adapter.pane()?.type === 'feature' ? f.adapter.pane().connectionId : null
    f.model.commands.edit({ kind: 'set', pointer: '/name', value: 'Forbidden' })
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value).name).toBe('Bee')
    expect(f.adapter.pane()?.type === 'feature' ? f.adapter.pane().connectionId : null).toBe(
      identity
    )
    f.model.commands.navigate('/settings')
    const before = f.resource.source.value
    f.current[1](null)
    f.model.commands.edit({ kind: 'set', pointer: '/name', value: 'Retired' })
    await f.resource.flush()
    expect(f.resource.source.value).toBe(before)
    expect(f.changes.mock.calls.at(-1)?.[0]).toMatchObject({ focus: '/settings' })
    expect(f.adapter.pane()).toBeNull()
  })
  it('releases the native document projection when its session retires', async () => {
    const f = await fixture()
    f.current[1](null)
    await settledTick()
    const read = vi.spyOn(f.resource, 'read')
    await f.resource.commitSource('{"name":"After close","enabled":true}')
    await settledTick()
    flush()
    expect(read).not.toHaveBeenCalled()
    expect(f.adapter.pane()).toBeNull()
    expect(f.adapter.handle()).toBeNull()
  })
  it('settles canonical toolbar projection when it rebuilds pane props after native state changes', async () => {
    const f = await fixture(undefined, 'chrome-loop', true)
    const published = vi.fn()
    const release = f.model.subscribe(published)
    f.adapter.handle()!.capabilities!.jsonForm!.setQuery!('health')
    flush()
    await settledTick()
    expect(f.model.getSnapshot().query).toBe('health')
    expect(published.mock.calls.length).toBeLessThan(5)
    f.model.commands.panels.setCollapsed('outline', true)
    flush()
    await settledTick()
    expect(f.model.getSnapshot().panels.state.collapsed.outline).toBe(true)
    expect(published.mock.calls.length).toBeLessThan(8)
    release()
  })
  it('commits an embedded expression once on close, keeps Escape inert and never commits a disposed field', async () => {
    const resource = createDocumentResource({
      identity: 'code-resource',
      initialSource: '{"expression":"query.is_baby"}',
      parse: async source => JSON.parse(source)
    })
    await resource.flush()
    const f = await fixture(resource, 'embedded-json', true)
    cleanups.unshift(() => resource.dispose())
    const schema = emptyFormSchema({
      types: ['object'],
      properties: [
        {
          name: 'expression',
          required: false,
          schema: emptyFormSchema({
            types: ['string'],
            embeddedLanguages: [
              {
                language: 'molang',
                starts_with: [],
                not_starts_with: [],
                leading_slash: 'optional'
              }
            ]
          })
        }
      ]
    })
    const [currentSchema, setCurrentSchema] = createSignal(schema)
    const Form = () => {
      const { state, commands } = useNativeFeatureModel(() => f.model)
      return (
        <SolidJsonForm
          schema={currentSchema()}
          value={state().value}
          documentKey="embedded-json"
          filePath="BP/entity.json"
          onEdit={edit => commands().edit(edit)}
          codeOptions={(pointer, language) => commands().codeOptions(pointer, language)}
        />
      )
    }
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(Form)
    cleanups.push(view.unmount)
    const open = async () => {
      fireEvent.focus(view.getByRole('textbox', { name: 'Expression' }))
      flush()
      // The first open loads the editor and language support asynchronously.
      await waitFor(() => expect(document.querySelector('.salp-code')).toBeTruthy(), {
        timeout: 5000
      })
      return document.querySelector<HTMLElement>('.salp-code-content')!
    }
    try {
      const editor = await open()
      write(editor, 'query.is_adult')
      flush()
      setCurrentSchema({
        ...schema,
        description: 'Documentation arrived',
        properties: schema.properties.map(property => ({
          ...property,
          schema: { ...property.schema, description: 'Updated expression help' }
        }))
      })
      flush()
      expect(document.querySelector('.salp-code-content')).toBe(editor)
      await waitFor(() => expect(editor.textContent).toBe('query.is_adult'))
      expect(JSON.parse(resource.source.value).expression).toBe('query.is_baby')
      fireEvent.keyDown(editor, { key: 'Enter' })
      flush()
      await waitFor(() =>
        expect(JSON.parse(resource.source.value).expression).toBe('query.is_adult')
      )
      await resource.flush()
      expect(resource.history.canUndo).toBe(true)
      await resource.undo()
      expect(JSON.parse(resource.source.value).expression).toBe('query.is_baby')
      await resource.redo()
      await settledTick()
      flush()
      const canceled = await open()
      write(canceled, 'query.is_alive')
      fireEvent.keyDown(canceled, { key: 'Escape' })
      flush()
      await waitFor(() => expect(document.querySelector('.salp-code')).toBeNull())
      expect(JSON.parse(resource.source.value).expression).toBe('query.is_adult')
      const retiring = await open()
      write(retiring, 'query.is_baby')
      view.unmount()
      await settledTick()
      flush()
      expect(JSON.parse(resource.source.value).expression).toBe('query.is_adult')
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
  it('renders native controls, commits text on Enter and preserves the unaffected control owner', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const f = await fixture(undefined, 'rootless-controls', true)
    const view = render(() => <JsonVisualEditor model={f.model} />)
    cleanups.push(() => view.unmount())
    try {
      flush()
      const input = view.getByRole('textbox', { name: 'Name' })
      const toggle = view.getByRole('switch', { name: 'Enabled' })
      fireEvent.input(input, { target: { value: 'Fox' } })
      flush()
      fireEvent.keyDown(input, { key: 'Enter' })
      await f.resource.flush()
      await settledTick()
      flush()
      expect(JSON.parse(f.resource.source.value).name).toBe('Fox')
      expect(view.getByRole('switch', { name: 'Enabled' })).toBe(toggle)
      fireEvent.click(toggle)
      await f.resource.flush()
      await settledTick()
      flush()
      expect(JSON.parse(f.resource.source.value).enabled).toBe(true)
      await f.resource.undo()
      await settledTick()
      flush()
      expect(view.getByRole('switch', { name: 'Enabled' }).getAttribute('aria-checked')).toBe(
        'false'
      )
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
})
/** Replaces the text of a code editor the way a user does. */
function write(content: HTMLElement, text: string) {
  fireEvent.keyDown(content, { key: 'a', ctrlKey: true })
  const event = new InputEvent('beforeinput', {
    inputType: 'insertText',
    data: text,
    bubbles: true,
    cancelable: true
  })
  // jsdom does not tell what an input would replace.
  content.dispatchEvent(Object.assign(event, { getTargetRanges: () => [] }))
}

it('restores native JSON panel state for the same project and file across a new tab identity', async () => {
  const cache = editorPanelLayoutCache()
  cache.clear('json-cache-project')
  const first = await fixture(undefined, 'cache-first', false, 'json-cache-project')
  first.model.commands.panels.setSize('outline', 320)
  first.model.commands.panels.setCollapsed('outline', true)
  first.model.commands.panels.activate('settings')
  flush()
  const expected = first.model.getSnapshot().panels.state
  first.scope.dispose()
  const reopened = await fixture(first.resource, 'cache-new-tab', false, 'json-cache-project')
  flush()
  expect(reopened.model.getSnapshot().panels.state).toEqual(expected)
  const isolated = await fixture(first.resource, 'cache-other-project', false, 'json-cache-other')
  flush()
  expect(isolated.model.getSnapshot().panels.state.collapsed.outline).toBe(false)
  cache.clear('json-cache-project')
})
