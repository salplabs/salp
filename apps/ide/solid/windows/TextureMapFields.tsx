import { For } from 'solid-js'
import { Checkbox } from '@salplabs/ui'
import type { ExistingTextureSetMapSelection } from '~/shared/assets/textureCreation'

type TextureMaps = ExistingTextureSetMapSelection
export const defaultTextureMaps = (): TextureMaps => ({
  normal: true,
  heightmap: false,
  mer: true,
  mers: false
})
function updateTextureMap(
  current: TextureMaps,
  key: keyof TextureMaps,
  value: boolean
): TextureMaps {
  const next = { ...current, [key]: value }
  if (value)
    next[({ normal: 'heightmap', heightmap: 'normal', mer: 'mers', mers: 'mer' } as const)[key]] =
      false
  return next
}
export function TextureMapFields(props: {
  value: TextureMaps
  onChange(value: TextureMaps): void
}) {
  return (
    <div class="grid gap-3 sm:grid-cols-2">
      <For each={['normal', 'heightmap', 'mer', 'mers'] as const}>
        {key => (
          <Checkbox
            checked={props.value[key]}
            label={
              { normal: 'Normal map', heightmap: 'Heightmap', mer: 'MER map', mers: 'MERS map' }[
                key
              ]
            }
            onCheckedChange={value =>
              props.onChange(updateTextureMap(props.value, key, value === true))
            }
          />
        )}
      </For>
    </div>
  )
}
