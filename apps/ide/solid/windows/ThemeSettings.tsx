import { createSignal, For, Show } from 'solid-js'
import {
  Alert,
  ChoiceCards,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow
} from '@salpland/ui'
import type { SettingsCommands, SettingsSnapshot } from './contracts'

const COLOR_MODES = [
  { value: 'system', label: 'System', description: 'Follow your device', icon: 'monitor' },
  { value: 'light', label: 'Light', description: 'Bright surfaces', icon: 'sun' },
  { value: 'dark', label: 'Dark', description: 'Easy on the eyes', icon: 'moon' }
]

export function ThemeSettings(props: {
  state: SettingsSnapshot
  commands: SettingsCommands
  highlighted?: string | null
  query?: string
}) {
  const [scope, setScope] = createSignal<'global' | 'workspace'>('global')
  const currentScope = () => (props.state.hasProject ? scope() : 'global')
  const selected = (mode: 'light' | 'dark') =>
    currentScope() === 'global' ? props.state.globalThemes[mode] : props.state.workspaceThemes[mode]
  const label = (key: string | null) =>
    key
      ? (props.state.themes.find(item => item.key === key)?.label ?? 'Unavailable theme')
      : 'Built-in Salp theme'
  return (
    <SettingGroup
      title="Theme"
      description={
        currentScope() === 'global'
          ? 'Used by default across every project on this device.'
          : 'Overrides the global choice for this project only.'
      }
      actions={
        <SegmentedControl
          label="Theme scope"
          value={currentScope()}
          onValueChange={setScope}
          options={[
            { value: 'global', label: 'Global', icon: 'globe' },
            {
              value: 'workspace',
              label: 'This project',
              icon: 'folder',
              disabled: !props.state.hasProject
            }
          ]}
        />
      }
    >
      <SettingRow
        data-setting="color-mode"
        label="Color mode"
        description="Light, dark, or follow the system."
        layout="stacked"
        query={props.query}
        highlighted={props.highlighted === 'color-mode'}
      >
        <ChoiceCards
          ariaLabel="Color mode"
          columns={3}
          value={props.state.colorMode}
          options={COLOR_MODES}
          onValueChange={value => props.commands.colorMode(value)}
          class="w-full"
        />
      </SettingRow>
      <For each={['light', 'dark'] as const}>
        {mode => {
          const name = `${mode === 'light' ? 'Light' : 'Dark'} theme`
          const effective = () =>
            selected(mode) ??
            (currentScope() === 'workspace' ? props.state.globalThemes[mode] : null)
          const unavailable = () =>
            !!effective() &&
            !props.state.themes.some(item => item.mode === mode && item.key === effective())
          return (
            <SettingRow
              data-setting={`${mode}-theme`}
              label={name}
              query={props.query}
              highlighted={props.highlighted === `${mode}-theme`}
              description={
                currentScope() === 'workspace' && !selected(mode)
                  ? `Inherits global · ${label(props.state.globalThemes[mode])}`
                  : `Used when the color mode is ${mode}.`
              }
              modified={!!selected(mode)}
              onReset={() => props.commands.theme(currentScope(), mode, null)}
            >
              <div class="flex w-full flex-col gap-2 sm:w-56">
                <Select
                  ariaLabel={name}
                  value={selected(mode)}
                  clearable
                  options={props.state.themes
                    .filter(item => item.mode === mode)
                    .map(item => ({
                      value: item.key,
                      label: item.label,
                      description: item.description
                    }))}
                  placeholder={
                    currentScope() === 'workspace' ? 'Inherit global theme' : 'Built-in Salp theme'
                  }
                  onValueChange={value => props.commands.theme(currentScope(), mode, value)}
                />
                <Show when={unavailable()}>
                  <Alert
                    tone="warning"
                    title="Theme unavailable or disabled"
                    description="Salp will use the global theme or built-in fallback."
                  />
                </Show>
              </div>
            </SettingRow>
          )
        }}
      </For>
    </SettingGroup>
  )
}
