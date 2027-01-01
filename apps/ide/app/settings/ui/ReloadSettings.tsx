import { Show } from 'solid-js'
import type { ReloadPolicy } from '@salplabs/protocol'
import { Button, Select, SettingRow } from '@salplabs/ui'
import { reloadPolicies, reloadPolicyLabel } from '../reloadPolicies'
import { RELOAD_SETTING } from '../settingsIndex'

/** What builds of the open project reload; says so when the server has its own choice. */
export function ReloadSettingRow(props: {
  policy: ReloadPolicy
  server?: ReloadPolicy
  error?: string | null
  highlighted?: boolean
  onChange(policy: ReloadPolicy): void
  openServer(): void
}) {
  return (
    <SettingRow
      data-setting={RELOAD_SETTING}
      label="Reload after builds"
      description={
        props.server
          ? `Applies to Minecraft on this computer. The Dedicated Server is set to ${reloadPolicyLabel(props.server)} instead.`
          : props.policy === 'ask'
            ? 'Applies to Minecraft on this computer. The Dedicated Server restarts without asking, unless you change that in its settings.'
            : 'Applies to Minecraft on this computer and the Dedicated Server. Saved for this project.'
      }
      error={props.error}
      highlighted={props.highlighted}
    >
      <div class="flex items-center gap-2">
        <Show when={props.server}>
          <Button size="sm" variant="ghost" onClick={() => props.openServer()}>
            Server settings
          </Button>
        </Show>
        <Select
          ariaLabel="Reload after builds"
          class="w-56"
          options={reloadPolicies.project}
          value={props.policy}
          onValueChange={value => value && props.onChange(value as ReloadPolicy)}
        />
      </div>
    </SettingRow>
  )
}
