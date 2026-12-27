/**
 * Snapshot a structured editor value for stale-update guards.
 *
 * Editors pass this value through an event handler so a delayed input cannot
 * overwrite a row that has already been changed or removed.
 */
export function particleValueIdentity(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
