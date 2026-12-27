let unloading = false

/** The webview is going away: native IPC issued now is cancelled and only logs errors. */
export function markPageUnloading(): void {
  unloading = true
}

export function isPageUnloading(): boolean {
  return unloading
}

/** Test-only reset; a real page never leaves the unloading state. */
export function resetPageUnloadingForTests(): void {
  unloading = false
}
