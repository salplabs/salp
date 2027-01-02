import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import {
  Button,
  ConfirmationDialog,
  Empty,
  Kbd,
  Select,
  SettingGroup,
  SettingRow,
  SettingsPageHeader,
  SidebarWindow
} from '@salplabs/ui'
import type { Settings } from '../settings'
import type { EditorDefaultRow, SettingsField, SettingsSection } from '../fields'
import { SettingFieldRow } from './SettingsFields'
import { ThemeSettings } from './ThemeSettings'
import { KeybindingSettings } from './KeybindingSettings'
import { ReloadSettingRow } from './ReloadSettings'
import { ServerSettings } from './ServerSettings'
import { ProfileSettings } from './ProfileSettings'
import { UpdateStatusRow, UpdateVersionRow } from './UpdateSettings'
import { ScriptTypesRow } from './ScriptTypesRow'
import { DownloadsLinkRow, StorageSettings, VanillaInstalledRow } from './VanillaSettings'
import { EditorDefaultSettingRow, WorkflowPicker } from './EditorDefaultSettings'
import {
  groupBySection,
  isModified,
  MODIFIED_FILTER,
  RELOAD_SETTING,
  type SettingsEntry
} from '../settingsIndex'

import { MODIFIED, useSettingsNavigation } from './useSettingsNavigation'

type ResetTicket = { id: string; title: string; description: string; ids: string[] }

export function SettingsWindow(props: { settings: Settings }) {
  const settings = () => props.settings
  const {
    selected,
    query,
    setQuery,
    keybindFilter,
    highlighted,
    keybinds,
    sectionOf,
    editorRow,
    searching,
    results,
    modified,
    isKeybindPage,
    elements,
    navigate,
    reveal,
    searchKeybinds,
    category,
    featureLabel,
    setContent,
    editorSettingId,
    modifiedEntries,
    openServer
  } = useSettingsNavigation(settings)
  const [resetTicket, setResetTicket] = createSignal<ResetTicket | null>(null)
  const changeEditorDefault = (category: string, editor: string) =>
    settings().setEditorDefault(category, editor)
  const change = (id: string, value: SettingsField['value'] | null) => settings().change(id, value)
  const reset = (id: string) => settings().reset(id)
  const confirmReset = (scope: string, fields: readonly SettingsField[]) =>
    setResetTicket({
      id: `reset-${scope}-${Date.now()}`,
      title:
        scope === MODIFIED
          ? 'Reset all settings?'
          : `Reset ${sectionOf(scope)?.label ?? 'section'} settings?`,
      description: `${fields.length} ${fields.length === 1 ? 'setting returns' : 'settings return'} to Salp's defaults. Themes, keybindings and server options stay as they are.`,
      ids: fields.map(field => field.id)
    })

  let manageWorldsAfterClose = false
  const manageWorlds = () => {
    manageWorldsAfterClose = true
    settings().close()
  }
  const afterClose = () => {
    if (!manageWorldsAfterClose) return
    manageWorldsAfterClose = false
    settings().server()?.manageWorlds()
  }

  const FieldRow = (row: { field: SettingsField; breadcrumb?: string }) => (
    <Show
      when={row.field.id === 'editorWorkflow'}
      fallback={
        <SettingFieldRow
          field={row.field}
          onChange={change}
          onReset={reset}
          query={query()}
          highlighted={highlighted() === row.field.id}
          breadcrumb={row.breadcrumb ? <span>{row.breadcrumb}</span> : undefined}
        />
      }
    >
      <SettingRow
        data-setting={row.field.id}
        label={row.field.label}
        description={row.field.description}
        layout="stacked"
        query={query()}
        highlighted={highlighted() === row.field.id}
        breadcrumb={row.breadcrumb ? <span>{row.breadcrumb}</span> : undefined}
        modified={isModified(row.field)}
        onReset={() => reset(row.field.id)}
      >
        <WorkflowPicker
          value={String(row.field.value)}
          onChange={value => change(row.field.id, value)}
        />
      </SettingRow>
    </Show>
  )
  /** Search and the Modified page share one grouped result list. */
  const EntryList = (listProps: { entries: readonly SettingsEntry[] }) => (
    <div class="space-y-6">
      <For each={groupBySection(listProps.entries)} keyed={group => group.section}>
        {group => {
          const section = () => sectionOf(group().section)
          const groupLabel = (entry: SettingsEntry) =>
            section()?.groups?.find(item => item.id === entry.group)?.label
          return (
            <SettingGroup
              title={section()?.label}
              icon={section()?.icon}
              actions={
                <Button
                  size="xs"
                  variant="ghost"
                  trailingIcon="arrow-right"
                  onClick={() => navigate(group().section)}
                >
                  Open page
                </Button>
              }
            >
              <For each={group().items} keyed={entry => entry.id}>
                {entry => (
                  <Show
                    when={entry().field}
                    fallback={
                      <Show
                        when={editorRow(entry().id)}
                        fallback={
                          <SettingRow
                            label={entry().label}
                            description={entry().description}
                            query={query()}
                            breadcrumb={
                              groupLabel(entry()) ? <span>{groupLabel(entry())}</span> : undefined
                            }
                          >
                            <Button
                              size="sm"
                              variant="outline"
                              trailingIcon="arrow-right"
                              aria-label={`Show ${entry().label}`}
                              onClick={() => reveal(entry())}
                            >
                              Show
                            </Button>
                          </SettingRow>
                        }
                      >
                        {row => (
                          <EditorDefaultSettingRow
                            row={row()}
                            onChange={changeEditorDefault}
                            query={query()}
                            breadcrumb="Default editor"
                          />
                        )}
                      </Show>
                    }
                  >
                    {field => <FieldRow field={field()} breadcrumb={groupLabel(entry())} />}
                  </Show>
                )}
              </For>
            </SettingGroup>
          )
        }}
      </For>
    </div>
  )

  const EditorRows = () => (
    <For each={settings().editorDefaults()}>
      {(row: EditorDefaultRow) => (
        <EditorDefaultSettingRow
          row={row}
          onChange={changeEditorDefault}
          highlighted={highlighted() === editorSettingId(row.id)}
        />
      )}
    </For>
  )
  const ProfileRows = () => (
    <>
      <SettingRow
        data-setting="project-build-profile"
        label="Project build profile"
        description="Used by builds of the open project. Edit profiles below; they are saved under salp.profiles in config.json."
        highlighted={highlighted() === 'project-build-profile'}
      >
        <Select
          ariaLabel="Project build profile"
          class="w-56"
          value={settings().buildProfile()}
          options={settings()
            .buildProfiles()
            .map(profile => ({
              value: profile.name,
              label: profile.name,
              description: profile.description
            }))}
          onValueChange={value => {
            if (value) settings().setBuildProfile(value)
          }}
        />
      </SettingRow>
      <Show when={settings().reloadPolicy()}>
        {policy => (
          <ReloadSettingRow
            policy={policy()}
            error={settings().reloadError()}
            server={settings().server()?.settings?.reloadOverride}
            highlighted={highlighted() === RELOAD_SETTING}
            onChange={value => settings().setReloadPolicy(value)}
            openServer={openServer}
          />
        )}
      </Show>
      <ProfileSettings
        profiles={settings().profiles()}
        current={settings().buildProfile()}
        downloads={settings().buildDownloads()}
        packs={settings().packs()}
        edits={settings().profileEdits}
        highlighted={highlighted()}
      />
    </>
  )
  const InstalledRow = () => (
    <VanillaInstalledRow vanilla={settings().vanilla} highlighted={highlighted()} />
  )
  const TypesRow = () => (
    <ScriptTypesRow types={settings().scriptTypes} highlighted={highlighted()} />
  )
  const StorageRow = () => (
    <DownloadsLinkRow
      id="vanilla-downloads"
      label="Storage"
      description="Manage installed vanilla packs and other downloads."
      open={() => navigate('storage')}
      highlighted={highlighted()}
    />
  )
  const StatusRow = () => (
    <Show when={settings().updater()}>
      {updater => (
        <UpdateStatusRow
          updater={updater()}
          channel={settings().updateChannel()}
          highlighted={highlighted()}
        />
      )}
    </Show>
  )
  const VersionRow = () => (
    <Show when={settings().updater()}>
      {updater => <UpdateVersionRow updater={updater()} highlighted={highlighted()} />}
    </Show>
  )
  const LayoutRow = () => (
    <SettingRow
      data-setting="clear-editor-layouts"
      label="Forget remembered layouts"
      description="Open editors keep their current layout. Changes you make afterward can be remembered again."
      highlighted={highlighted() === 'clear-editor-layouts'}
    >
      <Button
        variant="outline"
        size="sm"
        icon="trash-2"
        aria-label="Clear cached editor panel layouts"
        onClick={() => settings().clearEditorPanelCache()}
      >
        Clear cache
      </Button>
    </SettingRow>
  )

  function extraRows(section: string, group: string) {
    if (section === 'editors' && group === 'file-types' && settings().editorDefaults().length)
      return EditorRows
    if (section === 'build' && group === 'project' && settings().hasProject()) return ProfileRows
    if (section === 'vanilla' && group === 'source') return InstalledRow
    if (section === 'vanilla' && group === 'script-types') return TypesRow
    if (section === 'vanilla' && group === 'downloads') return StorageRow
    if (section === 'updates' && settings().updater()) {
      if (group === 'status') return StatusRow
      if (group === 'advanced') return VersionRow
    }
    if (section === 'files' && group === 'layout-memory') return LayoutRow
  }

  const SectionPage = (pageProps: { section: SettingsSection }) => {
    const fields = createMemo(() =>
      settings()
        .fields()
        .filter(field => field.section === pageProps.section.id)
    )
    const groups = createMemo(() => {
      const known = pageProps.section.groups ?? []
      const ungrouped = fields().filter(field => !known.some(group => group.id === field.group))
      return [
        ...known.map(group => ({
          ...group,
          extra: extraRows(pageProps.section.id, group.id),
          fields: fields().filter(field => field.group === group.id)
        })),
        ...(ungrouped.length
          ? [
              {
                id: 'other',
                label: 'Other',
                description: undefined,
                extra: undefined,
                fields: ungrouped
              }
            ]
          : [])
      ].filter(group => group.fields.length || group.extra)
    })
    const changed = createMemo(() => fields().filter(isModified))
    return (
      <div class="space-y-6">
        <Show when={pageProps.section.id === 'appearance'}>
          <ThemeSettings settings={settings()} highlighted={highlighted()} />
        </Show>
        <For each={groups()} keyed={group => group.id}>
          {group => (
            <SettingGroup
              title={group().label}
              description={group().description}
              data-setting={group().id === 'file-types' ? 'editor-defaults' : undefined}
            >
              <For each={group().fields} keyed={field => field.id}>
                {field => <FieldRow field={field()} />}
              </For>
              <Show when={group().extra} keyed>
                {Extra => <Extra />}
              </Show>
            </SettingGroup>
          )}
        </For>
        <Show when={pageProps.section.id === 'dedicated-server' && settings().server()}>
          {server => (
            <ServerSettings
              server={server()}
              pin={settings().serverPin()}
              projectReload={settings().reloadPolicy() ?? undefined}
              highlighted={highlighted()}
              onManageWorlds={manageWorlds}
            />
          )}
        </Show>
        <Show when={pageProps.section.id === 'dedicated-server'}>
          <SettingGroup title="Downloads" icon="download">
            <DownloadsLinkRow
              id="server-downloads"
              label="Storage"
              description="Manage downloaded server versions."
              open={() => navigate('storage')}
              highlighted={highlighted()}
            />
          </SettingGroup>
        </Show>
        <Show when={pageProps.section.id === 'storage'}>
          <StorageSettings vanilla={settings().vanilla} />
        </Show>
        <Show when={changed().length && !isKeybindPage()}>
          <div class="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              icon="rotate-ccw"
              onClick={() => confirmReset(pageProps.section.id, changed())}
            >
              Reset {pageProps.section.label} to defaults
            </Button>
          </div>
        </Show>
      </div>
    )
  }

  return (
    <SidebarWindow
      open={settings().open()}
      onOpenChange={open => {
        if (!open) settings().close()
      }}
      onAfterClose={afterClose}
      title="Settings"
      icon="settings"
      elements={elements()}
      value={searching() ? null : selected()}
      onValueChange={navigate}
      query={query()}
      onQueryChange={setQuery}
      searchPlaceholder="Search settings…"
      navigationWidth="min(16rem, 36vw)"
      height="min(80dvh, 48rem)"
      contentRef={setContent}
      navigationFooter={
        // Two aligned hint rows read cleaner than one sentence wrapping mid-phrase in the narrow rail.
        <dl class="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 px-1 text-2xs text-[var(--salp-text-muted)]">
          <dt class="flex gap-0.5">
            <Kbd size="xs" keys={['mod', 'F']} />
          </dt>
          <dd>Search settings</dd>
          <dt>
            <Button
              variant="link"
              size="2xs"
              class="font-mono"
              label={MODIFIED_FILTER}
              onClick={() => setQuery(MODIFIED_FILTER + ' ')}
            />
          </dt>
          <dd>Show changed settings</dd>
        </dl>
      }
    >
      <Switch>
        <Match when={searching()}>
          <SettingsPageHeader
            icon="search"
            eyebrow="Search"
            title={`${results().length} ${results().length === 1 ? 'result' : 'results'}`}
            description={`Settings matching “${query().trim()}”. Changes apply immediately.`}
            actions={
              <Button size="sm" variant="ghost" icon="keyboard" onClick={searchKeybinds}>
                Search keybindings
              </Button>
            }
          />
          <Show
            when={results().length}
            fallback={
              <Empty
                icon="search-x"
                title="No settings match"
                description="Try fewer words, or look for a shortcut instead."
                actions={
                  <Button size="sm" icon="keyboard" onClick={searchKeybinds}>
                    Search keybindings
                  </Button>
                }
              />
            }
          >
            <EntryList entries={results()} />
          </Show>
        </Match>
        <Match when={selected() === MODIFIED}>
          <SettingsPageHeader
            icon="circle-dot"
            title="Modified settings"
            description="Everything you changed from Salp's defaults on this device. Hover a row to reset it on its own."
            actions={
              <Show when={modified().length}>
                <Button
                  size="sm"
                  variant="outline"
                  tone="danger"
                  icon="rotate-ccw"
                  onClick={() => confirmReset(MODIFIED, modified())}
                >
                  Reset all
                </Button>
              </Show>
            }
          />
          <Show
            when={modified().length}
            fallback={
              <Empty
                icon="sparkles"
                title="Everything is at its default"
                description="Settings you change show up here, so you can review or undo them in one place."
              />
            }
          >
            <EntryList entries={modifiedEntries()} />
          </Show>
        </Match>
        <Match when={isKeybindPage()}>
          <SettingsPageHeader
            icon="keyboard"
            eyebrow={featureLabel() ? 'Feature keybindings' : 'Workbench'}
            title={featureLabel() ?? 'Keybindings'}
            description="Click a shortcut and press new keys. Enter saves, Escape cancels."
          />
          <KeybindingSettings page={selected()} keybinds={keybinds} filter={keybindFilter()} />
        </Match>
        <Match when={sectionOf(selected())}>
          {section => (
            <>
              <SettingsPageHeader
                icon={section().icon}
                eyebrow={category(section())}
                title={section().label}
                description={section().description}
              />
              <SectionPage section={section()} />
            </>
          )}
        </Match>
      </Switch>
      <ConfirmationDialog
        ticket={
          resetTicket()
            ? {
                id: resetTicket()!.id,
                title: resetTicket()!.title,
                description: resetTicket()!.description,
                confirmLabel: 'Reset',
                danger: true
              }
            : null
        }
        onResolve={(_, confirmed) => {
          const ticket = resetTicket()
          setResetTicket(null)
          if (confirmed) for (const id of ticket?.ids ?? []) reset(id)
        }}
      />
    </SidebarWindow>
  )
}
