import { FACE_LABELS, ModelUvMap } from './ModelUvMap'
import { Show, createSignal, onCleanup } from 'solid-js'
import {
  FACE_NAMES,
  isFaceUv,
  moveUvPixels,
  paintUvTemplate,
  shiftUvPixels,
  type UvPixels
} from '@salplabs/editor-model'
import {
  Button,
  InspectorSection,
  Menu,
  PropertyRow,
  SegmentedControl,
  Select,
  Switch,
  ToolbarButton,
  VectorField,
  type MenuItem
} from '@salplabs/ui'
import { uvTemplatePng } from './ModelSetup'
import { type ModelController } from './useModelRuntime'

const NO_MATERIAL = '__none__'

/** Pixels the template and paint moves made, as the browser draws them. */
const toImageData = (pixels: UvPixels) =>
  new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height)

/** Changes a texture's pixels in one undo step; an error message, or null. */
type TextureEditor = (
  path: string,
  change: (image: ImageData, scale: number) => ImageData | null,
  texelWidth?: number
) => Promise<string | null>

/**
 * The texture tab: the texture the UV map shows, the map with every face of
 * the selected cubes, and the picked face's fields. Everyday edits are
 * labelled buttons; the rest, and the map's options, sit in one menu.
 * `materials` lists the block's material instances a face can name; null for
 * an entity, whose faces do not use them.
 */
export function ModelTexture(props: {
  api: ModelController
  materials?: () => string[] | null
  /** Changes the texture file, to move paint with faces and paint templates. */
  editTexture?: TextureEditor
  /** Saves a new texture (a UV template) for the model and names it where it can. */
  createTexture?: (bytes: Uint8Array) => Promise<{ path: string } | { error: string }>
}) {
  const api = () => props.api
  const locked = () => api().currentElementLocked()
  const perFace = () => !!api().currentCube() && isFaceUv(api().currentCube()!.uv)
  const faceCount = () => api().selectedFaces().length
  const drawn = () => !!api().selectedRect()
  const settings = () => api().viewport()
  const materialOptions = () => {
    const current = api().selectedRect()?.material ?? null
    const names = props.materials?.() ?? []
    return [
      { value: NO_MATERIAL, label: 'Default (*)' },
      ...[...names, ...(current && !names.includes(current) ? [current] : [])].map(name => ({
        value: name,
        label: name
      }))
    ]
  }
  const [templateOpen, setTemplateOpen] = createSignal(false)
  const [newOpen, setNewOpen] = createSignal(false)
  const [arrange, setArrange] = createSignal(true)
  const [creating, setCreating] = createSignal(false)
  const [menuOpen, setMenuOpen] = createSignal(false)
  const [paintMode, setPaintMode] = createSignal<'move' | 'template' | 'leave'>('move')
  const [textureError, setTextureError] = createSignal<string | null>(null)
  const texturePath = () => api().texturePath()
  const canEditTexture = () => !!props.editTexture && !!texturePath()
  const isBlock = () => !!props.materials?.()
  const editTexture = (change: Parameters<TextureEditor>[1], texelWidth?: number) => {
    const path = texturePath()
    if (!path || !props.editTexture) return
    void props.editTexture(path, change, texelWidth).then(setTextureError)
  }
  // Dragged faces carry their paint when Move paint is on.
  api().setFacesMovedListener(moves =>
    editTexture((image, scale) => {
      shiftUvPixels(image, moves, scale)
      return image
    })
  )
  onCleanup(() => api().setFacesMovedListener(null))
  /** Lay out the UVs, then carry the old paint along or paint a fresh template. */
  const layOut = () => {
    // The moves are measured in the old texture size; the layout may change it.
    const texelWidth = api().textureWidth()
    const result = api().generateUvTemplate({ powerOfTwo: true })
    setTemplateOpen(false)
    if (!result || paintMode() === 'leave') return
    const size = { width: result.textureWidth, height: result.textureHeight }
    editTexture(
      (image, scale) =>
        toImageData(
          paintMode() === 'move'
            ? moveUvPixels(image, result.moves, size, scale)
            : paintUvTemplate(result.geometry, size, scale)
        ),
      texelWidth
    )
  }
  const hasTextures = () => api().texturePaths().length > 0
  /** A block's faces share its one texture by default, so its template keeps them; a model's are laid out. */
  const openNewTexture = () => {
    setArrange(!isBlock())
    setNewOpen(true)
  }
  /** Save a UV template as a new texture, after laying the UVs out when asked. */
  const createTemplate = async () => {
    const create = props.createTexture
    if (!create) return
    setCreating(true)
    setTextureError(null)
    try {
      const template = await uvTemplatePng(api(), arrange() && !locked())
      if (!template) return setTextureError('There is no geometry to make a texture for.')
      const result = await create(template.bytes)
      if ('error' in result) return setTextureError(result.error)
      template.apply()
      api().setTexturePaths([...new Set([...api().texturePaths(), result.path])])
      api().setTexturePath(result.path)
      setNewOpen(false)
    } catch (cause) {
      setTextureError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreating(false)
    }
  }
  /** The texture size the UVs measure, and an HD image's scale. */
  const size = () => {
    const width = api().textureWidth()
    const image = api().uvTextureSize()
    const scale =
      image && image.width !== width ? ` · ${Math.round((image.width / width) * 100) / 100}×` : ''
    return `${width}×${api().textureHeight()}${scale}`
  }
  const noCube = () => locked() || !api().currentCube()
  /** Everything beyond the everyday buttons, in words. */
  // Every item: an icon and a short verb phrase, no descriptions.
  const action = (
    id: string,
    label: string,
    iconName: string,
    run: () => unknown,
    disabled = noCube()
  ) => ({ id, label, iconName, disabled, onSelect: () => void run() }) satisfies MenuItem
  const option = (
    id: string,
    label: string,
    iconName: string,
    checked: boolean,
    set: (on: boolean) => unknown,
    disabled = false
  ) =>
    ({
      id,
      label,
      iconName,
      checked,
      disabled,
      onCheckedChange: on => void set(on)
    }) satisfies MenuItem
  const menuGroups = (): (readonly MenuItem[])[] => [
    [
      action('flip-v', 'Flip vertically', 'flip-vertical-2', () => api().mirrorFaces(1)),
      action('turn-left', 'Turn left', 'rotate-ccw', () => api().rotateFaces(-1)),
      action('fill', 'Fill texture', 'maximize-2', () => api().maximizeFaces()),
      action('snap', 'Snap to pixels', 'magnet', () => api().snapFaces()),
      action('reset', 'Reset', 'refresh-ccw', () => api().resetFaces()),
      ...(isBlock()
        ? [action('block', 'Map as block', 'box', () => api().projectBlockFaces())]
        : []),
      ...(perFace() && api().currentFaceUv()
        ? [action('hide', 'Hide face', 'eye-off', () => api().hideFaces(), locked())]
        : [])
    ],
    [
      action('copy', 'Copy face', 'copy', () => api().copyFace(), !drawn()),
      action(
        'paste',
        'Paste face',
        'clipboard-paste',
        () => api().pasteFaces(),
        noCube() || !api().copiedUv()
      ),
      action('layout', 'Auto layout…', 'layout-template', () => setTemplateOpen(true), locked()),
      ...(props.createTexture
        ? [action('new', 'New texture…', 'image-plus', openNewTexture, false)]
        : [])
    ],
    [
      option('all', 'Show all cubes', 'layers', api().showAllUvs(), on => api().setShowAllUvs(on)),
      option('fitted', 'Resize with cube', 'scaling', settings().keepUvFitted, on =>
        api().updateViewport({ keepUvFitted: on })
      ),
      option(
        'paint',
        'Move paint',
        'paintbrush',
        api().moveTextureWithUv(),
        on => api().setMoveTextureWithUv(on),
        !canEditTexture()
      ),
      {
        id: 'step',
        label: 'Drag step',
        iconName: 'ruler',
        children: [
          api().UV_SNAP_STEPS.map(step => ({
            id: `step-${step}`,
            label: `${step} px`,
            checked: api().uvSnap() === step,
            onCheckedChange: (on: boolean) => on && api().setUvSnap(step)
          }))
        ]
      }
    ]
  ]

  return (
    <div class="flex min-w-0 flex-col">
      <InspectorSection label="Texture" icon="image" density="dense" collapsible>
        <PropertyRow label="File">
          <Show
            when={hasTextures()}
            fallback={
              <div class="flex min-w-0 items-center justify-between gap-2">
                <span class="truncate text-2xs text-[var(--salp-text-muted)]">No texture</span>
                <Show when={props.createTexture && !newOpen()}>
                  <Button size="xs" variant="soft" onClick={openNewTexture}>
                    New texture
                  </Button>
                </Show>
              </div>
            }
          >
            <Select
              ariaLabel="Texture reference"
              class="w-full"
              value={api().texturePath()}
              options={api()
                .texturePaths()
                .map(path => ({ value: path, label: path.split('/').pop() ?? path }))}
              placeholder="None"
              size="xs"
              clearable
              clearLabel="Show no texture"
              onValueChange={value => {
                api().setTexturePath(value)
              }}
            />
          </Show>
        </PropertyRow>
        <Show when={newOpen()}>
          <div
            role="group"
            aria-label="New texture"
            class="mt-2 flex flex-col gap-2 rounded-md border border-[var(--salp-border)] p-2 text-2xs"
          >
            <p class="font-medium">New texture from a UV template</p>
            <p class="text-[var(--salp-text-muted)]">
              Each face gets a colour for the side it faces, so painting starts from a readable map.
            </p>
            <Switch
              label="Arrange UVs first"
              description="Places every face without overlaps"
              checked={arrange() && !locked()}
              disabled={locked()}
              onCheckedChange={setArrange}
            />
            <Show when={textureError()}>
              {message => (
                <p role="alert" class="text-3xs text-[var(--salp-danger)]">
                  {message()}
                </p>
              )}
            </Show>
            <div class="flex justify-end gap-1">
              <Button size="xs" variant="ghost" onClick={() => setNewOpen(false)}>
                Cancel
              </Button>
              <Button
                size="xs"
                variant="soft"
                loading={creating()}
                disabled={creating()}
                onClick={() => void createTemplate()}
              >
                Create texture
              </Button>
            </div>
          </div>
        </Show>
      </InspectorSection>
      <InspectorSection
        label="UV map"
        icon="grid-3x3"
        meta={size()}
        density="dense"
        collapsible
        revealActions
        actions={
          <>
            <ToolbarButton
              label="Zoom out UV map"
              tooltip="Zoom out"
              icon="zoom-out"
              size="xs"
              disabled={api().uvPxPerTexel() <= api().UV_PX_PER_TEXEL_MIN}
              onClick={() => api().zoomUv(-1)}
            />
            <ToolbarButton
              label="Zoom in UV map"
              tooltip="Zoom in"
              icon="zoom-in"
              size="xs"
              disabled={api().uvPxPerTexel() >= api().UV_PX_PER_TEXEL_MAX}
              onClick={() => api().zoomUv(1)}
            />
            <ToolbarButton
              label="Fit the texture in the UV map"
              tooltip="Fit"
              icon="locate-fixed"
              size="xs"
              onClick={() => api().fitUvZoom()}
            />
            <Menu
              ariaLabel="More UV actions"
              open={menuOpen()}
              onOpenChange={setMenuOpen}
              groups={menuGroups()}
              renderTrigger={attributes => (
                <ToolbarButton
                  {...attributes}
                  label="More UV actions"
                  tooltip="More"
                  icon="ellipsis"
                  size="xs"
                />
              )}
            />
          </>
        }
      >
        <Show when={templateOpen()}>
          <div
            role="group"
            aria-label="Auto layout"
            class="mb-2 flex flex-col gap-2 rounded-md border border-[var(--salp-border)] p-2 text-2xs"
          >
            <p class="font-medium">Auto layout</p>
            <p class="text-[var(--salp-text-muted)]">
              Places every face on the texture without overlaps.
            </p>
            <PropertyRow label="Your paint">
              <Select
                ariaLabel="What happens to the texture's paint"
                size="xs"
                class="w-full"
                value={canEditTexture() ? paintMode() : 'leave'}
                disabled={!canEditTexture()}
                options={[
                  { value: 'move', label: 'Keep it' },
                  { value: 'template', label: 'Replace with template' },
                  { value: 'leave', label: 'Leave as is' }
                ]}
                onValueChange={value =>
                  value && setPaintMode(value as 'move' | 'template' | 'leave')
                }
              />
            </PropertyRow>
            <div class="flex justify-end gap-1">
              <Button size="xs" variant="ghost" onClick={() => setTemplateOpen(false)}>
                Cancel
              </Button>
              <Button size="xs" variant="soft" onClick={layOut}>
                Apply
              </Button>
            </div>
          </div>
        </Show>
        <ModelUvMap api={props.api} />
        <Show when={textureError()}>
          {message => (
            <p role="alert" class="pt-1 text-3xs text-[var(--salp-danger)]">
              {message()}
            </p>
          )}
        </Show>
        <Show when={api().currentCube()}>
          <p class="pt-1 text-3xs text-[var(--salp-text-muted)]">
            {perFace()
              ? 'Drag a face to move it, a corner to resize it.'
              : 'Drag to move the cube’s layout.'}
          </p>
        </Show>
      </InspectorSection>
      <Show
        when={api().currentCube()}
        fallback={
          <p class="px-3 py-2 text-2xs text-[var(--salp-text-muted)]">
            Select a cube to edit its UVs.
          </p>
        }
      >
        <InspectorSection
          label="Face"
          icon="square"
          density="dense"
          collapsible
          meta={faceCount() > 1 ? `${faceCount()} faces` : undefined}
        >
          <SegmentedControl
            label="Face"
            value={api().selectedFace()}
            options={FACE_NAMES.map(value => ({ value, label: FACE_LABELS[value] }))}
            onValueChange={value => api().selectFace(value)}
            class="w-full"
          />
          <div class="flex flex-wrap gap-1 py-1">
            <Button
              size="xs"
              variant="soft"
              icon="flip-horizontal-2"
              disabled={locked() || !drawn()}
              onClick={() => api().mirrorFaces(0)}
            >
              Flip
            </Button>
            <Button
              size="xs"
              variant="soft"
              icon="rotate-cw"
              disabled={locked() || !drawn()}
              onClick={() => api().rotateFaces(1)}
            >
              Turn
            </Button>
            <Button
              size="xs"
              variant="soft"
              icon="scan"
              disabled={locked() || !drawn()}
              onClick={() => api().fitFaces()}
            >
              Fit
            </Button>
          </div>
          <VectorField
            layout="row"
            label="Position"
            axes={['U', 'V']}
            value={api().currentUvOrigin()}
            disabled={locked()}
            onGestureStart={() => api().beginGesture()}
            onGestureEnd={() => api().endGesture('Edit UV position')}
            onValueChange={(value, axis) => api().updateUv(axis, String(value[axis]), false)}
          />
          <Show when={perFace()}>
            <Show
              when={api().currentFaceUv()}
              fallback={
                <div class="flex items-center justify-between gap-2 py-1 text-2xs text-[var(--salp-text-muted)]">
                  This face is hidden.
                  <Button
                    size="xs"
                    variant="soft"
                    icon="eye"
                    disabled={locked()}
                    onClick={() => api().showFaces()}
                  >
                    Show face
                  </Button>
                </div>
              }
            >
              <VectorField
                layout="row"
                label="Size"
                axes={['U', 'V']}
                value={api().currentUvSize()}
                disabled={locked()}
                onGestureStart={() => api().beginGesture()}
                onGestureEnd={() => api().endGesture('Edit UV size')}
                onValueChange={(value, axis) => api().updateUv(axis, String(value[axis]), true)}
              />
              {/* Entities draw every face with their one material; only blocks read this. */}
              <Show when={props.materials?.() || api().selectedRect()?.material}>
                <PropertyRow label="Material">
                  <Select
                    ariaLabel="Material instance"
                    size="xs"
                    class="w-full font-mono"
                    disabled={locked() || !drawn()}
                    value={api().selectedRect()?.material ?? NO_MATERIAL}
                    options={materialOptions()}
                    onValueChange={value =>
                      value && api().updateFaceMaterial(value === NO_MATERIAL ? '' : value)
                    }
                  />
                </PropertyRow>
              </Show>
            </Show>
          </Show>
          <label class="flex items-start gap-2 pt-2 text-2xs">
            <Switch
              ariaLabel="Box UV"
              size="sm"
              checked={!perFace()}
              disabled={locked()}
              onCheckedChange={on => api().setUvMode(on ? 'box' : 'face')}
            />
            <span class="flex flex-col">
              <span>Box UV</span>
              <span class="text-3xs text-[var(--salp-text-muted)]">
                {perFace()
                  ? 'Each face is placed on its own.'
                  : 'The cube is laid out in one piece.'}
              </span>
            </span>
          </label>
        </InspectorSection>
      </Show>
    </div>
  )
}
