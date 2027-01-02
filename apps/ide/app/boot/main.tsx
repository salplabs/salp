// First, so a failing workbench module of a statically linked entry is shown.
import { entryStarted, showBootFailure } from './bootFailure'
import { createIconRegistry, type IconRegistry } from '@salplabs/ui'
import { installRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import { markPageUnloading } from '@salplabs/ide-runtime/lifecycle'
import iconCollections from 'virtual:salp-icons'
import { loadIcon } from 'virtual:salp-icon-loader'
import {
  STARTUP_MARKS,
  ensureStartupOrigin,
  getStartupScoreboard,
  markStartup
} from '~/shared/startupMarks'
import { createApplicationLifetime } from './appLifetime'
import { loadShell, loadWorkbench } from '#workbench-loader'
import { kind, startHost } from '#host/startup'
import type { WorkbenchHost, WorkbenchOutlets } from '~/shell/host'
import '~/assets/css/main.css'
import './app-shell.tokens.css'
import './shell.css'

installRuntimeKind(kind)
startHost()

type Owner = { host: WorkbenchHost; outlets: WorkbenchOutlets; dispose(): void }
type Entry = {
  icons: IconRegistry
  iconRegistrations: (() => void)[]
  lifetime: ReturnType<typeof createApplicationLifetime<Owner>>
  stopped: boolean
}
const root = document.getElementById('salp-root')!
entryStarted()
ensureStartupOrigin()
markStartup(STARTUP_MARKS.entryEvaluated)
;(
  window as Window & { __salpStartupScoreboard?: typeof getStartupScoreboard }
).__salpStartupScoreboard = getStartupScoreboard
function createEntry(): Entry {
  const icons = createIconRegistry([], { load: loadIcon })
  return {
    icons,
    iconRegistrations: [],
    stopped: false,
    lifetime: createApplicationLifetime<Owner>(async () => {
      const {
        editors,
        createWorkbenchHost,
        mountWorkbenchSession,
        createShellOutlets,
        createUiExtensions
      } = await loadWorkbench()
      markStartup(STARTUP_MARKS.contributionsInstalled)
      const outlets = createShellOutlets()
      return {
        outlets,
        ...createWorkbenchHost(createUiExtensions(icons), extensions =>
          mountWorkbenchSession(extensions, editors)
        )
      }
    })
  }
}
// Vite invalidates this entry for non-component dependencies too. Its data owns
// the session; the replaced entry only owns its current event handlers.
const entry: Entry = import.meta.hot?.data.workbench ?? createEntry()
const replaceIcons = (collections: typeof iconCollections) => {
  const previous = entry.iconRegistrations
  entry.iconRegistrations = collections.map(collection => entry.icons.register(collection))
  for (const remove of previous) remove()
}
replaceIcons(iconCollections)
if (import.meta.hot)
  import.meta.hot.accept('virtual:salp-icons', updated => {
    if (updated && !entry.stopped) replaceIcons(updated.default)
  })
void entry.lifetime
  .refresh(async () => {
    const { mountShell } = await loadShell()
    return owner => {
      root.replaceChildren()
      const mounted = mountShell(root, owner.host, entry.icons, owner.outlets)
      markStartup(STARTUP_MARKS.workbenchMounted)
      // No splash: the shell is visible as soon as it mounts and restores in place.
      markStartup(STARTUP_MARKS.shellVisible)
      return () => mounted.dispose()
    }
  })
  .catch(error => {
    console.error('Solid workbench failed to start', error)
    // An invalid development replacement must not erase a still-working session.
    if (entry.lifetime.hasPresentation()) return
    showBootFailure(error)
  })
const stop = () => {
  if (entry.stopped) return
  entry.stopped = true
  try {
    entry.lifetime.dispose()
  } finally {
    for (const remove of entry.iconRegistrations) remove()
    entry.iconRegistrations = []
  }
}
const onPageHide = (event: PageTransitionEvent) => {
  if (event.persisted) return
  markPageUnloading()
  stop()
}
window.addEventListener('pagehide', onPageHide)
if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(data => {
    window.removeEventListener('pagehide', onPageHide)
    data.workbench = entry
  })
}
