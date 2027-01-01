import { createMemo, createSignal, Show } from 'solid-js'
import { Checkbox, Input, NumberField, Select } from '@salplabs/ui'
import {
  TEXTURE_EXTENSIONS,
  type TextureCreateDraft,
  type TextureCreateMode,
  type TextureExtension
} from '~/shared/assets/textureCreateTarget'
import {
  normalizeTextureCreateInput,
  textureCreateLocation,
  type TextureCreateInput
} from '~/shared/assets/textureCreation'
import { normalizeProjectPath } from '@salplabs/ide-runtime/browser'
import { CreationWindow } from './CreationWindow'
import type { Creation } from './CreationWindows'
import { defaultTextureMaps, TextureMapFields } from './TextureMapFields'

const CREATE_TITLE: Record<TextureCreateMode, string> = {
  normal: 'Create a texture',
  item: 'Create an item texture',
  block: 'Create a block texture'
}

export function TextureCreationWindow(props: {
  dialog: Creation['texture']
  request: TextureCreateDraft
}) {
  const [name, setName] = createSignal(() => props.request.name ?? '')
  const [directory, setDirectory] = createSignal(() => props.request.directory)
  const [width, setWidth] = createSignal(16)
  const [height, setHeight] = createSignal(16)
  const [extension, setExtension] = createSignal<TextureExtension>(
    () => props.request.extension ?? 'png'
  )
  const [link, setLink] = createSignal(true)
  const [animated, setAnimated] = createSignal(false)
  const [frames, setFrames] = createSignal(4)
  const [ticks, setTicks] = createSignal(10)
  const [textureSet, setTextureSet] = createSignal(false)
  const [maps, setMaps] = createSignal(defaultTextureMaps())
  /** The full file name was already typed in the Explorer, so the form does not ask again. */
  const named = () => !!props.request.name
  // A typed name goes in whole: only its last extension is dropped again.
  const fileName = () => (named() ? `${name()}.${extension()}` : name())
  // What the texture links to follows the path as typed, not the folder the window opened for.
  const location = createMemo(() => {
    const target = props.request
    try {
      return textureCreateLocation(directory(), fileName(), target.resourceRoot)
    } catch {
      // `result` reports what is wrong with the path.
      return { target, directory: directory(), name: fileName() }
    }
  })
  const mode = () => location().target.mode
  const usesAtlas = () => mode() !== 'normal'
  const animationAvailable = () => mode() === 'block' && link()
  const setAvailable = () => {
    const root = normalizeProjectPath(props.request.resourceRoot)
    const path = location().target.directory
    return path === `${root}/textures` || path.startsWith(`${root}/textures/`)
  }
  const input = (): TextureCreateInput => ({
    ...location(),
    width: width(),
    height: height(),
    extension: extension(),
    linkJson: usesAtlas() && link(),
    animated: animationAvailable() && animated(),
    frameCount: frames(),
    ticksPerFrame: ticks(),
    textureSet: setAvailable() && textureSet(),
    textureSetMaps: {
      normal: maps().normal,
      heightmap: maps().heightmap,
      metalnessEmissiveRoughness: maps().mer,
      metalnessEmissiveRoughnessSubsurface: maps().mers
    }
  })
  const result = createMemo(() => {
    try {
      return { value: normalizeTextureCreateInput(input(), props.dialog.packName()), error: null }
    } catch (cause) {
      return {
        value: null,
        error: name().trim() ? (cause instanceof Error ? cause.message : String(cause)) : null
      }
    }
  })
  return (
    <CreationWindow
      dialog={props.dialog}
      title={CREATE_TITLE[props.request.mode]}
      icon="image-plus"
      description="Create a texture and its linked Minecraft resources."
      error={result().error}
      incomplete={!result().value}
      create={() => void props.dialog.create(input())}
    >
      <Show when={!named()}>
        <Input
          label="Texture name"
          value={name()}
          onValueChange={setName}
          placeholder="texture_name"
        />
      </Show>
      <Input
        label="Folder"
        value={directory()}
        onValueChange={setDirectory}
        description="Project-relative folder; leave empty for the project root."
      />
      <div class={named() ? 'grid grid-cols-2 gap-3' : 'grid grid-cols-3 gap-3'}>
        <NumberField
          label="Width"
          value={width()}
          min={1}
          onValueChange={value => setWidth(value ?? 0)}
        />
        <NumberField
          label="Height"
          value={height()}
          min={1}
          onValueChange={value => setHeight(value ?? 0)}
        />
        <Show when={!named()}>
          <Select
            label="Format"
            value={extension()}
            options={TEXTURE_EXTENSIONS.map(value => ({ value, label: value.toUpperCase() }))}
            onValueChange={value => {
              if (TEXTURE_EXTENSIONS.includes(value as TextureExtension))
                setExtension(value as TextureExtension)
            }}
          />
        </Show>
      </div>
      <Show when={usesAtlas()}>
        <Checkbox
          label={`Link in ${mode() === 'item' ? 'item_texture.json' : 'terrain_texture.json'}`}
          checked={link()}
          onCheckedChange={value => {
            setLink(value === true)
            if (!value) setAnimated(false)
          }}
        />
      </Show>
      <Show when={animationAvailable()}>
        <Checkbox
          label="Animated texture"
          checked={animated()}
          onCheckedChange={value => setAnimated(value === true)}
        />
        <Show when={animated()}>
          <div class="grid grid-cols-2 gap-3">
            <NumberField
              label="Frame count"
              value={frames()}
              min={1}
              onValueChange={value => setFrames(value ?? 0)}
            />
            <NumberField
              label="Ticks per frame"
              value={ticks()}
              min={1}
              onValueChange={value => setTicks(value ?? 0)}
            />
          </div>
        </Show>
      </Show>
      <Show when={setAvailable()}>
        <Checkbox
          label="Create texture set and linked material maps"
          checked={textureSet()}
          onCheckedChange={value => setTextureSet(value === true)}
        />
        <Show when={textureSet()}>
          <TextureMapFields value={maps()} onChange={setMaps} />
        </Show>
      </Show>
      <Show when={result().value}>
        {value => (
          <div class="rounded-md bg-[var(--salp-state-hover)] p-3 text-xs text-[var(--salp-text-muted)]">
            <p class="break-all text-[var(--salp-text-highlighted)]">{value().texturePath}</p>
            <p class="mt-1">{`${value().outputWidth} × ${value().outputHeight} pixels`}</p>
            <Show when={value().atlasPath}>
              <p>{value().atlasPath}</p>
            </Show>
            <Show when={value().flipbookPath}>
              <p>{value().flipbookPath}</p>
            </Show>
            <Show when={value().textureSetPath}>
              <p>{value().textureSetPath}</p>
            </Show>
          </div>
        )}
      </Show>
    </CreationWindow>
  )
}
