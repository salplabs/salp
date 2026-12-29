import { createMemo, createEffect, createSignal, createUniqueId, Show } from 'solid-js'
import { readableName } from '@salpland/json-source'
import { Alert, Button, Checkbox, Dialog, Field, Input, Spinner } from '@salpland/ui'
import type { SolidExplorerProps } from './types'

/** Copies one feature (an entity, item, block, particle, ...) and its linked files under an identifier the user picks. */
export function DuplicateFeatureDialog(
  props: SolidExplorerProps & { returnFocus: () => HTMLElement | undefined }
) {
  const formId = `duplicate-feature-${createUniqueId()}`
  const state = () => props.state.featureDuplicate
  const kindLabel = () => state()?.label ?? 'Feature'
  const [identifier, setIdentifier] = createSignal('')
  const [name, setName] = createSignal('')
  const [nameEdited, setNameEdited] = createSignal(false)
  // Like Create Feature and the agent, a copy shares the original's linked files unless asked.
  const [copyLinkedFiles, setCopyLinkedFiles] = createSignal(false)
  let identifierInput: HTMLInputElement | undefined
  createEffect(
    createMemo(() => state()?.suggested),
    suggested => {
      if (!suggested) return
      setIdentifier(suggested.identifier)
      setName(suggested.name)
      setNameEdited(false)
      setCopyLinkedFiles(false)
    }
  )
  const updateIdentifier = (value: string) => {
    setIdentifier(value)
    if (!nameEdited()) setName(readableName(value))
  }
  const busy = () => !!state()?.loading || !!state()?.pending
  const submit = (event?: Event) => {
    event?.preventDefault()
    if (busy() || !state()?.baseIdentifier || !identifier().trim()) return
    // Kinds the game does not name (particles) take no name.
    props.commands.confirmFeatureDuplicate({
      identifier: identifier().trim(),
      ...(state()?.named ? { name: name() } : {}),
      copyLinkedFiles: copyLinkedFiles()
    })
  }
  return (
    <Dialog
      open={!!state()?.path}
      onOpenChange={open => {
        if (!open && !state()?.pending) props.commands.closeFeatureDuplicate()
      }}
      title={`Duplicate ${kindLabel()}`}
      description={
        state()?.baseIdentifier
          ? `Copy ${state()!.baseIdentifier} under a new identifier. The original stays unchanged.`
          : (state()?.path ?? '')
      }
      size="sm"
      initialFocus={() => identifierInput}
      returnFocus={props.returnFocus}
      footer={
        <div class="flex w-full justify-end gap-2">
          <Button
            variant="ghost"
            disabled={state()?.pending}
            onClick={() => props.commands.closeFeatureDuplicate()}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="solid"
            tone="primary"
            icon="copy-plus"
            loading={state()?.pending}
            disabled={busy() || !state()?.baseIdentifier || !identifier().trim()}
          >
            Duplicate
          </Button>
        </div>
      }
    >
      <Show
        when={!state()?.loading}
        fallback={
          <div class="flex justify-center py-6">
            <Spinner />
          </div>
        }
      >
        <form id={formId} class="space-y-3" onSubmit={submit}>
          <Field label="Identifier" description="Linked files are renamed after it.">
            <Input
              value={identifier()}
              onValueChange={updateIdentifier}
              disabled={busy() || !state()?.baseIdentifier}
              inputRef={element => {
                identifierInput = element
                // The field mounts after the base identifier loads, past the dialog's initial focus.
                queueMicrotask(() => element.focus())
              }}
              inputProps={{ autocomplete: 'off', spellcheck: false }}
            />
          </Field>
          <Show when={state()?.named}>
            <Field label="Name" description="Shown in game, added to en_US.lang.">
              <Input
                value={name()}
                onValueChange={value => {
                  setName(value)
                  setNameEdited(true)
                }}
                disabled={busy() || !state()?.baseIdentifier}
                inputProps={{ autocomplete: 'off' }}
              />
            </Field>
          </Show>
          <Checkbox
            label="Copy models and textures"
            description="Also copies its geometry, textures, animations, sounds and loot table, with their texture and sound entries. Off: the copy uses the original's."
            checked={copyLinkedFiles()}
            disabled={busy()}
            onCheckedChange={setCopyLinkedFiles}
          />
          <Show when={state()?.error}>
            {error => <Alert tone="danger" description={error()} />}
          </Show>
        </form>
      </Show>
    </Dialog>
  )
}
