import { createMemo, lazy, Loading, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { AboutLauncher } from './AboutLauncher'
import type { Windows } from './contracts'
import { createSettings } from '../runtime/windows/settings'
import { createSessionTours } from '../runtime/windows/sessionTours'
import { vanillaPacks } from '~/shared/vanillaPacks'

const SettingsWindow = lazy(() =>
  import('./SettingsWindow').then(module => ({ default: module.SettingsWindow }))
)
const WorkflowWelcome = lazy(() =>
  import('./WorkflowWelcome').then(module => ({ default: module.WorkflowWelcome }))
)
const CreationWindows = lazy(() =>
  import('./CreationWindows').then(module => ({ default: module.CreationWindows }))
)
const ExportWindow = lazy(() =>
  import('./ExportWindow').then(module => ({ default: module.ExportWindow }))
)
const DeviceLinkWindow = lazy(() =>
  import('./DeviceLinkWindow').then(module => ({ default: module.DeviceLinkWindow }))
)
const ConnectMinecraftWindow = lazy(() =>
  import('./ConnectMinecraftWindow').then(module => ({ default: module.ConnectMinecraftWindow }))
)
const BuildMethodWindow = lazy(() =>
  import('./BuildMethodWindow').then(module => ({ default: module.BuildMethodWindow }))
)
const GuidedTours = lazy(() =>
  import('../onboarding/GuidedTours').then(module => ({ default: module.GuidedTours }))
)
const VanillaDownloadDialog = lazy(() =>
  import('../vanillaPacks/VanillaDownloadDialog').then(module => ({
    default: module.VanillaDownloadDialog
  }))
)

/** Loads and mounts a window when it opens for the first time. */
function Opened(props: { when: boolean; children: JSX.Element }) {
  const mounted = createMemo<boolean>(opened => opened === true || props.when)
  return (
    <Show when={mounted()}>
      <Loading>{props.children}</Loading>
    </Show>
  )
}

/** The windows of a session. They load after the first screen, and with them all that only they need. */
export function NativeWindows(props: { windows: Windows }) {
  const page = () => props.windows.page
  const { settings, tours } = untrack(() => ({
    settings: createSettings(props.windows.page, props.windows.colorMode),
    tours: createSessionTours(props.windows)
  }))
  return (
    <>
      <AboutLauncher page={page()} />
      <Opened when={settings.open()}>
        <SettingsWindow settings={settings} />
      </Opened>
      <Opened when={settings.workflowPending() && !settings.open()}>
        <WorkflowWelcome settings={settings} />
      </Opened>
      <Opened
        when={
          page().texture.open ||
          page().texture.setupOpen ||
          page().structure.open ||
          page().jigsaw.open ||
          page().world.open
        }
      >
        <CreationWindows page={page()} />
      </Opened>
      <Opened when={tours.tour() !== null}>
        <GuidedTours tours={tours} />
      </Opened>
      <Opened when={page().exportDialog.open}>
        <ExportWindow dialog={page().exportDialog} />
      </Opened>
      <Opened when={page().deviceLink.open()}>
        <DeviceLinkWindow link={page().deviceLink} />
      </Opened>
      <Opened when={page().buildMethod.choosing()}>
        <BuildMethodWindow page={page()} />
      </Opened>
      <Opened when={page().liveReload.open()}>
        <ConnectMinecraftWindow page={page()} />
      </Opened>
      <Show when={vanillaPacks.dialog()}>
        {request => (
          <Loading>
            <VanillaDownloadDialog request={request()} />
          </Loading>
        )}
      </Show>
    </>
  )
}
