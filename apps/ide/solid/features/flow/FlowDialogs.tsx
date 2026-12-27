import { Button, Dialog, Input } from '@salpland/ui'
import type { FlowSnapshot, FlowCommands } from './contracts'

export function FlowDialogs(props: { state: FlowSnapshot; commands: FlowCommands }) {
  let eventInput: HTMLInputElement | undefined
  let groupInput: HTMLInputElement | undefined
  return (
    <>
      <Dialog
        open={props.state.eventDialogOpen}
        onOpenChange={open => {
          if (!open) props.commands.call('closeEventDialog')
        }}
        title="Add event"
        description="Create a custom entity event that can be connected to response nodes."
        initialFocus={() => eventInput}
        footer={
          <>
            <Button variant="ghost" onClick={() => props.commands.call('closeEventDialog')}>
              Cancel
            </Button>
            <Button
              tone="primary"
              disabled={!props.state.eventNameDraft.trim()}
              onClick={() => props.commands.call('submitEventDialog')}
            >
              Add event
            </Button>
          </>
        }
      >
        <Input
          inputRef={element => {
            eventInput = element
          }}
          label="Event name"
          ariaLabel="Event name"
          placeholder="namespace:event_name"
          value={props.state.eventNameDraft}
          onValueChange={value => props.commands.set('eventNameDraft', value)}
          error={props.state.eventDialogError ?? undefined}
          inputProps={{
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                props.commands.call('submitEventDialog')
              }
            }
          }}
        />
      </Dialog>
      <Dialog
        open={!!props.state.groupDialog}
        onOpenChange={open => {
          if (!open) props.commands.call('closeGroupDialog')
        }}
        title={
          props.state.groupDialog?.mode === 'rename'
            ? 'Rename component group'
            : 'Add component group'
        }
        description="Give this component group a stable name."
        initialFocus={() => groupInput}
        footer={
          <>
            <Button variant="ghost" onClick={() => props.commands.call('closeGroupDialog')}>
              Cancel
            </Button>
            <Button
              tone="primary"
              disabled={!props.state.groupNameDraft.trim()}
              onClick={() => props.commands.call('submitGroupDialog')}
            >
              Save group
            </Button>
          </>
        }
      >
        <Input
          inputRef={element => {
            groupInput = element
          }}
          label="Group name"
          ariaLabel="Component group name"
          value={props.state.groupNameDraft}
          onValueChange={value => props.commands.set('groupNameDraft', value)}
          error={props.state.groupDialogError ?? undefined}
          inputProps={{
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                props.commands.call('submitGroupDialog')
              }
            }
          }}
        />
      </Dialog>
    </>
  )
}
