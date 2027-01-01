import { Show } from 'solid-js'
import type { createCreation } from '~/session/creation'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { TextureCreationWindow } from './TextureCreationWindow'
import { TextureSetupWindow } from './TextureSetupWindow'

export type Creation = ReturnType<typeof createCreation>

/** `keyed` creates a new window for each request, which resets the form. */
export function CreationWindows(props: { creation: Creation }) {
  return (
    <>
      <Show when={props.creation.structure.request()} keyed>
        {request => <StructureCreationWindow dialog={props.creation.structure} request={request} />}
      </Show>
      <Show when={props.creation.jigsaw.request()} keyed>
        {request => <JigsawCreationWindow dialog={props.creation.jigsaw} request={request} />}
      </Show>
      <Show when={props.creation.world.request()} keyed>
        {request => <WorldCreationWindow dialog={props.creation.world} request={request} />}
      </Show>
      <Show when={props.creation.texture.request()} keyed>
        {request => <TextureCreationWindow dialog={props.creation.texture} request={request} />}
      </Show>
      <Show when={props.creation.textureSetup.request()} keyed>
        {request => <TextureSetupWindow dialog={props.creation.textureSetup} request={request} />}
      </Show>
    </>
  )
}
