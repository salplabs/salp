import type { ProjectPermissionState } from './contracts'

/** Map browser PermissionState (or empty) onto catalog permission badges. */
export function permissionFromState(state: PermissionState | string): ProjectPermissionState {
  if (state === 'granted' || state === 'denied' || state === 'prompt') {
    return state
  }
  return 'unknown'
}
