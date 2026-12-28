import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  onCleanup,
  onSettled,
  refresh,
  Show,
  untrack
} from 'solid-js'
import { Button, Empty, LoadingState } from '@salpland/ui'
import type { CodeEditorHost } from '../../app/workbench/codeEditor/types'
import type { NativePane, NativePaneServices, NativeTextPane } from './nativePane'
import { useEditorServices } from './useEditorServices'

type EditorModule = Pick<
  typeof import('../../app/workbench/codeEditor/codeEditor'),
  'createCodeEditor'
>
const loadEditor = (): Promise<EditorModule> => import('../../app/workbench/codeEditor/codeEditor')
type TextAttachment = { binding: NativeTextPane; target: HTMLElement }

/** Solid owns the editor and its lifetime. The session only lends it documents. */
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
  const attachment = createMemo<TextAttachment | null>(
    () => {
      const binding = pane(),
        target = props.target
      return binding?.type === 'text' && target ? { binding, target } : null
    },
    {
      equals: (previous, next) =>
        previous?.target === next?.target &&
        previous?.binding.key === next?.binding.key &&
        previous?.binding.connectionId === next?.binding.connectionId
    }
  )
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
      <Show when={attachment()} keyed>
        {slot => <TextRenderer attachment={slot} binding={pane} load={props.load ?? loadEditor} />}
      </Show>
    </>
  )
}

/** Module readiness, failure and retry are one native async computation. */
function TextRenderer(props: {
  attachment: TextAttachment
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
            <TextRuntime
              attachment={props.attachment}
              binding={props.binding}
              create={ready.create}
            />
          )}
        </Show>
      </Loading>
    </Errored>
  )
}

/** A resolved attachment owns only its imperative view and borrowed connection. */
function TextRuntime(props: {
  attachment: TextAttachment
  binding: () => NativePane | null
  create: EditorModule['createCodeEditor']
}) {
  let current = untrack(() => props.attachment.binding)
  const options = () => current.options
  let editor: CodeEditorHost | undefined = untrack(() =>
    props.create({
      input: () => options().input(),
      document: () => options().document?.(),
      viewState: () => options().viewState?.(),
      texturePreview: texture => options().texturePreview?.(texture) ?? Promise.resolve(null),
      onModelValue: value => options().onModelValue?.(value),
      onCursor: cursor => options().onCursor?.(cursor)
    })
  )
  let release: (() => void) | undefined
  const dispose = () => {
    const retiring = editor
    editor = undefined
    // The editor hands over its state before it goes, and before its connection does.
    try {
      untrack(() => retiring?.dispose())
    } finally {
      release?.()
      release = undefined
    }
  }
  onCleanup(dispose)
  createEffect(props.binding, binding => {
    if (
      binding?.type !== 'text' ||
      binding.key !== current.key ||
      binding.connectionId !== current.connectionId
    )
      return
    current = binding
    untrack(() => editor?.update())
  })
  onSettled(() => {
    try {
      untrack(() => {
        editor!.mount(props.attachment.target)
        release = current.connect(editor!)
      })
    } catch (cause) {
      dispose()
      throw cause
    }
  })
  return null
}
