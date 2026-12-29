import type { CreationDependencies } from '../runtime/serviceContracts'
import {
  JigsawCreationWindow,
  StructureCreationWindow,
  WorldCreationWindow
} from './VoxelCreationWindows'
import { TextureCreationWindow } from './TextureCreationWindow'
import { TextureSetupWindow } from './TextureSetupWindow'

export function CreationWindows(props: { page: CreationDependencies }) {
  return (
    <>
      <StructureCreationWindow dialog={props.page.structure} />
      <JigsawCreationWindow dialog={props.page.jigsaw} />
      <WorldCreationWindow dialog={props.page.world} />
      <TextureCreationWindow
        dialog={props.page.texture}
        namespace={
          props.page.command.projectNamespace ||
          props.page.library.workspace.project()?.name ||
          null
        }
      />
      <TextureSetupWindow dialog={props.page.texture} />
    </>
  )
}
