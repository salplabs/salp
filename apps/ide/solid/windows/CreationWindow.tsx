import type { JSX } from '@solidjs/web'
import { Window, type WindowProps } from '@salplabs/ui'
import type { CreationDialog } from '~/runtime/creationDialog'
import { CreationActions } from './CreationActions'

/** The window of a dialog that creates files. `children` are the fields of its form. */
export function CreationWindow(
  props: Pick<WindowProps, 'title' | 'icon' | 'description' | 'initialFocus'> & {
    dialog: CreationDialog<object>
    /** The validation error of the form. */
    error: string | null
    /** Whether input is still missing. This disables the button without showing an error. */
    incomplete?: boolean
    create(): void
    children: JSX.Element
  }
) {
  const blocked = () => !!props.error || !!props.incomplete
  const submit = () => {
    if (props.dialog.isOpen() && !props.dialog.busy() && !blocked()) props.create()
  }
  return (
    <Window
      title={props.title}
      icon={props.icon}
      description={props.description}
      open={props.dialog.isOpen()}
      busy={props.dialog.busy()}
      onPrimary={submit}
      primaryDisabled={blocked()}
      initialFocus={props.initialFocus}
      onOpenChange={open => {
        if (!open) props.dialog.close()
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        {props.children}
        <CreationActions
          busy={props.dialog.busy()}
          error={props.dialog.error() || props.error}
          disabled={blocked()}
          onCancel={() => props.dialog.close()}
        />
      </form>
    </Window>
  )
}
