import { createMemo, createSignal, Show } from 'solid-js'
import { Select } from '@salpland/ui'
import {
  embeddedModeOptions,
  matchingEmbeddedLanguage,
  type FormEmbeddedMode,
  type FormRow
} from '@salpland/editor-json-form'
import type { EditorLanguage } from '../../../app/workbench/codeEditor/editorLanguage'
import { EmbeddedCodeField } from '../../editor/EmbeddedCodeField'
import { useFormContext } from './FormContext'

export function FormCode(props: {
  row: FormRow
  readOnly: boolean
  onCommit(value: string): void
}) {
  const ctx = useFormContext()
  const [mode, setMode] = createSignal<FormEmbeddedMode>('auto')
  const value = () => (typeof props.row.value === 'string' ? props.row.value : '')
  const matched = () => matchingEmbeddedLanguage(props.row.schema.embeddedLanguages, value())
  const language = createMemo<EditorLanguage>(() =>
    mode() === 'auto'
      ? matched()?.language === 'molang' || matched()?.language === 'mcfunction'
        ? (matched()!.language as EditorLanguage)
        : 'plaintext'
      : (mode() as EditorLanguage)
  )
  const rule = () =>
    mode() === 'auto'
      ? matched()
      : props.row.schema.embeddedLanguages.find(rule => rule.language === mode())
  const slashHint = () =>
    language() !== 'mcfunction' || !value().trim() || !rule()
      ? ''
      : rule()!.leading_slash === 'required' && !value().trimStart().startsWith('/')
        ? 'Commands must start with /.'
        : rule()!.leading_slash === 'forbidden' && value().trimStart().startsWith('/')
          ? 'Commands must not start with /.'
          : ''
  return (
    <div class="space-y-1">
      <div class="flex min-w-0 gap-1">
        <div class="min-w-0 flex-1">
          <EmbeddedCodeField
            value={value()}
            label={props.row.label}
            identity={`json-form:${ctx.props.documentKey ?? ''}:${props.row.pointer}:${language()}`}
            filePath={ctx.props.filePath}
            language={language()}
            readOnly={props.readOnly}
            codeOptions={() => ctx.props.codeOptions?.(props.row.pointer, language()) ?? {}}
            onCommit={props.onCommit}
          />
        </div>
        <Show when={props.row.schema.embeddedLanguages.length > 1}>
          <Select
            size="xs"
            ariaLabel="Embedded language"
            value={mode()}
            options={embeddedModeOptions(props.row.schema.embeddedLanguages)}
            onValueChange={value => setMode(value as FormEmbeddedMode)}
          />
        </Show>
      </div>
      <Show when={slashHint()}>
        <p role="status" class="text-3xs text-[var(--salp-danger)]">
          {slashHint()}
        </p>
      </Show>
    </div>
  )
}
