import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { IconButton, onViewHidden, Spinner, classes } from '@salplabs/ui'
import type {
  CodeEditorHost,
  CodeEditorInput,
  EditorFeature
} from '../../app/workbench/codeEditor/types'
import type { EditorLanguage } from '../../app/workbench/codeEditor/editorLanguage'
import { coloredCode } from '../../app/workbench/codeEditor/languages'
import { useObservedValue } from '../utils/useObservedValue'

type EmbeddedCodeFieldProps = {
  value: string
  label: string
  identity: string
  filePath?: string
  language: EditorLanguage
  readOnly?: boolean
  codeOptions?: () => Partial<CodeEditorInput>
  placeholder?: string
  onCommit(value: string): void
}

const PLACEHOLDERS: Partial<Record<EditorLanguage, string>> = {
  molang: 'query.is_baby',
  mcfunction: '/say …'
}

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
  let host: CodeEditorHost | undefined, preview: HTMLDivElement | undefined
  let generation = 0,
    disposed = false,
    editingIdentity: string | null = null
  // Returning focus to the preview after Enter or Escape must not reopen the editor.
  let restoringFocus = false

  /** Leave edit mode; applying writes one value to document history. */
  const finish = (apply: boolean, refocus = false) => {
    if (!untrack(editing)) return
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
  // Leaves the field like a press elsewhere, and what its editor still asks for goes with it.
  onViewHidden(() => finish(true))
  const start = (expand = false) => {
    if (props.readOnly) return
    if (expand) setExpanded(true)
    if (untrack(editing)) return host?.handle.focusEditor()
    editingIdentity = props.identity
    setDraft(props.value)
    setError(null)
    setEditing(true)
  }

  /** The keys of an input. Popups of the editor handle them first. */
  const inputKeys: EditorFeature = ({ view }) => {
    const onKey = ({ key, shiftKey, altKey }: KeyboardEvent) => {
      if ((key !== 'Enter' && key !== 'Escape') || shiftKey || altKey) return false
      finish(key === 'Enter', true)
      return true
    }
    view.keyHandlers.push(onKey)
    return () => view.keyHandlers.splice(view.keyHandlers.indexOf(onKey), 1)
  }
  const options = createMemo<CodeEditorInput>(() => {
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
      fontSize: 12,
      isField: true,
      features: [...(base?.features ?? []), inputKeys]
    }
  })
  const mountTarget = createMemo(() => (editing() ? target() : undefined))
  createEffect(mountTarget, element => {
    if (!element) return
    const id = ++generation
    setRuntimeReady(false)
    void import('../../app/workbench/codeEditor/codeEditor')
      .then(({ createCodeEditor }) => {
        if (disposed || id !== generation || !element.isConnected) return
        host = createCodeEditor({
          input: () => untrack(options),
          onModelValue: next => {
            if (!disposed && id === generation) setDraft(next)
          }
        })
        host.mount(element)
        setRuntimeReady(true)
        const { editor } = host
        editor?.goTo(editor.model.text.length)
      })
      .catch(cause => {
        if (!disposed && id === generation) setError(String(cause))
      })
    return () => {
      generation++
      host?.dispose()
      host = undefined
    }
  })
  createEffect(options, () => {
    host?.update()
  })
  onSettled(() => () => {
    disposed = true
    generation++
    host?.dispose()
  })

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
              {coloredCode(value(), props.language)}
            </Show>
          </div>
        }
      >
        <div class="relative pe-6" onPointerDown={event => event.stopPropagation()}>
          <div
            ref={setTarget}
            class={classes(
              'py-[3px] ps-2 [--salp-editor-background:transparent] [--salp-editor-line-height:1.5]',
              expanded() ? '[&>.salp-code]:min-h-28' : 'min-h-6'
            )}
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
