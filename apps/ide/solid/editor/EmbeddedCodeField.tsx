import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { IconButton, Spinner } from '@salpland/ui'
import { completionStatus } from '@codemirror/autocomplete'
import { Prec } from '@codemirror/state'
import { EditorView, keymap, ViewPlugin } from '@codemirror/view'
import type {
  CodeMirrorRuntime,
  CodeMirrorRuntimeInput
} from '../../app/workbench/codemirror/runtime/types'
import type { EditorLanguage } from '../../app/workbench/codemirror/editorLanguage'
import { editorSyntaxColor } from '../../app/workbench/codemirror/editorTheme'
import { useObservedValue } from '../utils/useObservedValue'
import { tokenizeCode } from './codePreview'

type EmbeddedCodeFieldProps = {
  value: string
  label: string
  identity: string
  filePath?: string
  language: EditorLanguage
  readOnly?: boolean
  codeOptions?: () => Partial<CodeMirrorRuntimeInput>
  placeholder?: string
  onCommit(value: string): void
}

const PLACEHOLDERS: Partial<Record<EditorLanguage, string>> = {
  molang: 'query.is_baby',
  mcfunction: '/say …'
}

/** Input-like chrome for an embedded editor: no gutters, compact lines, transparent surface. */
const inlineTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', fontSize: '12px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': { display: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono, ui-monospace, monospace)', lineHeight: '18px' },
  '.cm-content': { padding: '3px 0' },
  '.cm-line': { padding: '0 8px' },
  '.cm-activeLine': { backgroundColor: 'transparent' }
})

/**
 * An expression input that edits in place. A highlighted preview stays cheap
 * when idle; focus mounts the full editor with completions and diagnostics.
 * Enter or leaving the field applies the draft once, Escape restores it, and
 * Shift+Enter inserts a line break.
 */
export function EmbeddedCodeField(props: EmbeddedCodeFieldProps) {
  const [editing, setEditing] = createSignal(false, { ownedWrite: true })
  const [expanded, setExpanded] = createSignal(false, { ownedWrite: true })
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  const [target, setTarget] = createSignal<HTMLDivElement | undefined>(undefined, {
    ownedWrite: true
  })
  const [runtimeReady, setRuntimeReady] = createSignal(false, { ownedWrite: true })
  const [error, setError] = createSignal<string | null>(null, { ownedWrite: true })
  const value = () => props.value
  useObservedValue(value, next => {
    if (!untrack(editing)) setDraft(next)
  })
  let runtime: CodeMirrorRuntime | undefined,
    view: EditorView | undefined,
    preview: HTMLDivElement | undefined
  let generation = 0,
    disposed = false,
    editingIdentity: string | null = null
  // Returning focus to the preview after Enter or Escape must not reopen the editor.
  let restoringFocus = false

  /** Leave edit mode; applying writes one value to document history. */
  const finish = (apply: boolean, refocus = false) => {
    if (!untrack(editing)) return
    runtime?.handle.persistTransientState()
    const next = untrack(draft)
    const identity = editingIdentity
    editingIdentity = null
    setEditing(false)
    setExpanded(false)
    if (apply && !props.readOnly && identity === props.identity && next !== props.value)
      props.onCommit(next)
    else setDraft(props.value)
    if (refocus)
      queueMicrotask(() => {
        restoringFocus = true
        preview?.focus()
        restoringFocus = false
      })
  }
  useObservedValue(
    () => props.identity,
    identity => {
      if (editingIdentity !== null && editingIdentity !== identity) finish(false)
    }
  )
  const start = (expand = false) => {
    if (props.readOnly) return
    if (expand) setExpanded(true)
    if (untrack(editing)) return view?.focus()
    editingIdentity = props.identity
    setDraft(props.value)
    setError(null)
    setEditing(true)
  }

  const inline = [
    inlineTheme,
    ViewPlugin.define(editor => {
      view = editor
      return {
        destroy: () => {
          if (view === editor) view = undefined
        }
      }
    }),
    Prec.highest(
      keymap.of([
        {
          key: 'Enter',
          run: editor =>
            completionStatus(editor.state) === 'active' ? false : (finish(true, true), true)
        },
        { key: 'Mod-Enter', run: () => (finish(true, true), true) },
        {
          key: 'Escape',
          run: editor =>
            completionStatus(editor.state) === 'active' ? false : (finish(false, true), true)
        }
      ])
    )
  ]
  const options = createMemo<CodeMirrorRuntimeInput>(() => {
    const base = props.codeOptions?.()
    const suffix = encodeURIComponent(props.identity).replace(/%/g, '_')
    return {
      ...base,
      modelValue: draft(),
      language: props.language,
      readonly: props.readOnly,
      documentKey: props.identity,
      lspUri: base?.lspUri ? `${base.lspUri}#salp-expression/${suffix}` : null,
      filePath: `${props.filePath ?? ''}.${suffix}.${props.language}`,
      singleLine: false,
      boundToDocumentResource: false,
      extensions: [...(base?.extensions ?? []), ...inline]
    }
  })
  const drop = (input: CodeMirrorRuntimeInput) => {
    const workspace = input.lspClient?.workspace as { dropFile?(uri: string): void } | undefined
    if (input.lspUri) workspace?.dropFile?.(input.lspUri)
  }
  const mountTarget = createMemo(() => (editing() ? target() : undefined))
  createEffect(mountTarget, element => {
    if (!element) return
    const input = untrack(options)
    const id = ++generation
    setRuntimeReady(false)
    drop(input)
    void import('../../app/workbench/codemirror/runtime/codeMirrorRuntime')
      .then(({ createCodeMirrorRuntime }) => {
        if (disposed || id !== generation || !element.isConnected) return
        runtime = createCodeMirrorRuntime({
          input: () => untrack(options),
          onModelValue: next => {
            if (!disposed && id === generation) setDraft(next)
          }
        })
        runtime.mount(element)
        setRuntimeReady(true)
        view?.dispatch({ selection: { anchor: view.state.doc.length } })
        view?.focus()
      })
      .catch(cause => {
        if (!disposed && id === generation) setError(String(cause))
      })
    return () => {
      generation++
      runtime?.dispose()
      runtime = undefined
      drop(untrack(options))
    }
  })
  createEffect(options, () => {
    runtime?.update()
  })
  onSettled(() => () => {
    disposed = true
    generation++
    runtime?.dispose()
  })

  const tokens = createMemo(() => tokenizeCode(value(), props.language))
  return (
    <div
      class="salp-hover-scope relative min-w-0 rounded-md bg-[var(--salp-surface-muted)] ring-1 ring-[var(--salp-border)] transition-shadow duration-[var(--salp-motion-fast)] hover:ring-[var(--salp-border-accented)] focus-within:bg-[var(--salp-surface)] focus-within:ring-[var(--salp-input-focus-border)] data-[readonly]:opacity-70"
      data-readonly={props.readOnly ? '' : undefined}
      data-editing={editing() ? '' : undefined}
      onFocusOut={event => {
        // The preview loses focus because it is replaced by the editor, not because the user left.
        if (event.target === preview) return
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        finish(true)
      }}
    >
      <Show
        when={editing()}
        fallback={
          <div
            ref={preview}
            role="textbox"
            tabindex={props.readOnly ? -1 : 0}
            aria-readonly={props.readOnly ? 'true' : undefined}
            aria-label={props.label}
            class="min-h-6 cursor-text truncate py-[3px] ps-2 pe-7 font-mono text-xs leading-[18px] whitespace-pre text-[var(--salp-text-highlighted)] outline-none"
            onFocus={() => {
              if (!restoringFocus) start()
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === 'F2') {
                event.preventDefault()
                start()
              }
            }}
            onPointerDown={event => event.stopPropagation()}
          >
            <Show
              when={value()}
              fallback={
                <span class="text-[var(--salp-text-dimmed)]">
                  {props.placeholder ?? PLACEHOLDERS[props.language] ?? 'Edit expression…'}
                </span>
              }
            >
              <For each={tokens()}>
                {token => (
                  <span style={token.role ? { color: editorSyntaxColor(token.role) } : undefined}>
                    {token.text}
                  </span>
                )}
              </For>
            </Show>
          </div>
        }
      >
        <div class="relative pe-6" onPointerDown={event => event.stopPropagation()}>
          <div
            ref={setTarget}
            class={[
              '[&>.cm-editor]:max-h-60 [&_.cm-scroller]:overflow-auto',
              expanded() ? '[&>.cm-editor]:min-h-28' : '[&>.cm-editor]:min-h-6'
            ]}
            aria-label={props.label}
          />
          <Show when={!runtimeReady()}>
            <span class="absolute inset-y-0 end-7 flex items-center text-[var(--salp-text-muted)]">
              <Spinner size="xs" />
            </span>
          </Show>
        </div>
      </Show>
      <span class="salp-hover-actions absolute top-0.5 end-0.5">
        <Show when={!props.readOnly}>
          <IconButton
            size="xs"
            variant="ghost"
            icon={expanded() ? 'minimize-2' : 'maximize-2'}
            label={expanded() ? 'Shrink editor' : 'Expand editor'}
            class="size-5"
            onPointerDown={event => event.preventDefault()}
            onClick={() => (expanded() ? setExpanded(false) : start(true))}
          />
        </Show>
      </span>
      <Show when={error()}>
        <p role="alert" class="px-2 pb-1 text-2xs text-[var(--salp-danger)]">
          {error()}
        </p>
      </Show>
      <Show when={editing() && runtimeReady()}>
        <p class="sr-only">Press Enter to apply, Escape to cancel, Shift+Enter for a new line.</p>
      </Show>
    </div>
  )
}
