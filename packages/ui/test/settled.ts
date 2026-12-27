import { flush } from 'solid-js'

/** ui-sdk links parts, tab stops and modality a microtask after they mount or change. */
export async function settled() {
  flush()
  await Promise.resolve()
  flush()
}
