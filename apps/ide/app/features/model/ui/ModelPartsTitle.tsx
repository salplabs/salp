import { Show } from 'solid-js'
import { Badge, PanelIdentity, ToolbarButton } from '@salplabs/ui'
import { isObject } from './ModelLookShared'
import { entityDescription } from './entityParts'
import { fileName, revealInspector } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** The Parts panel's header: the entity (or bare geometry) and its file. */
export function ModelPartsTitle(props: {
  api: ModelController
  preview: ModelPreviewController
  isUnsaved: boolean
}) {
  const exposed = () => props.preview.exposed
  const description = () => entityDescription(props.preview)
  // A block names itself; its file is the one the studio opened.
  const block = () => {
    const root = exposed().blockDocument()
    const owner = isObject(root) ? root['minecraft:block'] : null
    const identifier =
      isObject(owner) && isObject(owner.description) ? owner.description.identifier : null
    return typeof identifier === 'string' ? identifier : null
  }
  const title = () =>
    typeof description()?.identifier === 'string'
      ? (description()!.identifier as string)
      : (block() ??
        exposed().geometryBlock()?.identifier ??
        props.api.activeGeometry()?.description.identifier ??
        'Model')

  const owner = () =>
    exposed().entityOwnerPath() ??
    (block() ? exposed().blockFile() : (exposed().geometryBlock()?.path ?? null))
  const subtitle = () =>
    owner() ? fileName(owner()!) : block() ? 'Vanilla block' : 'Geometry only — nothing shows it'
  const identity = () => (
    <PanelIdentity
      icon={description() ? 'rabbit' : 'box'}
      title={title()}
      mono
      subtitle={subtitle()}
      hint={owner() ?? undefined}
      status={
        <Show when={props.isUnsaved}>
          <Badge shape="dot" tone="warning" aria-label="Unsaved changes" />
        </Show>
      }
    />
  )
  // The entity's own settings open from its name.
  return (
    <Show when={description()} fallback={identity()}>
      <button
        type="button"
        aria-label={`Entity settings of ${title()}`}
        aria-pressed={props.api.studioFocus() === 'entity' ? 'true' : 'false'}
        class="-my-1 -ms-1 flex min-w-0 flex-1 cursor-pointer rounded-md p-1 text-start outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)] aria-[pressed=true]:bg-[var(--salp-state-selected)]"
        onClick={() => {
          revealInspector(props.api)
          props.api.setStudioFocus('entity')
        }}
      >
        {identity()}
      </button>
    </Show>
  )
}

/** Open the entity's file in the editor picked for client entities. */
export function ModelPartsOpen(props: { api: ModelController; preview: ModelPreviewController }) {
  return (
    <Show when={props.preview.exposed.entityOwnerPath()}>
      {path => (
        <ToolbarButton
          label={`Open ${fileName(path())}`}
          tooltip="Open file"
          icon="external-link"
          size="xs"
          onClick={() => props.api.openPath(path())}
        />
      )}
    </Show>
  )
}
