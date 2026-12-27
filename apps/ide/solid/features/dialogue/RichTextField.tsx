import type { RowChange } from '../../../app/features/dialogue/runtime/dialogueRows'
import { Badge, Button, Input, Textarea, ToolbarButton } from '@salpland/ui'
import { Show } from 'solid-js'
import { isDialogueRawText, type DialogueText } from '../../../app/features/dialogue/model'
import { RawTextBuilder } from './RawTextBuilder'
import { DialogueFormatCodes } from './DialogueFormatCodes'

export function RichTextField(props: {
  label: string
  value?: DialogueText
  multiline?: boolean
  readOnly?: boolean
  placeholder?: string
  langKeys: string[]
  onChange(value: DialogueText, change?: RowChange): void
  onRich(): void
  onPlain(): void
}) {
  let input: HTMLInputElement | HTMLTextAreaElement | undefined
  const insert = (code: string) => {
    const value = typeof props.value === 'string' ? props.value : '',
      from = input?.selectionStart ?? value.length,
      to = input?.selectionEnd ?? from
    props.onChange(`${value.slice(0, from)}${code}${value.slice(to)}`)
    queueMicrotask(() => {
      input?.focus()
      input?.setSelectionRange(from + code.length, from + code.length)
    })
  }
  const rich = () => isDialogueRawText(props.value)
  return (
    <div class="space-y-1">
      <div class="flex min-h-6 items-center gap-1">
        <span class="min-w-0 flex-1 truncate text-2xs font-medium text-[var(--salp-text-muted)]">
          {props.label}
        </span>
        <Show
          when={rich()}
          fallback={
            <>
              <DialogueFormatCodes disabled={props.readOnly} onInsert={insert} />
              <ToolbarButton
                label={`Use rich text for ${props.label.toLowerCase()}`}
                tooltip="Rich text: translations, selectors and scores"
                icon="braces"
                size="xs"
                disabled={props.readOnly}
                onClick={props.onRich}
              />
            </>
          }
        >
          <Badge size="xs" variant="soft" tone="primary" label="Rich text" />
          <Button
            label="Use plain text"
            size="xs"
            variant="ghost"
            disabled={props.readOnly}
            onClick={props.onPlain}
          />
        </Show>
      </div>
      <Show
        when={rich()}
        fallback={
          <Show
            when={props.multiline}
            fallback={
              <Input
                ariaLabel={props.label}
                value={typeof props.value === 'string' ? props.value : ''}
                placeholder={props.placeholder}
                readOnly={props.readOnly}
                size="sm"
                onValueChange={props.onChange}
                inputRef={element => {
                  input = element
                }}
              />
            }
          >
            <Textarea
              ariaLabel={props.label}
              value={typeof props.value === 'string' ? props.value : ''}
              placeholder={props.placeholder}
              readOnly={props.readOnly}
              size="sm"
              autoResize
              maxRows={10}
              onValueChange={props.onChange}
              inputRef={element => {
                input = element
              }}
              rows={3}
            />
          </Show>
        }
      >
        <RawTextBuilder
          value={isDialogueRawText(props.value) ? props.value : { rawtext: [] }}
          langKeys={props.langKeys}
          readOnly={props.readOnly}
          onChange={props.onChange}
        />
      </Show>
    </div>
  )
}
