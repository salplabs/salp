import { createMemo, createSignal, onSettled, Show } from 'solid-js'
import {
  buildOutlinerRows,
  type OutlinerElementRef,
  type OutlinerRow
} from '@salpland/editor-model'
import {
  IconButton,
  Input,
  Select,
  SidebarInlineInput,
  startDragCopy,
  TreeContextMenu,
  TreeRow,
  VirtualTree,
  type MenuItem,
  type VirtualTreeHandle
} from '@salpland/ui'
import type { ModelController } from './useModelRuntime'

const reference = (row: OutlinerRow): OutlinerElementRef =>
  row.kind === 'bone'
    ? { kind: 'bone', bone: row.bone.name }
    : row.kind === 'cube'
      ? { kind: 'cube', bone: row.bone.name, index: row.cubeIndex }
      : { kind: 'locator', bone: row.bone.name, name: row.name }
const label = (row: OutlinerRow) =>
  row.kind === 'bone' ? row.bone.name : row.kind === 'cube' ? `Cube ${row.cubeIndex + 1}` : row.name
export function ModelOutliner(props: { api: ModelController }) {
  const model = () => props.api.outlinerModel()
  const actions = () => model().actions
  const [filter, setFilter] = createSignal(''),
    [focused, setFocused] = createSignal<string | null>(null)
  const [renaming, setRenaming] = createSignal<OutlinerRow | null>(null),
    [name, setName] = createSignal('')
  const [target, setTarget] = createSignal<OutlinerRow | null>(null)
  let tree: VirtualTreeHandle<OutlinerRow> | undefined, input: HTMLInputElement | undefined
  const rows = createMemo(() =>
    buildOutlinerRows(model().bones, {
      isExpanded: bone => model().expandedBones[bone] === true,
      filter: filter()
    })
  )
  const keys = createMemo(() =>
    model().selectedLocatorName != null && model().selectedBoneName != null
      ? [`locator:${model().selectedBoneName}:${model().selectedLocatorName}`]
      : model().selectedCubes.length
        ? model().selectedCubes.map(cube => `cube:${cube.bone}:${cube.index}`)
        : model().selectedBoneGroup.map(bone => `bone:${bone}`)
  )
  const select = (selection: string[], primary: string | null) => {
    const byKey = new Map(rows().map(row => [row.key, row]))
    const refs = selection.flatMap(key => (byKey.has(key) ? [reference(byKey.get(key)!)] : []))
    const primaryRow =
      primary !== null && selection.includes(primary) ? byKey.get(primary) : undefined
    actions().setSelection(refs, primaryRow ? reference(primaryRow) : null)
  }
  const locked = (row: OutlinerRow) =>
    actions().isElementLocked(
      row.bone.name,
      row.kind === 'cube' ? row.cubeIndex : null,
      row.kind === 'locator' ? row.name : null
    )
  const rename = (row: OutlinerRow | null) => {
    if (!row || row.kind === 'cube' || locked(row)) return
    setName(label(row))
    setRenaming(row)
  }
  const menu = createMemo<MenuItem[][]>(() => [
    [
      {
        id: 'rename',
        label: 'Rename',
        iconName: 'pencil',
        disabled: !target() || target()?.kind === 'cube' || (!!target() && locked(target()!)),
        onSelect: () => rename(target())
      },
      { id: 'copy', label: 'Copy', iconName: 'copy', onSelect: () => actions().copy() },
      {
        id: 'cut',
        label: 'Cut',
        iconName: 'scissors',
        disabled: !target() || (!!target() && locked(target()!)),
        onSelect: () => actions().cut()
      },
      {
        id: 'paste',
        label: 'Paste',
        iconName: 'clipboard-paste',
        disabled: !model().canPaste,
        onSelect: () => actions().paste()
      },
      {
        id: 'duplicate',
        label: 'Duplicate',
        iconName: 'copy-plus',
        disabled: !target() || (!!target() && locked(target()!)),
        onSelect: () => actions().duplicate()
      }
    ],
    [
      { id: 'bone', label: 'Add bone', iconName: 'bone', onSelect: () => actions().addBone(false) },
      {
        id: 'child',
        label: 'Add child bone',
        iconName: 'bone',
        disabled: !target(),
        onSelect: () => actions().addBone(true)
      },
      {
        id: 'cube',
        label: 'Add cube',
        iconName: 'box',
        disabled: !model().selectedBoneName,
        onSelect: () => actions().addCube()
      },
      {
        id: 'locator',
        label: 'Add locator',
        iconName: 'crosshair',
        disabled: !model().selectedBoneName,
        onSelect: () => actions().addLocator()
      },
      {
        id: 'group',
        label: 'Group into new bone',
        iconName: 'group',
        disabled: !target(),
        onSelect: () => actions().groupSelection()
      }
    ],
    [
      {
        id: 'focus',
        label: 'Focus in viewport',
        iconName: 'scan',
        onSelect: () => actions().focusSelection()
      },
      {
        id: 'show',
        label: 'Show all bones',
        iconName: 'eye',
        onSelect: () => actions().showAllBones()
      },
      { id: 'expand', label: 'Expand all', onSelect: () => actions().setAllBonesExpanded(true) },
      {
        id: 'collapse',
        label: 'Collapse all',
        onSelect: () => actions().setAllBonesExpanded(false)
      },
      {
        id: 'delete',
        label: 'Delete',
        iconName: 'trash-2',
        tone: 'danger',
        disabled: !target() || (!!target() && locked(target()!)),
        onSelect: () => actions().deleteSelection()
      }
    ]
  ])
  const over = (x: number, y: number, drop: boolean) => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-outliner-key]')
    const row = el && rows().find(entry => entry.key === el.dataset.outlinerKey)
    const a = actions()
    if (!el || !row) return false
    const point = { clientX: x, clientY: y, el }
    if (row.kind === 'bone')
      (drop ? a.onBoneDrop : a.onBoneDragOver)(point, row.boneIndex, row.bone.name)
    else if (row.kind === 'cube')
      (drop ? a.onCubeDrop : a.onCubeDragOver)(point, row.bone.name, row.cubeIndex)
    else (drop ? a.onLocatorDrop : a.onLocatorDragOver)(point, row.bone.name, row.locatorIndex)
    return true
  }
  const dropTarget = (row: OutlinerRow) => {
    const hint = model().outlinerDropHint
    if (!hint) return false
    if (hint.kind === 'bone-append') return row.kind === 'bone' && row.bone.name === hint.bone
    if (hint.kind === 'bone') return row.kind === 'bone' && row.boneIndex === hint.index
    if (hint.kind === 'cube')
      return row.kind === 'cube' && row.bone.name === hint.bone && row.cubeIndex === hint.index
    return row.kind === 'locator' && row.bone.name === hint.bone && row.locatorIndex === hint.index
  }
  const startDrag = (event: PointerEvent, row: OutlinerRow) => {
    const source = event.currentTarget as HTMLElement
    if (event.button !== 0 || renaming() || (event.target as Element).closest('button')) return
    const ref = reference(row)
    const started = actions().startOutlinerDrag(
      ref.kind === 'bone'
        ? { kind: 'bone', name: ref.bone }
        : ref.kind === 'cube'
          ? { kind: 'cube', bone: ref.bone, index: ref.index }
          : { kind: 'locator', bone: ref.bone, name: ref.name }
    )
    if (!started) return
    startDragCopy(event, {
      source,
      onMove: ({ x, y }) => {
        if (over(x, y, false)) return model().outlinerDropHint !== null
        actions().clearOutlinerDropHint()
        return false
      },
      onDrop: ({ x, y }) => {
        over(x, y, true)
        actions().onOutlinerDragEnd()
      },
      onCancel: () => actions().onOutlinerDragEnd()
    })
  }
  onSettled(() => {
    props.api.outlinerTreeRef[1]({
      focusFilter: () => {
        input?.focus()
        input?.select()
      }
    })
    return () => {
      props.api.outlinerTreeRef[1](null)
    }
  })
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="space-y-1.5 p-2">
        <Show when={model().seedGroupedGeometries.length > 1}>
          <Select
            ariaLabel="Connected geometry"
            size="xs"
            value={model().selectedSeedGeometryId}
            options={model().seedGroupedGeometries.map(entry => ({
              value: entry.geometryId,
              label: entry.geometryId
            }))}
            onValueChange={value => {
              if (value) actions().switchSeedGeometry(value)
            }}
          />
        </Show>
        <Show when={(model().document?.geometries.length ?? 0) > 1}>
          <Select
            ariaLabel="Geometry"
            size="xs"
            value={String(model().selectedGeometryIndex)}
            options={(model().document?.geometries ?? []).map((entry, index) => ({
              value: String(index),
              label: entry.description.identifier ?? `Geometry ${index + 1}`
            }))}
            onValueChange={value => actions().selectGeometry(Number(value))}
          />
        </Show>
        <Input
          ariaLabel="Filter model outliner"
          value={filter()}
          onValueChange={setFilter}
          inputRef={element => {
            input = element
          }}
          size="xs"
          clearable
          placeholder="Filter bones, cubes, locators"
        />
      </div>
      <TreeContextMenu
        ariaLabel="Model element actions"
        groups={menu()}
        returnFocus={() => tree?.element}
      >
        <VirtualTree
          items={rows()}
          itemKey={row => row.key}
          label="Model outliner"
          multiselect
          focused={focused()}
          selection={keys()}
          onFocusedChange={setFocused}
          onSelectionChange={select}
          rowLevel={row => row.depth + 1}
          rowExpanded={row => (row.kind === 'bone' && row.hasChildren ? row.expanded : undefined)}
          ref={value => {
            tree = value
          }}
          onExpand={row => {
            if (row.kind === 'bone') actions().setBoneExpanded(row.bone.name, true)
          }}
          onCollapse={row => {
            if (row.kind === 'bone') actions().setBoneExpanded(row.bone.name, false)
          }}
          // Elements have nothing to open: Enter and double-click rename too.
          onOpen={(row, options) => {
            if (options.pinned) rename(row)
          }}
          onRename={rename}
          onContextMenu={(_event, row) => {
            setTarget(row)
            if (row && !keys().includes(row.key)) select([row.key], row.key)
          }}
          renderRow={context => (
            <TreeRow
              label={label(context.item)}
              depth={context.item.depth}
              icon={
                context.item.kind === 'bone'
                  ? 'bone'
                  : context.item.kind === 'cube'
                    ? 'box'
                    : 'crosshair'
              }
              selected={context.selected}
              focused={context.focused}
              data-outliner-key={context.item.key}
              dropTarget={dropTarget(context.item)}
              onPointerDown={event => startDrag(event, context.item)}
              directory={context.item.kind === 'bone' && context.item.hasChildren}
              expanded={context.item.kind === 'bone' && context.item.expanded}
              onClick={event => {
                if (
                  (event.target as Element).closest('[data-sidebar-twistie]') &&
                  context.item.kind === 'bone'
                ) {
                  event.stopPropagation()
                  actions().toggleBoneExpanded(context.item.bone.name)
                }
              }}
              dimmed={!actions().isBoneVisible(context.item.bone.name)}
              actions={
                <>
                  <Show when={context.item.kind === 'bone'}>
                    <IconButton
                      label="Toggle bone visibility"
                      icon={actions().isBoneVisible(context.item.bone.name) ? 'eye' : 'eye-off'}
                      size="xs"
                      variant="ghost"
                      onClick={() => actions().toggleBoneVisibility(context.item.bone.name)}
                    />
                  </Show>
                  <IconButton
                    label={locked(context.item) ? 'Unlock element' : 'Lock element'}
                    icon={locked(context.item) ? 'lock' : 'lock-open'}
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      actions().toggleElementLock(
                        context.item.bone.name,
                        context.item.kind === 'cube' ? context.item.cubeIndex : null,
                        context.item.kind === 'locator' ? context.item.name : null
                      )
                    }
                  />
                </>
              }
            >
              <Show
                when={renaming()?.key === context.item.key}
                fallback={<span class="truncate">{label(context.item)}</span>}
              >
                <SidebarInlineInput
                  label="Rename model element"
                  value={name()}
                  onValueChange={setName}
                  onCancel={() => setRenaming(null)}
                  onCommit={() => {
                    const row = renaming()
                    if (row) actions().rename(reference(row), name())
                    setRenaming(null)
                  }}
                />
              </Show>
            </TreeRow>
          )}
        />
      </TreeContextMenu>
    </div>
  )
}
