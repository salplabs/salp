import { ToastViewport } from '@salpland/ui'
import { useNativeFeatureModel } from '../editor/useNativeFeatureModel'
import type { NotificationServices } from './contracts'

export function NativeNotifications(props: { model: NotificationServices }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  return (
    <ToastViewport
      items={state().items}
      onDismiss={id => commands().close(id)}
      onAction={(id, action) => commands().action(id, action)}
      onPause={(id, reason) => commands().pause(id, reason)}
      onResume={(id, reason) => commands().resume(id, reason)}
    />
  )
}
