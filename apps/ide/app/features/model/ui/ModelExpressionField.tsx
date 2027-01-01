import { useContext } from 'solid-js'
import { EmbeddedCodeField } from '~/workbench/codeEditor/ui/EmbeddedCodeField'
import { ModelCodeContext } from './ModelCodeContext'
/** Molang fields borrow canonical LSP services while retaining an isolated editing session. */
export function ModelExpressionField(props: {
  label: string
  value: string
  identity?: string
  disabled?: boolean
  placeholder?: string
  /** The file whose scope completions read, such as the entity's; the open clip's by default. */
  filePath?: string
  onCommit(value: string): void
}) {
  const context = useContext(ModelCodeContext)
  return (
    <EmbeddedCodeField
      label={props.label}
      value={props.value}
      identity={props.identity ?? props.label}
      filePath={props.filePath ?? context.filePath()}
      language="molang"
      readOnly={props.disabled}
      codeOptions={context.options}
      placeholder={props.placeholder}
      onCommit={props.onCommit}
    />
  )
}
