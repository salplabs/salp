import { createSignal, Show } from 'solid-js'
import type { NewPartKind } from '../modelSetup'
import { entityDescription } from './entityParts'
import { ModelEntitySetupCard, ModelLinkPartCard, type SetupCardState } from './ModelSetup'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** The card above Parts that sets up an entity or links an existing part. */
export function ModelPartsSetup(props: {
  api: ModelController
  preview: ModelPreviewController
  setup?: SetupCardState
  openFile: (path: string, openerId: string) => void
  onLinked: (kind: NewPartKind, id: string) => void
}) {
  const exposed = () => props.preview.exposed
  // A geometry nothing shows offers its entity setup until the artist closes it.
  const [entityDismissed, setEntityDismissed] = createSignal(false)
  const offersEntity = () =>
    !entityDescription(props.preview) &&
    !exposed().blockDocument() &&
    !exposed().geometryBlock() &&
    exposed().entityResolved() &&
    exposed().canWriteProject() &&
    !!props.api.activeGeometry()
  const setupCard = () =>
    props.setup?.card() ?? (offersEntity() && !entityDismissed() ? 'entity' : null)

  return (
    <Show when={setupCard()}>
      {card => (
        <div class="border-b border-[var(--salp-divider-color)] p-1.5">
          <Show
            when={card() === 'entity' ? null : (card() as { link: NewPartKind }).link}
            fallback={
              <ModelEntitySetupCard
                api={props.api}
                preview={props.preview}
                onClose={() => {
                  setEntityDismissed(true)
                  props.setup?.setCard(null)
                }}
                onOpenOwner={path => props.openFile(path, 'model-edit')}
              />
            }
          >
            {kind => (
              <ModelLinkPartCard
                preview={props.preview}
                kind={kind()}
                onClose={() => props.setup?.setCard(null)}
                onLinked={id => {
                  props.setup?.setCard(null)
                  props.onLinked(kind(), id)
                }}
              />
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
