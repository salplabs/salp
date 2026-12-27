import { render } from '@solidjs/web'
import { IconProvider, type IconRegistry } from '@salpland/ui'
import type { WorkbenchHost, WorkbenchOutlets } from '../runtime/host'
import { SolidShell } from './ShellLayout'
import { shellStyles as s } from './shell.styles'

/** Outlet identity belongs to the session, including across presentation refreshes. */
export function createShellOutlets(): WorkbenchOutlets {
  const makeOutlet = (name: string) => {
    const outlet = document.createElement('div')
    const layout =
      name === 'sidebar' || name === 'sidebar-right'
        ? s.sidebarOutlet
        : name === 'output-actions'
          ? s.actionsOutlet
          : name === 'notices'
            ? s.noticesOutlet
            : ''
    outlet.className = `${s.outlet} salp-shell-${name}-outlet ${layout}`
    outlet.dataset.salpIsland = name
    return outlet
  }
  return {
    library: makeOutlet('library'),
    sidebar: makeOutlet('sidebar'),
    sidebarRight: makeOutlet('sidebar-right'),
    editor: makeOutlet('editor'),
    output: makeOutlet('output'),
    outputActions: makeOutlet('output-actions'),
    notices: makeOutlet('notices')
  }
}

/** Stable targets keep canonical native editors and their unsaved state connected. */
export function mountSolidShell(
  element: HTMLElement,
  host: WorkbenchHost,
  icons?: IconRegistry,
  outlets = createShellOutlets()
): { outlets: WorkbenchOutlets; dispose(): void } {
  const dispose = render(
    () =>
      icons ? (
        <IconProvider registry={icons}>
          <SolidShell host={host} outlets={outlets} />
        </IconProvider>
      ) : (
        <SolidShell host={host} outlets={outlets} />
      ),
    element
  )
  let disposed = false
  return {
    outlets,
    dispose() {
      if (disposed) return
      disposed = true
      dispose()
    }
  }
}
