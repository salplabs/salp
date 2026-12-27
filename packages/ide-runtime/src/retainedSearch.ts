import { HostFailure } from './protocol'

/** Lazy session ownership, including disposal while open is still pending. */
export function retainSearchSession<Id>(open: () => Promise<Id>, close: (id: Id) => Promise<void>) {
  let opening: Promise<Id> | undefined
  let disposed = false
  let closing: Promise<void> | undefined
  const closed = () =>
    new HostFailure({ code: 'closed', message: 'Project search is closed', paths: [], causes: [] })
  return {
    async get(): Promise<Id> {
      if (disposed) throw closed()
      opening ??= open().catch(error => {
        opening = undefined
        throw error
      })
      const id = await opening
      if (disposed) throw closed()
      return id
    },
    dispose(): Promise<void> {
      disposed = true
      const pending = opening
      closing ??= pending
        ? pending.then(
            id => close(id),
            () => undefined
          )
        : Promise.resolve()
      return closing
    }
  }
}
