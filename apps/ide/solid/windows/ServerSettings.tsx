import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js'
import type {
  MinecraftEdition,
  BdsDifficulty,
  BdsGameMode,
  BdsSettings,
  ReloadPolicy
} from '@salplabs/ide-runtime/protocol'
import {
  Button,
  NumberField,
  Select,
  SettingGroup,
  SettingRow,
  SidebarNotice,
  Switch
} from '@salplabs/ui'
import type { PanelHost } from '../../app/components/panel/panelHost'
import { SERVER_RELOAD_SETTING } from './settingsIndex'
import { followedPolicy, reloadPolicies, reloadPolicyLabel } from './reloadPolicies'

const LATEST = '__latest__'
const PROJECT = '__project__'
const editions = [
  { value: 'stable', label: 'Stable', description: 'The current Minecraft release' },
  {
    value: 'preview',
    label: 'Preview',
    description: 'Matches Minecraft Preview; worlds opened here may not load on Stable again'
  }
]
const gameModes = [
  { value: 'creative', label: 'Creative' },
  { value: 'survival', label: 'Survival' },
  { value: 'adventure', label: 'Adventure' }
]
const difficulties = [
  { value: 'peaceful', label: 'Peaceful' },
  { value: 'easy', label: 'Easy' },
  { value: 'normal', label: 'Normal' },
  { value: 'hard', label: 'Hard' }
]
/** Dedicated server options. Like the rest of Settings, changes save at once; a running server restarts to pick them up. */
export function ServerSettings(props: {
  server: Pick<
    PanelHost['server'],
    | 'status'
    | 'settings'
    | 'versions'
    | 'pending'
    | 'error'
    | 'updateSettings'
    | 'loadVersions'
    | 'openLocalNetworkSettings'
  >
  /** What the current build profile's `server` section sets instead. */
  pin?: { profile: string; edition?: MinecraftEdition; version?: string } | null
  onManageWorlds(): void
  /** What the server does too, unless it has its own choice. */
  projectReload?: ReloadPolicy
  highlighted?: string | null
  query?: string
}) {
  const [draft, setDraft] = createSignal<BdsSettings | null>(null)
  // Snapshots are rebuilt on every status poll; follow the saved values only
  // when they change, so a just-made selection is not replaced mid-save.
  const saved = createMemo(() =>
    props.server.settings ? JSON.stringify(props.server.settings) : ''
  )
  let pendingNumber: ReturnType<typeof setTimeout> | undefined
  let pendingFields: Partial<BdsSettings> = {}
  createEffect(saved, value => {
    if (!value) {
      clearTimeout(pendingNumber)
      pendingNumber = undefined
      pendingFields = {}
    }
    latest = value ? { ...(JSON.parse(value) as BdsSettings), ...pendingFields } : null
    setDraft(latest)
  })
  onCleanup(() => {
    if (pendingNumber) {
      clearTimeout(pendingNumber)
      save()
    }
  })
  const editionWithoutVersions = createMemo(() => {
    const edition = props.server.settings?.edition
    return edition === props.server.versions?.edition ? undefined : edition
  })
  createEffect(editionWithoutVersions, edition => {
    if (edition) untrack(() => props.server.loadVersions(edition))
  })
  // Signal writes publish on the next flush, so the latest values travel
  // explicitly instead of being read back from the draft signal.
  let latest: BdsSettings | null = null
  function save(next = latest) {
    pendingNumber = undefined
    pendingFields = {}
    if (next) props.server.updateSettings(next)
  }
  /** Choices save immediately; typed numbers save once typing pauses. */
  const update = (patch: Partial<BdsSettings>, options: { typing?: boolean } = {}) => {
    const base = latest ?? draft()
    if (!base) return
    const next = { ...base, ...patch }
    if (JSON.stringify(next) === JSON.stringify(base)) return
    latest = next
    setDraft(next)
    if (pendingNumber) clearTimeout(pendingNumber)
    if (options.typing) {
      Object.assign(pendingFields, patch)
      pendingNumber = setTimeout(() => save(), 800)
    } else save(next)
  }
  const running = () => props.server.status?.state === 'running'
  const versionOptions = createMemo(() => {
    const versions =
      props.server.versions?.edition === draft()?.edition ? props.server.versions : null
    const latest = versions?.latest
    const known = new Set([...(versions?.installed ?? []), ...(latest ? [latest] : [])])
    const pinned = draft()?.version
    if (pinned) known.add(pinned)
    return [
      {
        value: LATEST,
        label: latest ? `Latest (${latest})` : 'Latest',
        description: versions?.error
          ? 'The version list is unavailable; the newest download is used'
          : 'Updates when Mojang publishes a new server'
      },
      ...[...known]
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map(version => ({
          value: version,
          label: version,
          meta: versions?.installed.includes(version) ? 'Downloaded' : undefined
        }))
    ]
  })
  /** Search reveals rows by their entry id; see settingsIndex. */
  const row = (id: string) => ({
    'data-setting': id,
    query: props.query,
    highlighted: props.highlighted === id
  })
  const versionsLoading = () => props.server.versions?.edition !== draft()?.edition
  return (
    <Show
      when={draft()}
      fallback={<p class="text-xs text-[var(--salp-text-muted)]">Loading server options…</p>}
    >
      {settings => (
        <div class="space-y-6">
          <Show when={props.server.status?.localNetworkBlocked}>
            <SidebarNotice tone="warning">
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1">
                  macOS is blocking Salp from your local network, so devices cannot join.
                </span>
                <Button
                  size="sm"
                  icon="external-link"
                  onClick={() => props.server.openLocalNetworkSettings()}
                >
                  Open Settings
                </Button>
              </div>
            </SidebarNotice>
          </Show>
          <SettingGroup title="Server" icon="server">
            <Show when={props.pin}>
              {pin => (
                <SidebarNotice tone="neutral" icon="pin">
                  Profile <code class="font-mono">{pin().profile}</code>
                  {` pins this server to ${[pin().edition, pin().version].filter(Boolean).join(' ')}. It overrides the ${pin().version ? 'edition and version' : 'edition'} below when the server starts.`}
                </SidebarNotice>
              )}
            </Show>
            <SettingRow
              {...row('server-edition')}
              label="Edition"
              description="Join with the same edition of Minecraft."
            >
              <Select
                ariaLabel="Edition"
                class="w-full sm:w-56"
                options={editions}
                value={settings().edition}
                onValueChange={value => {
                  if (!value || value === settings().edition) return
                  update({ edition: value as MinecraftEdition, version: undefined })
                  props.server.loadVersions(value as MinecraftEdition)
                }}
              />
            </SettingRow>
            <SettingRow
              {...row('server-version')}
              label="Version"
              description="Pin a version to keep testing against it after Mojang publishes updates."
            >
              <Select
                ariaLabel="Version"
                class="w-full sm:w-56"
                options={versionOptions()}
                value={settings().version ?? LATEST}
                loading={versionsLoading()}
                onValueChange={value =>
                  update({ version: !value || value === LATEST ? undefined : value })
                }
              />
            </SettingRow>
            <SettingRow
              {...row('server-port')}
              label="Port"
              description="Devices join this port on your computer's address."
            >
              <NumberField
                ariaLabel="Port"
                class="w-28"
                min={1}
                max={65535}
                value={settings().port}
                onValueChange={value => value && update({ port: value }, { typing: true })}
              />
            </SettingRow>
          </SettingGroup>
          <SettingGroup title="Gameplay" icon="gamepad-2">
            <SettingRow {...row('server-game-mode')} label="Game mode">
              <Select
                ariaLabel="Game mode"
                class="w-full sm:w-44"
                options={gameModes}
                value={settings().gameMode}
                onValueChange={value => value && update({ gameMode: value as BdsGameMode })}
              />
            </SettingRow>
            <SettingRow {...row('server-difficulty')} label="Difficulty">
              <Select
                ariaLabel="Difficulty"
                class="w-full sm:w-44"
                options={difficulties}
                value={settings().difficulty}
                onValueChange={value => value && update({ difficulty: value as BdsDifficulty })}
              />
            </SettingRow>
            <SettingRow {...row('server-cheats')} label="Allow cheats">
              <Switch
                ariaLabel="Allow cheats"
                checked={settings().allowCheats}
                onCheckedChange={checked => update({ allowCheats: checked })}
              />
            </SettingRow>
            <SettingRow
              {...row('server-operator')}
              label="Make every player an operator"
              description="Joining players can run commands without extra setup."
            >
              <Switch
                ariaLabel="Make every player an operator"
                checked={settings().operatorByDefault}
                onCheckedChange={checked => update({ operatorByDefault: checked })}
              />
            </SettingRow>
            <SettingRow
              {...row('server-allow-list')}
              label="Only allow players on the allow list"
              description="Off for test servers. When on, add players with the allowlist add <name> console command."
            >
              <Switch
                ariaLabel="Only allow players on the allow list"
                checked={settings().allowList}
                onCheckedChange={checked => update({ allowList: checked })}
              />
            </SettingRow>
          </SettingGroup>
          <SettingGroup
            title="Development"
            icon="hammer"
            description={
              running()
                ? 'Changes save immediately; the running server restarts to pick them up.'
                : undefined
            }
          >
            <SettingRow
              {...row(SERVER_RELOAD_SETTING)}
              label="Reload after builds"
              description="Override the project’s setting for the server only, such as Off while friends play."
            >
              <Select
                ariaLabel="Reload after builds"
                class="w-full sm:w-56"
                options={[
                  {
                    value: PROJECT,
                    label: props.projectReload
                      ? `Same as project (${reloadPolicyLabel(followedPolicy(props.projectReload))})`
                      : 'Same as project',
                    description: 'Follows the Build settings, but never asks first'
                  },
                  ...reloadPolicies.server
                ]}
                value={settings().reloadOverride ?? PROJECT}
                onValueChange={value =>
                  value &&
                  update({
                    reloadOverride: value === PROJECT ? undefined : (value as ReloadPolicy)
                  })
                }
              />
            </SettingRow>
          </SettingGroup>
          <Show when={props.server.status?.runtime === 'virtual-machine'}>
            <SettingGroup title="Linux virtual machine" icon="cpu">
              <SettingRow
                {...row('server-vm')}
                label="Memory"
                description="Gibibytes reserved for the server VM."
              >
                <NumberField
                  ariaLabel="Memory (GiB)"
                  class="w-28"
                  min={2}
                  max={64}
                  value={settings().vmMemoryGib}
                  onValueChange={value => value && update({ vmMemoryGib: value }, { typing: true })}
                />
              </SettingRow>
              <SettingRow label="CPUs">
                <NumberField
                  ariaLabel="CPUs"
                  class="w-28"
                  min={1}
                  max={64}
                  value={settings().vmCpus}
                  onValueChange={value => value && update({ vmCpus: value }, { typing: true })}
                />
              </SettingRow>
            </SettingGroup>
          </Show>
          <SettingGroup title="Worlds" icon="globe-2">
            <SettingRow
              {...row('server-worlds')}
              label="Server worlds"
              description="Create, switch, push and delete server worlds in the World Explorer."
            >
              <Button size="sm" icon="globe-2" onClick={() => props.onManageWorlds()}>
                Manage Worlds
              </Button>
            </SettingRow>
          </SettingGroup>
          <Show when={props.server.status?.instancePath}>
            <p class="truncate px-1 font-mono text-2xs text-[var(--salp-text-dimmed)]">
              {props.server.status?.instancePath}
            </p>
          </Show>
        </div>
      )}
    </Show>
  )
}
