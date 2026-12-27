/**
 * The workbench modules the entry boots. Web and dev servers import them on
 * demand, so the entry evaluates (and a stale deploy can reload) before the
 * workbench graph arrives. The desktop build links them into its entry
 * instead via the `salp-desktop` package import condition.
 */
export async function loadWorkbench() {
  const [
    { createIdeComposition },
    { installIdeComposition },
    { createWorkbenchHost },
    { mountWorkbenchSession },
    { createShellOutlets },
    { createUiExtensions }
  ] = await Promise.all([
    import('../app/features/composeIdeContributions'),
    import('../app/workbench/editor/ideComposition'),
    import('./runtime/host'),
    import('./runtime/mount'),
    import('./shell/mountShell'),
    import('./extensions/createUiExtensions')
  ])
  return {
    createIdeComposition,
    installIdeComposition,
    createWorkbenchHost,
    mountWorkbenchSession,
    createShellOutlets,
    createUiExtensions
  }
}

/** Imported on every (re)mount, so a hot-replaced shell module takes effect. */
export async function loadShell() {
  const { mountSolidShell } = await import('./shell/mountShell')
  return { mountSolidShell }
}
