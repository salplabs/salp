import { ToastViewport } from '@salpland/ui'
import type { NotificationServices } from './contracts'

export function NativeNotifications(props: { model: NotificationServices }) {
  return (
    <ToastViewport
      items={props.model.state.items}
      onDismiss={id => props.model.commands.close(id)}
      onAction={(id, action) => props.model.commands.action(id, action)}
      onPause={(id, reason) => props.model.commands.pause(id, reason)}
      onResume={(id, reason) => props.model.commands.resume(id, reason)}
    />
  )
}
