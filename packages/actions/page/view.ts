export type Size = { width: number; height: number }

/** One side of a comparison in 3D. */
export interface View {
  /** Distance of the camera, so the larger model leads. */
  readonly reach: number
  resize(size: Size): void
  /** Look from where `other` looks. */
  follow(other: this): void
  /** Call `listener` whenever the camera moves, until the returned function is called. */
  onCamera(listener: () => void): () => void
  setDark(dark: boolean): void
  /** Look from the start again. */
  reset(): void
  dispose(): void
}

/** Turn all views together. Returns the one that leads and what undoes it. */
export function linkViews<V extends View>(views: readonly V[]) {
  const lead = views.reduce((far, view) => (view.reach > far.reach ? view : far))
  let following = false
  const follow = (leader: V) => {
    if (following) return
    following = true
    for (const view of views) if (view !== leader) view.follow(leader)
    following = false
  }
  follow(lead)
  const stops = views.map(view => view.onCamera(() => follow(view)))
  return { lead, unlink: () => stops.forEach(stop => stop()) }
}
