// First, so a failing workbench module of a statically linked entry is shown.
import { entryStarted, showBootFailure } from './bootFailure'
import { createIconRegistry, type IconRegistry } from '@salpland/ui'
import { shareFrames } from '@salpland/gpu'
import { installRuntimeKind } from '@salpland/ide-runtime/browser/hub'
import { markPageUnloading } from '@salpland/ide-runtime/lifecycle'
import iconCollections from 'virtual:salp-solid-icons'
import { loadIcon } from 'virtual:salp-solid-icon-loader'
import {
  STARTUP_MARKS,
  ensureStartupOrigin,
  getStartupScoreboard,
  markStartup
} from '../app/utils/startupMarks'
import { createApplicationLifetime } from './appLifetime'
import { loadShell, loadWorkbench } from '#workbench-loader'
import { kind, startHost } from '#host/startup'
import type { WorkbenchHostController, WorkbenchOutlets } from './runtime/host'
import '../app/assets/css/main.css'
import './app-shell.tokens.css'
import './shell.css'

if (new URLSearchParams(location.search).get('renderHost') !== 'isolated') shareFrames()
installRuntimeKind(kind)
startHost()

type Owner = { host: WorkbenchHostController; outlets: WorkbenchOutlets; dispose(): void }
type Entry = {
  icons: IconRegistry
  iconRegistrations: (() => void)[]
  lifetime: ReturnType<typeof createApplicationLifetime<Owner>>
  stopped: boolean
}
const root = document.getElementById('solid-root')!
entryStarted()
ensureStartupOrigin()
markStartup(STARTUP_MARKS.entryEvaluated)
;(
  window as Window & { __salpStartupScoreboard?: typeof getStartupScoreboard }
).__salpStartupScoreboard = getStartupScoreboard
function createEntry(): Entry {
  return {
    icons: createIconRegistry([], { load: loadIcon }),
    iconRegistrations: [],
    stopped: false,
    lifetime: createApplicationLifetime<Owner>(async () => {
      const {
        createIdeComposition,
        installIdeComposition,
        createWorkbenchHost,
        mountWorkbenchSession,
        createShellOutlets,
        createUiExtensions
      } = await loadWorkbench()
      const composition = installIdeComposition(createIdeComposition)
      markStartup(STARTUP_MARKS.contributionsInstalled)
      const host = createWorkbenchHost()
      let extensions: ReturnType<typeof createUiExtensions>
      try {
        extensions = createUiExtensions()
      } catch (cause) {
        composition.dispose()
        throw cause
      }
      host.configureUiExtensions?.(extensions)
      const outlets = createShellOutlets()
      let session: ReturnType<typeof mountWorkbenchSession>
      try {
        session = mountWorkbenchSession(host)
      } catch (cause) {
        extensions.dispose()
        composition.dispose()
        throw cause
      }
      return {
        host,
        outlets,
        dispose: () => {
          try {
            session.dispose()
          } finally {
            extensions.dispose()
            composition.dispose()
          }
        }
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
  import.meta.hot.accept('virtual:salp-solid-icons', updated => {
    if (updated && !entry.stopped) replaceIcons(updated.default)
  })
void entry.lifetime
  .refresh(async () => {
    const { mountSolidShell } = await loadShell()
    return owner => {
      root.replaceChildren()
      const mounted = mountSolidShell(root, owner.host, entry.icons, owner.outlets)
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
  entry.lifetime.dispose()
  for (const remove of entry.iconRegistrations) remove()
  entry.iconRegistrations = []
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
