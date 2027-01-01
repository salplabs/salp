import { createSignal } from 'solid-js'
import type { TextureSetupRequest } from '~/shared/assets/textureCreation'
import { CreationWindow } from './CreationWindow'
import type { Creation } from './CreationWindows'
import { defaultTextureMaps, TextureMapFields } from './TextureMapFields'

export function TextureSetupWindow(props: {
  dialog: Creation['textureSetup']
  request: TextureSetupRequest
}) {
  const [maps, setMaps] = createSignal(defaultTextureMaps())
  const error = () =>
    Object.values(maps()).some(Boolean) ? null : 'Select at least one linked map.'
  return (
    <CreationWindow
      dialog={props.dialog}
      title="Create a texture set"
      icon="layers"
      description={props.request.path}
      error={error()}
      create={() => void props.dialog.create(maps())}
    >
      <TextureMapFields value={maps()} onChange={setMaps} />
    </CreationWindow>
  )
}
