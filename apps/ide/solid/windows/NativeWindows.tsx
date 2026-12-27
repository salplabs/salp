import { createMemo, lazy, Loading, Show } from 'solid-js'
import { AboutLauncher } from './AboutLauncher'
import { useWindowModel } from './useWindowModel'
import type { GuidedToursModel, NativeWindowServices, SettingsModel } from './contracts'
import type { CreationModel } from './creationContracts'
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

function useEverOpened(isOpen: () => boolean) {
  return createMemo<boolean>(prev => prev === true || isOpen())
}

function SettingsWindowsGate(props: { model: SettingsModel }) {
  const state = useWindowModel(() => props.model)
  const mountSettings = useEverOpened(() => state().open)
  const mountWelcome = useEverOpened(() => state().workflowPending === true && !state().open)
  return (
    <>
      <Show when={mountSettings()}>
        <Loading>
          <SettingsWindow model={props.model} />
        </Loading>
      </Show>
      <Show when={mountWelcome()}>
        <Loading>
          <WorkflowWelcome model={props.model} />
        </Loading>
      </Show>
    </>
  )
}

export function CreationWindowsGate(props: { model: CreationModel }) {
  const state = useWindowModel(() => props.model)
  const mountCreation = useEverOpened(() =>
    Object.values(state()).some(window => typeof window === 'object' && !!window?.open)
  )
  return (
    <Show when={mountCreation()}>
      <Loading>
        <CreationWindows model={props.model} />
      </Loading>
    </Show>
  )
}

function ExportWindowGate(props: { model: import('./exportContracts').ExportModel }) {
  const state = useWindowModel(() => props.model)
  const mounted = useEverOpened(() => state().open)
  return (
    <Show when={mounted()}>
      <Loading>
        <ExportWindow model={props.model} />
      </Loading>
    </Show>
  )
}

function DeviceLinkWindowGate(props: { model: import('./deviceContracts').DeviceModel }) {
  const state = useWindowModel(() => props.model)
  const mounted = useEverOpened(() => state().open)
  const chooser = useEverOpened(() => state().choosing)
  return (
    <>
      <Show when={mounted()}>
        <Loading>
          <DeviceLinkWindow model={props.model} />
        </Loading>
      </Show>
      <Show when={chooser()}>
        <Loading>
          <BuildMethodWindow model={props.model} />
        </Loading>
      </Show>
    </>
  )
}

function ConnectMinecraftWindowGate(props: { model: import('./deviceContracts').LiveReloadModel }) {
  const state = useWindowModel(() => props.model)
  const mounted = useEverOpened(() => state().open)
  return (
    <Show when={mounted()}>
      <Loading>
        <ConnectMinecraftWindow model={props.model} />
      </Loading>
    </Show>
  )
}

function GuidedToursGate(props: { model: GuidedToursModel }) {
  const state = useWindowModel(() => props.model)
  const mounted = useEverOpened(() => state().tour !== null)
  return (
    <Show when={mounted()}>
      <Loading>
        <GuidedTours model={props.model} />
      </Loading>
    </Show>
  )
}

/** Individual guards also admit an older retained session during development HMR. */
export function NativeWindows(props: { services: NativeWindowServices }) {
  return (
    <>
      <Show when={props.services.about}>{model => <AboutLauncher model={model()} />}</Show>
      <Show when={props.services.settings}>{model => <SettingsWindowsGate model={model()} />}</Show>
      <Show when={props.services.creation}>{model => <CreationWindowsGate model={model()} />}</Show>
      <Show when={props.services.tours}>{model => <GuidedToursGate model={model()} />}</Show>
      <Show when={props.services.exporting}>{model => <ExportWindowGate model={model()} />}</Show>
      <Show when={props.services.device}>{model => <DeviceLinkWindowGate model={model()} />}</Show>
      <Show when={props.services.liveReload}>
        {model => <ConnectMinecraftWindowGate model={model()} />}
      </Show>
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
