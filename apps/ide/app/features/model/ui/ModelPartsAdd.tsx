import { createSignal } from 'solid-js'
import { Menu, ToolbarButton, type MenuItem } from '@salplabs/ui'
import type { StudioFocus } from '../modelPanels'
import type { NewPartKind } from '../modelSetup'
import type { SetupCardState } from './ModelSetup'
import { createPartActions } from './partActions'
import { entityDescription } from './entityParts'
import { type PartsSelection } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** Add a bone, cube, locator, clip or a ready-made controller. */
export function ModelPartsAdd(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  setup?: SetupCardState
}) {
  const exposed = () => props.preview.exposed
  const setFocus = (next: StudioFocus) => props.api.setStudioFocus(next)
  const description = () => entityDescription(props.preview)
  const parts = createPartActions(props)
  const [adding, setAdding] = createSignal(false)
  const partMenu = (kind: NewPartKind, label: string, iconName: string): MenuItem => ({
    id: `part-${kind}`,
    label,
    iconName,
    children: [parts.partItems(kind)]
  })
  const addItems = (): (readonly MenuItem[])[] => [
    [
      {
        id: 'bone',
        label: 'Bone',
        iconName: 'bone',
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addBone(false)
        }
      },
      {
        id: 'cube',
        label: 'Cube',
        iconName: 'box',
        disabled: !props.api.currentBone(),
        description: props.api.currentBone() ? undefined : 'Pick a bone first',
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addCube()
        }
      },
      {
        id: 'locator',
        label: 'Locator',
        iconName: 'crosshair',
        disabled: !props.api.currentBone(),
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addLocator()
        }
      }
    ],
    [
      ...(!description() && !exposed().blockDocument() && exposed().canWriteProject()
        ? [
            {
              id: 'entity',
              label: 'Entity, attachable or block…',
              iconName: 'rabbit',
              onSelect: () => props.setup?.setCard('entity')
            }
          ]
        : []),
      ...parts.clipItems()
    ],
    ...(parts.canEdit()
      ? [
          [
            {
              id: 'material',
              label: 'Material',
              iconName: 'palette',
              onSelect: parts.addMaterial
            },
            ...(['particle', 'sound'] as const).map(kind => ({
              id: kind,
              label: kind === 'particle' ? 'Particle effect' : 'Sound effect',
              iconName: kind === 'particle' ? 'sparkles' : 'volume-2',
              onSelect: () => parts.addEffect(kind)
            }))
          ],
          [
            partMenu('animation', 'Animation', 'film'),
            partMenu('animationController', 'Animation controller', 'workflow'),
            partMenu('renderController', 'Render controller', 'layers')
          ]
        ]
      : [])
  ]

  return (
    <Menu
      ariaLabel="Add to the model"
      open={adding()}
      onOpenChange={setAdding}
      groups={addItems()}
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          label="Add to the model"
          tooltip="Add"
          icon="plus"
          size="xs"
        />
      )}
    />
  )
}
