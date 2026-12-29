import type { ToastApi, ToastId, ToastPauseReason, ToastView } from '@salpland/ui'
import type { LiveModel } from '../editor/nativePane'

type NotificationCommands = ToastApi & {
  close(id: ToastId): void
  action(id: ToastId, action: string): void
  pause(id: ToastId, reason: ToastPauseReason): void
  resume(id: ToastId, reason: ToastPauseReason): void
}
export type NotificationServices = LiveModel<{ readonly items: ToastView[] }, NotificationCommands>
