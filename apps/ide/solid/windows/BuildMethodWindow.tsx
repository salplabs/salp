import { createSignal, Show } from 'solid-js'
import { Button, Checkbox, ChoiceCards, Window } from '@salpland/ui'
import { BUILD_METHODS, type BuildMethod } from '~/composables/useBuildMethod'
import { AboutMinecraftConnection } from '../minecraft/AboutMinecraftConnection'
import type { DeviceModel } from './deviceContracts'
import { useWindowModel } from './useWindowModel'

/** The first build asks where to test it; Settings and the Build menu change it later. */
export function BuildMethodWindow(props: { model: DeviceModel }) {
  const state = useWindowModel(() => props.model)
  const commands = () => props.model.commands
  const [method, setMethod] = createSignal<BuildMethod>('dev')
  const [chosen, setChosen] = createSignal<boolean | null>(null)
  const connect = () => chosen() ?? !state().replacesDebugger
  const offered = () => method() === 'dev' && state().offersMinecraft
  return (
    <Window
      open={state().choosing}
      title="Where do you test?"
      icon="hammer"
      description="You can change this later in Settings or the Build menu."
      onOpenChange={open => {
        if (!open) commands().cancelChoice()
      }}
    >
      <div class="space-y-5">
        <ChoiceCards
          ariaLabel="Where to test builds"
          columns={3}
          value={method()}
          onValueChange={value => setMethod(value as BuildMethod)}
          options={BUILD_METHODS.map(option => ({
            value: option.value,
            label: option.label,
            description: option.description,
            icon: option.icon
          }))}
        />
        <Show when={offered()}>
          <Checkbox
            size="sm"
            checked={connect()}
            onCheckedChange={setChosen}
            label="Reload my world after each build"
            description={
              <AboutMinecraftConnection replaces={state().replacesDebugger} games={state().games} />
            }
          />
        </Show>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => commands().cancelChoice()}>
            Cancel
          </Button>
          <Button
            size="sm"
            tone="primary"
            icon="hammer"
            onClick={() => commands().chooseMethod(method(), offered() && connect())}
          >
            Build
          </Button>
        </div>
      </div>
    </Window>
  )
}
