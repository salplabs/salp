import { createEffect, createMemo, createSignal, createUniqueId } from 'solid-js'
import { Button, CommandPalette, Dialog, Field, Input } from '@salpland/ui'
import type { SolidExplorerProps } from './types'
import { TrashDialog } from './TrashDialog'
import { VanillaImportDialog } from './VanillaImportDialog'
import { DuplicateFeatureDialog } from './DuplicateFeatureDialog'
import { DeleteDialog } from './DeleteDialog'

export function ExplorerDialogs(
  props: SolidExplorerProps & { returnFocus: () => HTMLElement | undefined }
) {
  const formId = `saved-group-name-${createUniqueId()}`
  const [name, setName] = createSignal('')
  const [featureQuery, setFeatureQuery] = createSignal('')
  createEffect(
    createMemo(() => props.state.featureGroupPicker?.path),
    () => {
      setFeatureQuery('')
    }
  )
  const featureChoices = createMemo(() => {
    const query = featureQuery().trim().toLowerCase()
    return (props.state.featureGroupPicker?.choices ?? [])
      .filter(choice => `${choice.label} ${choice.seedPath}`.toLowerCase().includes(query))
      .map(choice => ({
        id: choice.key,
        label: choice.label,
        description: `${choice.count} files · ${choice.seedPath}`,
        icon: 'boxes',
        disabled: props.state.featureGroupPicker?.loading
      }))
  })
  let nameInput: HTMLInputElement | undefined
  const renaming = createMemo(
    () => {
      const value = props.state.savedGroups.rename
      return value ? { id: value.id, name: value.name } : null
    },
    { equals: (first, second) => first?.id === second?.id }
  )
  createEffect(renaming, value => {
    if (value) setName(value.name)
  })
  const submitName = (event?: Event) => {
    event?.preventDefault()
    if (!name().trim()) return
    props.commands.renameSavedExplorerGroup(name().trim())
    props.commands.setSavedExplorerRenameOpen(false)
  }
  return (
    <>
      <CommandPalette
        open={
          !!props.state.featureGroupPicker?.path &&
          ((props.state.featureGroupPicker?.choices.length ?? 0) > 1 ||
            !!props.state.featureGroupPicker?.error)
        }
        onOpenChange={open => {
          if (open) return
          props.commands.closeExplorerFeatureGroup()
        }}
        title="Open as Feature Group"
        selectLabel="Open"
        description="Choose the feature whose connected files you want to open."
        placeholder="Search features…"
        query={featureQuery()}
        onQueryChange={setFeatureQuery}
        items={featureChoices()}
        loading={props.state.featureGroupPicker?.loading}
        closeOnSelect={false}
        onSelect={key => props.commands.chooseExplorerFeatureGroup(key)}
        emptyText="No features match your search."
        error={props.state.featureGroupPicker?.error}
      />
      <DeleteDialog {...props} />
      <TrashDialog {...props} />
      <VanillaImportDialog {...props} />
      <DuplicateFeatureDialog {...props} />
      <Dialog
        open={!!props.state.savedGroups.rename}
        onOpenChange={open => props.commands.setSavedExplorerRenameOpen(open)}
        title="Rename Saved Group"
        description="Give this tab group a name."
        size="sm"
        initialFocus={() => nameInput}
        returnFocus={props.returnFocus}
        footer={
          <div class="flex w-full justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => props.commands.setSavedExplorerRenameOpen(false)}
            >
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
        <form id={formId} onSubmit={submitName}>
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
    </>
  )
}
