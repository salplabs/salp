import { createSignal, Show } from 'solid-js'
import { Button, Checkbox, ChoiceCards, Window } from '@salplabs/ui'
import { BUILD_METHODS, type BuildMethod } from '../useBuildMethod'
import { AboutMinecraftConnection } from '~/minecraft/ui/AboutMinecraftConnection'
import type { useBuildMethod } from '../useBuildMethod'
import type { useLiveReload } from '~/minecraft/useLiveReload'
import type { MinecraftSyncController } from '~/minecraft/useMinecraftSync'

type BuildMethodSession = {
  buildMethod: Pick<ReturnType<typeof useBuildMethod>, 'choosing' | 'choose' | 'cancel'>
  liveReload: Pick<ReturnType<typeof useLiveReload>, 'setup'>
  shell: { minecraftSync: Pick<MinecraftSyncController, 'games'> }
}

/** The first build asks where to test it; Settings and the Build menu change it later. */
export function BuildMethodWindow(props: { session: BuildMethodSession }) {
  /** Salp can make Minecraft's worlds connect to it; in place of another debugger only if asked. */
  const setup = () => props.session.liveReload.setup()
  const replaces = () => setup() === 'otherDebugger'
  const [method, setMethod] = createSignal<BuildMethod>('dev')
  const [chosen, setChosen] = createSignal<boolean | null>(null)
  const connect = () => chosen() ?? !replaces()
  const offered = () => method() === 'dev' && (setup() === 'needed' || replaces())
  return (
    <Window
      open={props.session.buildMethod.choosing()}
      title="Where do you test?"
      icon="hammer"
      description="You can change this later in Settings or the Build menu."
      onOpenChange={open => {
        if (!open) props.session.buildMethod.cancel()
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
              <AboutMinecraftConnection
                replaces={replaces()}
                games={props.session.shell.minecraftSync.games()}
              />
            }
          />
        </Show>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => props.session.buildMethod.cancel()}>
            Cancel
          </Button>
          <Button
            size="sm"
            tone="primary"
            icon="hammer"
            onClick={() => void props.session.buildMethod.choose(method(), offered() && connect())}
          >
            Build
          </Button>
        </div>
      </div>
    </Window>
  )
}
