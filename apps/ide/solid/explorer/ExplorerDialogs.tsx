import { createMemo, createSignal, createUniqueId, Show } from 'solid-js'
import { Button, CommandPalette, Dialog, Field, Input } from '@salplabs/ui'
import type { SidebarFeatureGroups } from '~/shared/sidebarHost'
import type { Explorer } from '../runtime/explorer'
import { DeleteDialog } from './DeleteDialog'
import { DuplicateFeatureDialog } from './DuplicateFeatureDialog'
import { TrashDialog } from './TrashDialog'
import { VanillaImportDialog } from './VanillaImportDialog'

type ReturnFocus = { returnFocus: () => HTMLElement | undefined }

export function ExplorerDialogs(props: { explorer: Explorer } & ReturnFocus) {
  return (
    <>
      <Show when={props.explorer.featureGroups}>
        {features => <FeatureGroupPicker features={features()} />}
      </Show>
      <DeleteDialog
        deletion={props.explorer.deletion}
        resolveIcon={props.explorer.resolveIcon}
        returnFocus={props.returnFocus}
      />
      <TrashDialog
        trash={props.explorer.trash}
        pending={props.explorer.pending()}
        returnFocus={props.returnFocus}
      />
      <Show when={props.explorer.vanillaImport?.()}>
        {vanilla => <VanillaImportDialog vanilla={vanilla()} returnFocus={props.returnFocus} />}
      </Show>
      <Show when={props.explorer.duplicateFeature?.request()} keyed>
        {request => (
          <DuplicateFeatureDialog
            duplicate={props.explorer.duplicateFeature!}
            request={request}
            returnFocus={props.returnFocus}
          />
        )}
      </Show>
      <Show when={props.explorer.savedGroups}>
        {saved => <RenameGroupDialog saved={saved()} returnFocus={props.returnFocus} />}
      </Show>
    </>
  )
}

/** Asks which feature to open when a file belongs to several. */
function FeatureGroupPicker(props: { features: SidebarFeatureGroups }) {
  const state = createMemo(() => props.features.snapshot())
  const path = createMemo(() => state().path)
  // Another file starts with an empty search.
  const [query, setQuery] = createSignal(() => (path(), ''))
  const items = createMemo(() => {
    const search = query().trim().toLowerCase()
    const { choices, loading } = state()
    return choices
      .filter(choice => `${choice.label} ${choice.seedPath}`.toLowerCase().includes(search))
      .map(choice => ({
        id: choice.key,
        label: choice.label,
        description: `${choice.count} files · ${choice.seedPath}`,
        icon: 'boxes',
        disabled: loading
      }))
  })
  return (
    <CommandPalette
      open={!!path() && (state().choices.length > 1 || !!state().error)}
      onOpenChange={open => {
        if (!open) props.features.close()
      }}
      title="Open as Feature Group"
      selectLabel="Open"
      description="Choose the feature whose connected files you want to open."
      placeholder="Search features…"
      query={query()}
      onQueryChange={setQuery}
      items={items()}
      loading={state().loading}
      closeOnSelect={false}
      onSelect={key => void props.features.choose(key)}
      emptyText="No features match your search."
      error={state().error}
    />
  )
}

function RenameGroupDialog(props: { saved: NonNullable<Explorer['savedGroups']> } & ReturnFocus) {
  const formId = `saved-group-name-${createUniqueId()}`
  const [name, setName] = createSignal(() => props.saved.renaming()?.name ?? '')
  let nameInput: HTMLInputElement | undefined
  const submit = (event: Event) => {
    event.preventDefault()
    if (name().trim()) props.saved.rename(name().trim())
  }
  return (
    <Dialog
      open={!!props.saved.renaming()}
      onOpenChange={open => {
        if (!open) props.saved.cancelRename()
      }}
      title="Rename Saved Group"
      description="Give this tab group a name."
      size="sm"
      initialFocus={() => nameInput}
      returnFocus={props.returnFocus}
      footer={
        <div class="flex w-full justify-end gap-2">
          <Button variant="ghost" onClick={() => props.saved.cancelRename()}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="solid"
            tone="primary"
            disabled={!name().trim()}
          >
            Save
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit}>
        <Field label="Name">
          <Input
            value={name()}
            onValueChange={setName}
            inputRef={element => {
              nameInput = element
            }}
            inputProps={{ maxlength: 120, autocomplete: 'off' }}
          />
        </Field>
      </form>
    </Dialog>
  )
}
