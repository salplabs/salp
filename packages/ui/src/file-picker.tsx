import { Show } from 'solid-js'
import {
  FileInput,
  FileInputDropzone,
  FileInputTrigger,
  formatFileSize
} from '@ui-sdk/solid/file-input'
import { ButtonFrame, type ButtonProps } from './primitives'

/** The file sizes FilePicker reports, e.g. in its too-large message. */
export { formatFileSize }

export type FilePickerRejection = 'file-type' | 'file-too-large' | 'file-too-small' | (string & {})

export type FilePickerProps = Pick<
  ButtonProps,
  'variant' | 'tone' | 'size' | 'icon' | 'loading' | 'block' | 'class'
> & {
  /** The button text, such as `Install ZIP…`. */
  label: string
  /** MIME types, wildcards and extensions, e.g. `['.zip']` or `['image/png']`. */
  accept?: readonly string[]
  /** The largest accepted file, in bytes. */
  maxSize?: number
  disabled?: boolean
  /** Also take a file dropped on the button. */
  droppable?: boolean
  onFile(file: File): void
  /** Why the chosen file was refused, as a sentence to show beside the control. */
  onReject?(message: string, reasons: readonly FilePickerRejection[]): void
  'aria-label'?: string
}

/** A sentence for the first reason a file was refused. */
export function filePickerMessage(
  file: File,
  reasons: readonly FilePickerRejection[],
  options: { accept?: readonly string[]; maxSize?: number } = {}
): string {
  if (reasons.includes('file-type'))
    return `${file.name} has the wrong type${options.accept?.length ? ` (expected ${options.accept.join(' or ')})` : ''}.`
  if (reasons.includes('file-too-large'))
    return `${file.name} is larger than ${formatFileSize(options.maxSize ?? 0)}.`
  if (reasons.includes('file-too-small')) return `${file.name} is empty.`
  return `${file.name} cannot be used.`
}

/** One file from the system picker, or dropped on the button; it is handed over, never held. */
export function FilePicker(props: FilePickerProps) {
  const trigger = () => (
    <FileInputTrigger
      render={attributes => (
        <ButtonFrame
          {...(attributes as ButtonProps)}
          variant={props.variant}
          tone={props.tone}
          size={props.size}
          icon={props.icon ?? 'upload'}
          loading={props.loading}
          block={props.block}
          class={props.class}
          aria-label={props['aria-label']}
        >
          {props.label}
        </ButtonFrame>
      )}
    />
  )
  return (
    <FileInput
      value={[]}
      accept={props.accept as string[] | undefined}
      maxSize={props.maxSize}
      disabled={props.disabled || props.loading}
      onValueChange={(_value, details) => {
        details.cancel()
        const file = details.added[0]
        if (file) props.onFile(file)
      }}
      onReject={rejected => {
        const first = rejected[0]
        if (first)
          props.onReject?.(
            filePickerMessage(first.file, first.reasons, props),
            first.reasons as FilePickerRejection[]
          )
      }}
    >
      <Show when={props.droppable} fallback={trigger()}>
        <FileInputDropzone class="contents">{trigger()}</FileInputDropzone>
      </Show>
    </FileInput>
  )
}
