type ApplicationOwner = { dispose(): void }
type PresentationMount<Owner> = (owner: Owner) => () => void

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
  function unmount() {
    const remove = presentation
    presentation = undefined
    remove?.()
  }
  return {
    hasPresentation: () => !!presentation,
    async refresh(preparePresentation: () => Promise<PresentationMount<Owner>>) {
      if (disposed) return
      const request = ++revision
      try {
        const [current, mount] = await Promise.all([prepareOwner(), preparePresentation()])
        if (disposed || request !== revision) return
        unmount()
        if (disposed || request !== revision) return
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
      creating = undefined
      const current = owner
      owner = undefined
      try {
        unmount()
      } finally {
        current?.dispose()
      }
    }
  }
}
