import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  onCleanup,
  refresh,
  Show,
  untrack
} from 'solid-js'
import { Button, Empty, LoadingState } from '@salpland/ui'
import type { NativePane, NativePaneServices, NativeTextPane } from './nativePane'
import { useEditorServices } from './useEditorServices'

type EditorModule = Pick<
  typeof import('../../app/workbench/codeEditor/codeEditor'),
  'createCodeEditor'
>
const loadEditor = (): Promise<EditorModule> => import('../../app/workbench/codeEditor/codeEditor')

/**
 * Solid owns the editor and its lifetime. The session only lends it documents, one after the other:
 * the next one gets the same view, also if it still has to load.
 */
export function NativeTextEditor(props: {
  services: NativePaneServices | undefined
  target: HTMLElement | undefined
  load?: () => Promise<EditorModule>
}) {
  if ('gpu' in navigator)
    void import('../../app/workbench/codeEditor/gpu').then(({ prepareGpu }) => prepareGpu())
  const { value: services } = useEditorServices(() => props.services)
  const [pane, setPane] = createSignal<NativePane | null>(null, { ownedWrite: true })
  createEffect(services, service => {
    const sync = () => setPane(service?.getNativePane() ?? null)
    const unsubscribe = service?.subscribeNativePane(sync)
    sync()
    return unsubscribe
  })
  const outlet = createMemo<HTMLElement | undefined>(previous => {
    const type = pane()?.type
    if (type === 'text') return props.target
    return type === 'loading' && previous === props.target ? previous : undefined
  })
  const failure = createMemo(() => {
    const binding = pane()
    return binding?.type === 'error' ? binding : null
  })
  return (
    <>
      <Show when={pane()?.type === 'loading'}>
        <LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />
      </Show>
      <Show when={failure()}>
        {failure => (
          <Empty
            class="absolute inset-0"
            tone="danger"
            title="Could not open this editor"
            description={failure().message}
            actions={
              failure().retry ? (
                <Button label="Try again" size="sm" onClick={() => failure().retry?.()} />
              ) : undefined
            }
          />
        )}
      </Show>
      <Show when={outlet()} keyed>
        {target => <TextRenderer target={target} binding={pane} load={props.load ?? loadEditor} />}
      </Show>
    </>
  )
}

/** Module readiness, failure and retry are one native async computation. */
function TextRenderer(props: {
  target: HTMLElement
  binding: () => NativePane | null
  load: () => Promise<EditorModule>
}) {
  // Every answer is a new object, so a refreshed one also creates a view again that failed before,
  // although import() returns the same cached module.
  const renderer = createMemo(() =>
    props.load().then(({ createCodeEditor }) => ({ create: createCodeEditor }))
  )
  return (
    <Errored
      fallback={cause => (
        <Empty
          class="absolute inset-0"
          tone="danger"
          title="Could not open this editor"
          description={cause() instanceof Error ? (cause() as Error).message : String(cause())}
          actions={
            <Button
              label="Try again"
              size="sm"
              onClick={() => {
                void refresh(renderer)
              }}
            />
          }
        />
      )}
    >
      <Loading
        fallback={<LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />}
      >
        <Show when={renderer()} keyed>
          {ready => (
            <TextRuntime target={props.target} binding={props.binding} create={ready.create} />
          )}
        </Show>
      </Loading>
    </Errored>
  )
}

/** Owns the imperative view, and borrows a connection for each document that it shows. */
function TextRuntime(props: {
  target: HTMLElement
  binding: () => NativePane | null
  create: EditorModule['createCodeEditor']
}) {
  let current: NativeTextPane | undefined
  let release: (() => void) | undefined
  const options = () => current!.options
  const editor = untrack(() =>
    props.create({
      input: () => options().input(),
      document: () => options().document?.(),
      viewState: () => options().viewState?.(),
      texturePreview: texture => options().texturePreview?.(texture) ?? Promise.resolve(null),
      onModelValue: value => options().onModelValue?.(value),
      onCursor: cursor => options().onCursor?.(cursor)
    })
  )
  /** The editor hands over its state before it goes, and before its connection does. */
  const leave = (go: () => void) => {
    try {
      untrack(go)
    } finally {
      release?.()
      release = undefined
      current = undefined
    }
  }
  onCleanup(() => leave(() => editor.dispose()))
  const show = (pane: NativePane | null): void => {
    // Every other pane takes this editor away.
    if (pane?.type !== 'text') {
      if (current) leave(() => editor.close())
      return
    }
    if (current?.key === pane.key && current.connectionId === pane.connectionId) {
      current = pane
      return untrack(() => editor.update())
    }
    if (current) leave(() => editor.close())
    current = pane
    try {
      untrack(() => {
        editor.mount(props.target)
        release = pane.connect(editor)
      })
    } catch (cause) {
      leave(() => editor.dispose())
      throw cause
    }
  }
  createEffect(props.binding, show)
  return null
}
