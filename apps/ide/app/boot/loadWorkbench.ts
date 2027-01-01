/**
 * The workbench modules the entry boots. Web and dev servers import them on
 * demand, so the entry evaluates (and a stale deploy can reload) before the
 * workbench graph arrives. The desktop build links them into its entry
 * instead via the `salp-desktop` package import condition.
 */
export async function loadWorkbench() {
  const [
    { createWorkbenchHost },
    { mountWorkbenchSession },
    { createShellOutlets },
    { createUiExtensions }
  ] = await Promise.all([
    import('~/shell/host'),
    import('~/shell/mount'),
    import('~/shell/ui/mountShell'),
    import('~/extensions/createUiExtensions'),
    // Provides the editors before the session starts.
    import('~/features/editors')
  ])
  return {
    createWorkbenchHost,
    mountWorkbenchSession,
    createShellOutlets,
    createUiExtensions
  }
}

/** Imported on every (re)mount, so a hot-replaced shell module takes effect. */
export async function loadShell() {
  const { mountShell } = await import('~/shell/ui/mountShell')
  return { mountShell }
}
