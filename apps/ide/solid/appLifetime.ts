export type ApplicationOwner = { dispose(): void }
export type PresentationMount<Owner> = (owner: Owner) => () => void

/** An entry refresh replaces presentation while retaining its canonical owner. */
export function createApplicationLifetime<Owner extends ApplicationOwner>(
  createOwner: () => Promise<Owner>
) {
  let owner: Owner | undefined
  let creating: Promise<Owner> | undefined
  let presentation: (() => void) | undefined
  let disposed = false
  let revision = 0
  const prepareOwner = () => {
    if (!creating) {
      const pending = Promise.resolve()
        .then(createOwner)
        .then(value => {
          if (disposed) value.dispose()
          else owner = value
          return value
        })
      creating = pending
      void pending.catch(() => {
        if (creating === pending) creating = undefined
      })
    }
    return creating
  }
  return {
    hasPresentation: () => !!presentation,
    async refresh(preparePresentation: () => Promise<PresentationMount<Owner>>) {
      if (disposed) return
      const request = ++revision
      try {
        const [current, mount] = await Promise.all([prepareOwner(), preparePresentation()])
        if (disposed || request !== revision) return
        presentation?.()
        presentation = undefined
        const cleanup = mount(current)
        if (disposed || request !== revision) cleanup()
        else presentation = cleanup
      } catch (error) {
        if (!disposed && request === revision) throw error
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      revision++
      presentation?.()
      presentation = undefined
      owner?.dispose()
      owner = undefined
    }
  }
}
