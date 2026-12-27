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
import type { Extension } from '@codemirror/state'
import type { CodeMirrorRuntime } from '../../app/workbench/codemirror/runtime/types'
import type { NativePane, NativePaneServices, NativeTextPane } from './nativePane'
import { useEditorServices } from './useEditorServices'

type TextRuntimeModule = typeof import('../../app/workbench/codemirror/runtime/codeMirrorRuntime')
const loadRuntime = () => import('../../app/workbench/codemirror/runtime/codeMirrorRuntime')
type TextRendererModule = {
  create: TextRuntimeModule['createCodeMirrorRuntime']
  completionPlaceholder: Extension
}
const loadRenderer = (): Promise<TextRendererModule> =>
  Promise.all([
    loadRuntime(),
    import('../runtime/editor/completionPlaceholder').then(m => m.completionLoadingPlaceholder)
  ]).then(([runtime, completionPlaceholder]) => ({
    create: runtime.createCodeMirrorRuntime,
    completionPlaceholder
  }))
type TextAttachment = { binding: NativeTextPane; target: HTMLElement }

/** Solid owns EditorView and its lifetime; the session only supplies borrowed ports. */
export function NativeTextEditor(props: {
  services: NativePaneServices | undefined
  target: HTMLElement | undefined
  load?: () => Promise<TextRuntimeModule>
}) {
  const { value: services } = useEditorServices(() => props.services)
  // An injected runtime (tests) skips the real completion placeholder module.
  const load = (): Promise<TextRendererModule> => {
    const inject = props.load
    return inject
      ? inject().then(runtime => ({
          create: runtime.createCodeMirrorRuntime,
          completionPlaceholder: []
        }))
      : loadRenderer()
  }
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
        {slot => <TextRenderer attachment={slot} binding={pane} load={load} />}
      </Show>
    </>
  )
}

/** Module readiness, failure and retry are one native async computation. */
function TextRenderer(props: {
  attachment: TextAttachment
  binding: () => NativePane | null
  load: () => Promise<TextRendererModule>
}) {
  // A refreshed answer also recreates a view that failed during construction,
  // even when import() returns the same cached module.
  const renderer = createMemo(() => props.load())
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
              completionPlaceholder={ready.completionPlaceholder}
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
  create: TextRuntimeModule['createCodeMirrorRuntime']
  completionPlaceholder: Extension
}) {
  let current = untrack(() => props.attachment.binding)
  const options = () => current.options
  // Keep the combined array's identity while the pane's extensions keep theirs,
  // so settled edits do not reconfigure CodeMirror's extension compartment.
  let lastBaseExtensions: unknown
  let lastExtensions: Extension[] | undefined
  let runtime: CodeMirrorRuntime | undefined = untrack(() =>
    props.create({
      input: () => {
        const base = options().input()
        if (!lastExtensions || base.extensions !== lastBaseExtensions) {
          lastBaseExtensions = base.extensions
          lastExtensions = [...(base.extensions ?? []), props.completionPlaceholder]
        }
        return { ...base, extensions: lastExtensions }
      },
      document: () => options().document?.(),
      viewState: () => options().viewState?.(),
      texturePreview: texture => options().texturePreview?.(texture) ?? Promise.resolve(null),
      onModelValue: value => options().onModelValue?.(value),
      onCursor: cursor => options().onCursor?.(cursor),
      onDirty: dirty => options().onDirty?.(dirty)
    })
  )
  let release: (() => void) | undefined
  const dispose = () => {
    const retiring = runtime
    runtime = undefined
    // Persist through the original document ports before releasing its connection.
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
    untrack(() => runtime?.update())
  })
  onSettled(() => {
    try {
      untrack(() => {
        runtime!.mount(props.attachment.target)
        release = current.connect(runtime!)
      })
    } catch (cause) {
      dispose()
      throw cause
    }
  })
  return null
}
