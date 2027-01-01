import type { NotificationSink } from '../notifications/notifications'
import { describeError } from '~/files/reportSave'

/** Runs a command and tells the user if it fails. */
export async function reportFailure(
  toast: NotificationSink,
  title: string,
  run: () => unknown
): Promise<void> {
  try {
    await run()
  } catch (error) {
    toast.add({ title, description: describeError(error), color: 'error' })
  }
}
