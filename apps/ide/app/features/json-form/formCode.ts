import {
  matchingEmbeddedLanguage,
  type FormDocument,
  type FormSchema
} from '@salpland/editor-json-form'
import type { CodeField } from '@salpland/editor-json-form/view'
import type { CodeEditorHost, CodeEditorInput, EditorFeature } from '~/workbench/codeEditor/types'
import type { EditorLanguage } from '~/workbench/codeEditor/editorLanguage'
import { coloredCode } from '~/workbench/codeEditor/languages'

/** What a text is written in. An empty one is taken for what its setting is usually written in. */
export function codeLanguageOf(schema: FormSchema | null, text: string): EditorLanguage {
  const rules = schema?.embeddedLanguages ?? []
  const rule = matchingEmbeddedLanguage(rules, text) ?? (text.trim() ? undefined : rules[0])
  return rule?.language === 'molang' || rule?.language === 'mcfunction'
    ? rule.language
    : 'plaintext'
}

export const paintCode = (text: string, schema: FormSchema): Node =>
  coloredCode(text, codeLanguageOf(schema, text))

export interface CodeFieldOptions {
  readonly form: FormDocument
  readonly row: number
  readonly filePath: string
  readonly identity: string
  readonly options: Partial<CodeEditorInput>
  leave(isApplied: boolean, step?: 1 | -1): void
}

/** The text editor of the IDE within a row, with completions, problems and colors. */
export function openCodeField(parent: HTMLElement, input: CodeFieldOptions): CodeField {
  const { form, row, options, leave } = input
  let text = String(form.value(row) ?? '')
  let host: CodeEditorHost | undefined
  let isGone = false
  const pointer = form.tape.pointer(form.rows.entry[row]!)
  const identity = `${input.identity}:${pointer}`
  const suffix = encodeURIComponent(identity).replace(/%/g, '_')
  const language = codeLanguageOf(form.schemaOf(row), text)

  /** The keys of an input. Popups of the editor come first. */
  const keys: EditorFeature = ({ view }) => {
    const onKey = ({ key, shiftKey, altKey, metaKey, ctrlKey }: KeyboardEvent) => {
      if (altKey || metaKey || ctrlKey || (shiftKey && key !== 'Tab')) return false
      if (key !== 'Enter' && key !== 'Escape' && key !== 'Tab') return false
      // The editor is still busy with this key.
      queueMicrotask(() => {
        if (!isGone) leave(key !== 'Escape', key === 'Tab' ? (shiftKey ? -1 : 1) : undefined)
      })
      return true
    }
    view.keyHandlers.push(onKey)
    return () => view.keyHandlers.splice(view.keyHandlers.indexOf(onKey), 1)
  }
  const settings: CodeEditorInput = {
    ...options,
    modelValue: text,
    language,
    documentKey: identity,
    lspUri: options.lspUri ? `${options.lspUri}#salp-expression/${suffix}` : null,
    filePath: `${input.filePath}.${suffix}.${language}`,
    fontSize: 12,
    isField: true,
    features: [...(options.features ?? []), keys]
  }
  void import('~/workbench/codeEditor/codeEditor').then(({ createCodeEditor }) => {
    if (isGone) return
    host = createCodeEditor({ input: () => settings, onModelValue: next => (text = next) })
    host.mount(parent)
    const { editor } = host
    editor?.goTo(editor.model.text.length)
    host.handle.focusEditor()
  })
  parent.tabIndex = -1
  return {
    get text() {
      return text
    },
    focus: () => (host ? host.handle.focusEditor() : parent.focus({ preventScroll: true })),
    dispose() {
      isGone = true
      host?.dispose()
    }
  }
}
