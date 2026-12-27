import type { CreationModel } from './creationContracts'
import { useWindowModel } from './useWindowModel'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { TextureCreationWindow } from './TextureCreationWindow'
import { TextureSetupWindow } from './TextureSetupWindow'

export function CreationWindows(props: { model: CreationModel }) {
  const state = useWindowModel(() => props.model)
  return (
    <>
      <StructureCreationWindow state={state().structure} commands={props.model.commands} />
      <JigsawCreationWindow state={state().jigsaw} commands={props.model.commands} />
      <WorldCreationWindow state={state().world} commands={props.model.commands} />
      <TextureCreationWindow
        state={state().texture}
        namespace={state().namespace}
        commands={props.model.commands}
      />
      <TextureSetupWindow state={state().setup} commands={props.model.commands} />
    </>
  )
}
