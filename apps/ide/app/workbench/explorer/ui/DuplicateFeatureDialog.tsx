import { createMemo, createSignal, createUniqueId, Show } from 'solid-js'
import { readableName } from '@salplabs/json-source'
import { Alert, Button, Checkbox, Dialog, Field, Input, Spinner } from '@salplabs/ui'
import type { FeatureDuplicateRequest, SidebarFeatureDuplicate } from '~/shell/sidebar/sidebarHost'

/** Copies one feature (an entity, item, block, particle, ...) and its linked files under an identifier the user picks. */
export function DuplicateFeatureDialog(props: {
  duplicate: SidebarFeatureDuplicate
  request: FeatureDuplicateRequest
  returnFocus: () => HTMLElement | undefined
}) {
  const formId = `duplicate-feature-${createUniqueId()}`
  const original = createMemo(() => props.duplicate.original())
  const suggested = () => original().suggested
  const [identifier, setIdentifier] = createSignal(() => suggested()?.identifier ?? '')
  /** Null while it follows the identifier. */
  const [ownName, setOwnName] = createSignal<string | null>(null)
  const name = () => {
    const first = suggested()
    return (
      ownName() ?? (first?.identifier === identifier() ? first.name : readableName(identifier()))
    )
  }
  // Like Create Feature and the agent, a copy shares the original's linked files unless asked.
  const [copyLinkedFiles, setCopyLinkedFiles] = createSignal(false)
  let identifierInput: HTMLInputElement | undefined
  const loading = () => !original().base && !props.duplicate.error()
  const busy = () => props.duplicate.busy()
  const disabled = () => busy() || !original().base
  const submit = (event?: Event) => {
    event?.preventDefault()
    if (disabled() || !identifier().trim()) return
    // Kinds the game does not name (particles) take no name.
    void props.duplicate.create({
      identifier: identifier().trim(),
      ...(original().named ? { name: name() } : {}),
      copyLinkedFiles: copyLinkedFiles()
    })
  }
  return (
    <Dialog
      open={props.duplicate.isOpen()}
      onOpenChange={open => {
        if (!open && !busy()) props.duplicate.close()
      }}
      title={`Duplicate ${props.request.label}`}
      description={
        original().base
          ? `Copy ${original().base!.identifier} under a new identifier. The original stays unchanged.`
          : props.request.path
      }
      size="sm"
      initialFocus={() => identifierInput}
      returnFocus={props.returnFocus}
      footer={
        <div class="flex w-full justify-end gap-2">
          <Button variant="ghost" disabled={busy()} onClick={() => props.duplicate.close()}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="solid"
            tone="primary"
            icon="copy-plus"
            loading={busy()}
            disabled={disabled() || !identifier().trim()}
          >
            Duplicate
          </Button>
        </div>
      }
    >
      <Show
        when={!loading()}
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
              onValueChange={setIdentifier}
              disabled={disabled()}
              inputRef={element => {
                identifierInput = element
                // The field mounts after the base identifier loads, past the dialog's initial focus.
                queueMicrotask(() => element.focus())
              }}
              inputProps={{ autocomplete: 'off', spellcheck: false }}
            />
          </Field>
          <Show when={original().named}>
            <Field label="Name" description="Shown in game, added to en_US.lang.">
              <Input
                value={name()}
                onValueChange={setOwnName}
                disabled={disabled()}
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
          <Show when={props.duplicate.error()}>
            {error => <Alert tone="danger" description={error()} />}
          </Show>
        </form>
      </Show>
    </Dialog>
  )
}
