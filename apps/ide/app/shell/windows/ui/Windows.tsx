import { createMemo, lazy, Loading, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { AboutLauncher } from './AboutLauncher'
import type { WindowsModel } from '../contracts'
import { createSettings } from '~/settings/settings'
import { createSessionTours } from '../../tours/sessionTours'
import { vanillaPacks } from '~/vanillaPacks'

const SettingsWindow = lazy(() =>
  import('~/settings/ui/SettingsWindow').then(module => ({ default: module.SettingsWindow }))
)
const WorkflowWelcome = lazy(() =>
  import('~/settings/ui/WorkflowWelcome').then(module => ({ default: module.WorkflowWelcome }))
)
const CreationWindows = lazy(() =>
  import('~/workbench/creation/ui/CreationWindows').then(module => ({
    default: module.CreationWindows
  }))
)
const ExportWindow = lazy(() =>
  import('~/builds/ui/ExportWindow').then(module => ({ default: module.ExportWindow }))
)
const ExtensionPrompts = lazy(() =>
  import('~/extensions/ui/ExtensionPrompts').then(module => ({ default: module.ExtensionPrompts }))
)
const DeviceLinkWindow = lazy(() =>
  import('~/minecraft/ui/DeviceLinkWindow').then(module => ({ default: module.DeviceLinkWindow }))
)
const ConnectMinecraftWindow = lazy(() =>
  import('~/minecraft/ui/ConnectMinecraftWindow').then(module => ({
    default: module.ConnectMinecraftWindow
  }))
)
const BuildMethodWindow = lazy(() =>
  import('~/builds/ui/BuildMethodWindow').then(module => ({ default: module.BuildMethodWindow }))
)
const GuidedTours = lazy(() =>
  import('../../tours/ui/GuidedTours').then(module => ({ default: module.GuidedTours }))
)
const VanillaDownloadDialog = lazy(() =>
  import('~/vanillaPacks/ui/VanillaDownloadDialog').then(module => ({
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
export function Windows(props: { windows: WindowsModel }) {
  const session = () => props.windows.session
  const prompts = () => session().extensions.prompts
  const { settings, tours } = untrack(() => ({
    settings: createSettings(props.windows.session, props.windows.colorMode),
    tours: createSessionTours(props.windows)
  }))
  return (
    <>
      <AboutLauncher session={session()} />
      <Opened when={settings.open()}>
        <SettingsWindow settings={settings} />
      </Opened>
      <Opened when={settings.workflowPending() && !settings.open()}>
        <WorkflowWelcome settings={settings} />
      </Opened>
      <Opened when={Object.values(session().creation).some(dialog => dialog.isOpen())}>
        <CreationWindows creation={session().creation} />
      </Opened>
      <Opened when={tours.tour() !== null}>
        <GuidedTours tours={tours} />
      </Opened>
      <Opened when={session().exportDialog.open}>
        <ExportWindow dialog={session().exportDialog} />
      </Opened>
      <Opened when={!!prompts().notice() || !!prompts().question()}>
        <ExtensionPrompts prompts={prompts()} />
      </Opened>
      <Opened when={session().deviceLink.open()}>
        <DeviceLinkWindow link={session().deviceLink} />
      </Opened>
      <Opened when={session().buildMethod.choosing()}>
        <BuildMethodWindow session={session()} />
      </Opened>
      <Opened when={session().liveReload.open()}>
        <ConnectMinecraftWindow session={session()} />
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
