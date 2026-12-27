import type { ExportAllocation } from '@salpland/protocol'
const KEY = 'salp.export-authority.v1'
const LIMIT = 1024 * 1024
type Result<T> = {
  value: T
  ledger?: string
  allocation?: ExportAllocation
  /** Every pack kept its manifest's version, so none was allocated. */
  released?: boolean
}
/** The origin owns one authority. Native authority state deliberately lives in
 * a different profile, so independent/offline builders cannot collide. */
export async function withBrowserExportLedger<T>(
  work: (state: string | undefined) => Promise<Result<T>>,
  environment: {
    storage: Pick<Storage, 'getItem' | 'setItem'>
    locks: Pick<LockManager, 'request'>
  } = { storage: globalThis.localStorage, locks: globalThis.navigator?.locks }
): Promise<{ value: T; allocation?: ExportAllocation }> {
  if (!environment.storage || !environment.locks?.request)
    throw new Error(
      'Update exports need durable browser storage and Web Locks. Use a supported browser or native export.'
    )
  return environment.locks.request(KEY, { mode: 'exclusive' }, async () => {
    const previous = environment.storage.getItem(KEY) ?? undefined
    if (previous && previous.length > LIMIT)
      throw new Error('Export authority exceeds 1 MiB; retain it for explicit recovery.')
    const result = await work(previous)
    if (result.released && !result.ledger) return { value: result.value }
    if (!result.ledger || result.ledger.length > LIMIT || (!result.allocation && !result.released))
      throw new Error(
        'The export host did not return complete allocation evidence. Update Salp and retry.'
      )
    // Allocation becomes consumed before any bytes escape to a download/share.
    // Quota/permission failures reject this export; an admitted version is never
    // decremented after cancellation or a failed device delivery.
    environment.storage.setItem(KEY, result.ledger)
    return { value: result.value, allocation: result.allocation }
  })
}
