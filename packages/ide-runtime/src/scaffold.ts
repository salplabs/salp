import type { ScaffoldOptions } from './contracts'
import type { ScaffoldRequest } from '@salpland/protocol'

/** Strip picker metadata and materialize unset preset values at the boundary. */
export function toScaffoldRequest(options: ScaffoldOptions): ScaffoldRequest {
  return {
    ...options,
    icon: options.icon?.base64,
    individualFiles: options.individualFiles.map(selection => ({
      ...selection,
      values: selection.values ?? {}
    }))
  }
}
