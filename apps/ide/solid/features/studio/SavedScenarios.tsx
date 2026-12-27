import { Button, Input, Select, ToolbarButton } from '@salpland/ui'
import { createEffect, createSignal, Show, untrack } from 'solid-js'
import {
  parseScenarioFile,
  renameScenario,
  withoutScenario,
  withScenario,
  type SavedScenario,
  type ScenarioFile
} from '../../../app/shared/scenario/scenario'

/** Pick, save, rename and delete the project's scenarios for one entity or effect. */
export function SavedScenarios(props: {
  /** Identifier the scenarios belong to. */
  owner: string
  canSave: boolean
  load(): Promise<ScenarioFile>
  update(owner: string, change: (file: ScenarioFile) => ScenarioFile): Promise<ScenarioFile>
  /** What Save stores. */
  current(): Omit<SavedScenario, 'name'>
  onApply(scenario: SavedScenario): void
}) {
  const [file, setFile] = createSignal<ScenarioFile>(parseScenarioFile(null))
  const [saveName, setSaveName] = createSignal('')
  const [savedName, setSavedName] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  // Another owner's saved scenarios are its own: forget the one picked.
  createEffect(
    () => props.owner,
    () => {
      setSavedName(null)
    },
    { defer: true }
  )
  // Saved scenarios load when the panel opens; each save re-reads the file before changing it.
  untrack(() =>
    props
      .load()
      .then(setFile)
      .catch(() => undefined)
  )
  const saved = () => file().scenarios[props.owner] ?? []
  /** Change the saved scenarios in the file as it is now; false when it could not. */
  const store = async (change: (file: ScenarioFile) => ScenarioFile) => {
    try {
      setFile(await props.update(props.owner, change))
      setError(null)
      return true
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      return false
    }
  }
  return (
    <div aria-label="Saved scenarios" role="group" class="flex min-w-0 flex-col gap-1">
      <div class="flex items-center gap-1">
        <Select
          ariaLabel="Saved scenario"
          class="min-w-0 flex-1"
          size="xs"
          placeholder={saved().length ? 'Saved scenarios' : 'No saved scenarios'}
          value={savedName()}
          options={saved().map(entry => ({ value: entry.name, label: entry.name }))}
          onValueChange={name => {
            const entry = saved().find(scenario => scenario.name === name)
            setSavedName(name)
            if (!entry) return
            setSaveName(entry.name)
            props.onApply(entry)
          }}
        />
        <ToolbarButton
          label="Delete saved scenario"
          tooltip="Delete"
          icon="trash-2"
          size="xs"
          tone="danger"
          disabled={!savedName() || !props.canSave}
          onClick={() => {
            const name = savedName()
            if (!name) return
            setSavedName(null)
            void store(file => withoutScenario(file, props.owner, name))
          }}
        />
      </div>
      <div class="flex items-center gap-1">
        <Input
          ariaLabel="Scenario name"
          class="min-w-0 flex-1"
          size="xs"
          placeholder="Name this scenario"
          value={saveName()}
          onValueChange={setSaveName}
        />
        <Button
          label="Rename"
          size="xs"
          variant="ghost"
          disabled={
            !savedName() ||
            !saveName().trim() ||
            saveName().trim() === savedName() ||
            !props.canSave
          }
          onClick={async () => {
            const from = savedName()
            const to = saveName().trim()
            const owner = props.owner
            if (!from || !to) return
            const renamed = await store(file => renameScenario(file, owner, from, to))
            if (renamed && savedName() === from && props.owner === owner) setSavedName(to)
          }}
        />
        <Button
          label="Save"
          size="xs"
          variant="soft"
          disabled={!saveName().trim() || !props.canSave}
          onClick={() => {
            const name = saveName().trim()
            setSavedName(name)
            void store(file => withScenario(file, props.owner, { name, ...props.current() }))
          }}
        />
      </div>
      <Show when={error()}>
        {message => <p class="text-3xs text-[var(--salp-danger)]">{message()}</p>}
      </Show>
    </div>
  )
}
