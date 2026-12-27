import { For, Show } from 'solid-js'
import { Badge, Icon, Select, ValueGroup, ValueRow } from '@salpland/ui'
import type { FeatureInspection, FeatureSettingValue } from '~/shared/featurePlanning'
import type { FeatureStudio } from './createFeatureStudio'
import {
  addableSettings,
  settingGroups,
  type SettingRow as SettingRowModel,
  type SettingScopeRow
} from './featureDraft'
import { SettingControl } from './SettingControl'

const shown = (value: FeatureSettingValue | null) =>
  value === null ? 'none' : typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value)

/** The base's values by section, each one control with per-scope overrides, and values to add. */
export function ValuesSection(props: { studio: FeatureStudio; inspection: FeatureInspection }) {
  const studio = props.studio
  const groups = () => settingGroups(props.inspection.settings, studio.draft() ?? { settings: {} })
  const addable = () =>
    addableSettings(props.inspection.settings, studio.draft() ?? { settings: {} })
  const changed = () =>
    groups().reduce((count, group) => count + group.rows.filter(row => row.changed).length, 0)
  return (
    <Show when={groups().length || addable().length}>
      <section aria-labelledby="feature-values" class="flex flex-col gap-3">
        <div class="flex flex-wrap items-end gap-x-3 gap-y-1">
          <div class="min-w-0 flex-1">
            <h2 id="feature-values" class="text-sm font-medium text-[var(--salp-text-highlighted)]">
              Values
            </h2>
            <p class="text-xs text-[var(--salp-text-muted)]">
              One value applies everywhere the original sets it; open a value to set it per
              component group or permutation.
            </p>
          </div>
          <Show when={changed()}>
            <Badge size="sm" tone="primary" variant="soft">
              {`${changed()} changed`}
            </Badge>
          </Show>
        </div>
        <For each={groups()} keyed={group => group.group}>
          {group => (
            <ValueGroup title={group().group}>
              <For each={group().rows} keyed={row => row.setting.key}>
                {row => <SettingRow studio={studio} row={row()} />}
              </For>
            </ValueGroup>
          )}
        </For>
        <Show when={addable().length}>
          <AddValue studio={studio} inspection={props.inspection} />
        </Show>
      </section>
    </Show>
  )
}

function SettingRow(props: { studio: FeatureStudio; row: SettingRowModel }) {
  const studio = props.studio
  const definition = () => props.row.setting.definition
  const many = () => props.row.scopes.length > 1
  const overrides = () => props.row.scopes.filter(scope => scope.overridden).length
  return (
    <ValueRow
      label={definition().label}
      description={
        props.row.added
          ? 'Added to the copy'
          : props.row.varies
            ? 'Differs between scopes'
            : definition().description
      }
      changed={props.row.changed}
      changedLabel={props.row.added ? 'added' : `changed from ${shown(props.row.original)}`}
      control={
        <SettingControl
          definition={definition()}
          label={many() ? `${definition().label} everywhere` : definition().label}
          value={props.row.value}
          error={studio.issues().get(`setting:${props.row.setting.key}`)}
          disabled={studio.busy()}
          resources={studio.commands().resources}
          onChange={value => studio.act.setEverywhere(props.row.setting, value)}
        />
      }
      error={studio.issues().get(`setting:${props.row.setting.key}`)}
      onReset={() => studio.act.resetSetting(props.row.setting)}
      resetIcon={props.row.added ? 'x' : undefined}
      resetLabel={
        props.row.added
          ? `Remove ${definition().label}`
          : `Reset ${definition().label} to ${shown(props.row.original)}`
      }
      resetTooltip={props.row.added ? 'Remove' : 'Reset'}
      disabled={studio.busy()}
      overridesLabel={
        overrides()
          ? `Per scope · ${overrides()} of ${props.row.scopes.length} set on their own`
          : `Per scope · ${props.row.scopes.length} scopes`
      }
      overrides={
        many() ? (
          <For each={props.row.scopes} keyed={scope => scope.key}>
            {scope => <ScopeRow studio={studio} row={props.row} scope={scope()} />}
          </For>
        ) : undefined
      }
    />
  )
}

function ScopeRow(props: { studio: FeatureStudio; row: SettingRowModel; scope: SettingScopeRow }) {
  const studio = props.studio
  const definition = () => props.row.setting.definition
  const error = () => studio.issues().get(`setting:${props.scope.key}`)
  return (
    <ValueRow
      density="nested"
      label={props.scope.label}
      description={props.scope.overridden ? 'Its own value' : undefined}
      changed={props.scope.overridden}
      changedLabel="set on its own"
      control={
        <SettingControl
          definition={definition()}
          label={`${definition().label} in ${props.scope.label}`}
          value={props.scope.value}
          error={error()}
          disabled={studio.busy()}
          resources={studio.commands().resources}
          onChange={value => studio.act.setScope(props.row.setting, props.scope.key, value)}
        />
      }
      error={error()}
      onReset={() => studio.act.resetScope(props.scope.key)}
      resetLabel={`Use the everywhere value in ${props.scope.label}`}
      disabled={studio.busy()}
    />
  )
}

/** Settings the original lacks, added to the copy with a starting value. */
function AddValue(props: { studio: FeatureStudio; inspection: FeatureInspection }) {
  const studio = props.studio
  const options = () =>
    addableSettings(props.inspection.settings, studio.draft() ?? { settings: {} }).map(setting => ({
      value: setting.key,
      label: setting.definition.label,
      meta: setting.definition.group
    }))
  return (
    <Select
      class="w-full @lg/main:w-72"
      size="sm"
      ariaLabel="Add a value the original does not set"
      placeholder="Add value…"
      leading={<Icon name="plus" size={14} />}
      options={options()}
      value={null}
      disabled={studio.busy()}
      onValueChange={key => {
        const setting = props.inspection.settings.find(entry => entry.key === key)
        if (setting) studio.act.addSetting(setting)
      }}
    />
  )
}
