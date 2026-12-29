import { ToastViewport } from '@salpland/ui'
import type { Notifications } from '../runtime/notifications'

export function NativeNotifications(props: { notifications: Notifications }) {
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
