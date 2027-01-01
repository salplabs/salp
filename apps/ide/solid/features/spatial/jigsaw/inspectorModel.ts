import { createEffect } from 'solid-js'
import type { JigsawEditor } from '../../../../app/features/structure/jigsaw/createJigsawEditor'
import type { JigsawGraphElement } from '@salplabs/ide-runtime/protocol'
import {
  selectionKey,
  shortIdentifier,
  structureLocation,
  templateLabel,
  type ConnectorCheck,
  type JigsawSelection
} from '../../../../app/features/structure/jigsaw/jigsawModel'
import { toIdentifier } from '../../../../app/features/structure/jigsaw/jigsawSetup'

export type InspectorProps = {
  editor: JigsawEditor
  onOpen(path: string): void
  /** Identifiers of the blocks this project can use. */
  blocks?(): readonly string[]
}
export function poolItems(editor: JigsawEditor) {
  const model = editor.model()
  return [
    ...new Set([
      ...(model?.graph.pools ?? []).map(pool => pool.identifier),
      ...Object.keys(model?.activeStructure?.poolAliases ?? {})
    ])
  ].map(value => ({
    // The pack's own namespace says nothing, and pushes the name out of a narrow field.
    label: value.startsWith(`${editor.namespace()}:`) ? shortIdentifier(value) : value,
    value
  }))
}
/** A typed connector name with its namespace; one the pack already uses is kept as it is. */
export function connectorName(editor: JigsawEditor, text: string) {
  return editor.model()?.hasConnectorName(text) ? text : toIdentifier(text, editor.namespace())
}
export function templateItems(editor: JigsawEditor) {
  const model = editor.model()
  return (model?.graph.templates ?? []).map(template => ({
    label: structureLocation(template.path, model!.behaviorPackRoot),
    value: template.path,
    description: `${template.size.join('×')} · ${template.connectors.length} connectors`
  }))
}
export function selectedPool(editor: JigsawEditor) {
  const selection = editor.selection[0]()
  const identifier =
    selection?.kind === 'pool'
      ? selection.identifier
      : selection?.kind === 'element'
        ? selection.pool
        : null
  return identifier ? editor.model()?.pools.get(identifier) : undefined
}
export function selectedElement(editor: JigsawEditor) {
  const selection = editor.selection[0]()
  return selection?.kind === 'element'
    ? selectedPool(editor)?.elements.find(element => element.index === selection.index)
    : undefined
}
export function selectedTemplate(editor: JigsawEditor) {
  const path = editor.selectionTemplate(editor.selection[0]())
  return path ? editor.model()?.templates.get(path) : undefined
}
export function selectedConnector(editor: JigsawEditor) {
  const selection = editor.selection[0]()
  return selection?.kind === 'connector'
    ? editor.findConnector(selection.template, selection.position)
    : undefined
}
export function selectedSet(editor: JigsawEditor) {
  const selection = editor.selection[0]()
  return selection?.kind === 'set'
    ? editor.model()?.graph.structureSets.find(set => set.path === selection.path)
    : undefined
}
export function selectionExists(editor: JigsawEditor, selection: JigsawSelection | null) {
  if (!selection) return false
  switch (selection.kind) {
    case 'structure':
      return editor.structure()?.path === selection.path
    case 'set':
      return !!selectedSet(editor)
    case 'pool':
      return !!editor.model()?.pools.has(selection.identifier)
    case 'element':
      return !!selectedElement(editor)
    case 'template':
      return !!editor.model()?.templates.has(selection.path)
    case 'connector':
      return !!selectedConnector(editor)
  }
}
/**
 * Like in the other studios, the inspector is never on nothing: it goes back to the opened
 * file when the selection is cleared or gone, for example after undoing its creation.
 */
export function keepSelection(editor: JigsawEditor) {
  /** The selection the graph last had. One it never had may still be loading. */
  let seen: string | null = null
  createEffect(
    () => {
      if (!editor.model() || editor.undefinedKind()) return null
      const selection = editor.selection[0](),
        structure = editor.structure(),
        set = editor.structureSet()
      const root: JigsawSelection | undefined = set
        ? { kind: 'set', path: set.path }
        : structure && { kind: 'structure', path: structure.path }
      return { key: selectionKey(selection), exists: selectionExists(editor, selection), root }
    },
    current => {
      if (current?.exists) seen = current.key
      else if (current?.root && (!current.key || current.key === seen)) {
        seen = null
        editor.select(current.root)
      }
    }
  )
}
/** What the inspector is on: its panel's title, and the file behind it. */
type InspectorIdentity = {
  icon: string
  title: string
  subtitle: string
  hint: string
  source: string | null
}
export function inspectorIdentity(editor: JigsawEditor): InspectorIdentity | null {
  const selection = editor.selection[0]()
  if (!selection || !selectionExists(editor, selection)) return null
  switch (selection.kind) {
    case 'structure':
    case 'set': {
      const { identifier } = selection.kind === 'set' ? selectedSet(editor)! : editor.structure()!
      return {
        icon: selection.kind === 'set' ? 'map' : 'puzzle',
        title: shortIdentifier(identifier),
        subtitle: selection.kind === 'set' ? 'Structure set' : 'Jigsaw structure',
        hint: `${identifier}\n${selection.path}`,
        source: selection.path
      }
    }
    case 'pool': {
      const pool = selectedPool(editor)!
      const usage = editor.model()?.poolUsage(pool.identifier),
        connectors = usage?.connectors ?? 0,
        roles = [
          ...(usage?.structures.length ? ['start'] : []),
          ...(usage?.fallbackOf.length ? ['fallback'] : [])
        ]
      return {
        icon: 'boxes',
        title: shortIdentifier(pool.identifier),
        subtitle: [
          'Pool',
          ...roles,
          ...(connectors || !roles.length
            ? [`${connectors} connector${connectors === 1 ? '' : 's'} lead here`]
            : [])
        ].join(' · '),
        hint: `${pool.identifier}\n${pool.path}`,
        source: pool.path
      }
    }
    case 'element':
    case 'template': {
      const element = selectedElement(editor),
        template = selectedTemplate(editor),
        path = editor.selectionTemplate(selection)
      return {
        icon: element ? elementIcon(element) : 'box',
        title: element ? elementLabel(element) : templateLabel(path),
        subtitle: template
          ? `Piece · ${template.size.join(' × ')} blocks`
          : element?.kind === 'empty'
            ? 'Ends the arm here'
            : 'Piece',
        hint: path ?? '',
        source: selectedPool(editor)?.path ?? null
      }
    }
    case 'connector': {
      const { data, facing } = selectedConnector(editor)!
      return {
        icon: 'plug',
        title: data.name ? shortIdentifier(data.name) : 'Unnamed connector',
        subtitle: `Connector · faces ${facing} · ${templateLabel(selection.template)}`,
        hint: `${data.name}\n${selection.template}`,
        source: null
      }
    }
  }
}
export function elementLabel(element: JigsawGraphElement) {
  return element.kind === 'empty'
    ? 'Nothing (stop here)'
    : element.kind === 'feature'
      ? (element.feature ?? 'Feature')
      : templateLabel(element.structurePath)
}
export const elementIcon = (element: JigsawGraphElement) =>
  element.kind === 'empty' ? 'circle-slash' : element.kind === 'feature' ? 'trees' : 'box'
export function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
export function jsonField(raw: unknown, root: string, ...path: string[]): unknown {
  let value = objectValue(raw)?.[root]
  for (const key of path) value = objectValue(value)?.[key]
  return value
}
export function numberValue(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
export function checkMessage(check?: ConnectorCheck | null): {
  tone: 'success' | 'warning' | 'danger' | 'default'
  text: string
} {
  switch (check?.status) {
    case 'ok':
      return {
        tone: 'success',
        text: `Can connect to ${check.matches} connector${check.matches === 1 ? '' : 's'} in the target pool.`
      }
    case 'unset':
      return {
        tone: 'warning',
        text: 'Not set up yet. Choose what attaches here, or name it so other pieces can.'
      }
    case 'receiver':
      return {
        tone: 'default',
        text: 'Receives pieces only. Other pieces attach here when they target this name.'
      }
    case 'missing-pool':
      return { tone: 'danger', text: `Pool ${check.pool} does not exist.` }
    case 'empty-pool':
      return { tone: 'warning', text: `Pool ${check.pool} has no pieces yet.` }
    case 'no-match':
      return {
        tone: 'danger',
        text: check.target
          ? `No piece in ${check.pool} has a connector named ${check.target}.`
          : 'Choose the connector name to attach to.'
      }
    default:
      return { tone: 'default', text: '' }
  }
}
/** Which sections are open; shared by everything the inspector shows. */
export type InspectorSections = {
  open(label: string): boolean | undefined
  setOpen(label: string, open: boolean): void
}
export type InspectorScope = InspectorProps & {
  sections: InspectorSections
  isCurrent(): boolean
  write(work: () => unknown): void
}
