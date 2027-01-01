import { Show, untrack, Loading, Errored } from 'solid-js'
import { LoadingState, Alert } from '@salplabs/ui'
import type { TexturePaneModel } from './contracts'
import { TextureReadOnlyPreview } from './TextureReadOnlyPreview'
import { TextureStudio } from './studio/TextureStudio'

/** Solid owns presentation and DOM; its model retains the canonical texture resource. */
export function TextureEditor(props: { model: TexturePaneModel }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Texture editor failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState variant="fill" label="Loading texture" />}>
        <TextureEditorContent model={props.model} />
      </Loading>
    </Errored>
  )
}

/** Every texture opens in Texture Studio; without an edit context it is shown read-only. */
function TextureEditorContent(props: { model: TexturePaneModel }) {
  const model = untrack(() => props.model)
  const { path, context, objectUrl } = model.getSnapshot().props
  return (
    <Show
      when={context && model.commands.resource()}
      fallback={<TextureReadOnlyPreview path={path} url={objectUrl ?? null} />}
    >
      <TextureStudio model={model} />
    </Show>
  )
}
