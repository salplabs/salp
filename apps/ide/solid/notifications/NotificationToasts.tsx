import { ToastViewport } from '@salplabs/ui'
import type { Notifications } from '../runtime/notifications'

export function NotificationToasts(props: { notifications: Notifications }) {
  return (
    <ToastViewport
      items={props.notifications.items()}
      onDismiss={props.notifications.close}
      onAction={props.notifications.action}
      onPause={props.notifications.pause}
      onResume={props.notifications.resume}
    />
  )
}
