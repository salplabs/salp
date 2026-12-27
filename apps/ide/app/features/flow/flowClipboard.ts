import type { FlowGroup, FlowNode, FlowNodeKind } from '@salpland/editor-flow'
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  jsoncNodeValue,
  jsoncValueKind,
  uniqueJsoncObjectKey,
  escapePointerSegment,
  lastPointerSegmentOf
} from '@salpland/json-source'

type FlowClipboardPayload = {
  format: 'salp-flow'
  kind: 'node' | 'group'
  nodeKind: FlowNodeKind
  name: string
  value: unknown
}

type FlowPasteTarget =
  | { kind: 'root' }
  | { kind: 'group'; pointer: string }
  | { kind: 'event'; pointer: string }
  | { kind: 'sequence' | 'randomize'; pointer: string }

type FlowPasteResult = {
  source: string
  pointer: string
  name: string
}

let clipboard: FlowClipboardPayload | null = null

function cloneValue(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function pointerName(pointer: string, fallback: string): string {
  return lastPointerSegmentOf(pointer) || fallback
}

export function createFlowClipboardPayload(
  node: Pick<FlowNode, 'kind' | 'summary' | 'label' | 'value'>
): FlowClipboardPayload | null {
  if (!['component', 'event', 'response'].includes(node.kind)) return null
  return {
    format: 'salp-flow',
    kind: 'node',
    nodeKind: node.kind,
    name: node.summary ?? node.label,
    value: cloneValue(node.value)
  }
}

export function createFlowGroupClipboardPayload(
  group: FlowGroup,
  value: unknown
): FlowClipboardPayload | null {
  if (group.visualOnly || group.label === 'Root components' || !group.pointer) return null
  return {
    format: 'salp-flow',
    kind: 'group',
    nodeKind: 'group',
    name: pointerName(group.pointer, group.label),
    value: cloneValue(value)
  }
}

export function setFlowClipboard(payload: FlowClipboardPayload | null): void {
  clipboard = payload ? { ...payload, value: cloneValue(payload.value) } : null
}

export function getFlowClipboard(): FlowClipboardPayload | null {
  return clipboard ? { ...clipboard, value: cloneValue(clipboard.value) } : null
}

function appendNamedProperty(
  source: string,
  container: string,
  fallbackParent: string,
  propertyName: string,
  value: unknown,
  propertyNameFallback: string
): { source: string; pointer: string; name: string } | null {
  const kind = jsoncValueKind(source, container)
  if (kind !== null && kind !== 'object') return null
  const name = uniqueJsoncObjectKey(source, container, propertyName)
  const next =
    appendJsoncObjectProperty(source, container, name, value) ??
    (propertyNameFallback
      ? (appendJsoncObjectProperty(source, fallbackParent, propertyNameFallback, {
          [name]: value
        }) ??
        (fallbackParent === ''
          ? appendJsoncRootProperty(source, propertyNameFallback, { [name]: value })
          : null))
      : null)
  return next ? { source: next, pointer: `${container}/${escapePointerSegment(name)}`, name } : null
}

export function pasteFlowClipboard(
  source: string,
  rootPointer: string,
  payload: FlowClipboardPayload,
  target: FlowPasteTarget = { kind: 'root' }
): FlowPasteResult | null {
  if (payload.format !== 'salp-flow' || payload.value === undefined) return null
  if (payload.kind === 'group') {
    const container = `${rootPointer}/component_groups`
    return appendNamedProperty(
      source,
      container,
      rootPointer,
      payload.name,
      payload.value,
      'component_groups'
    )
  }

  if (payload.nodeKind === 'component') {
    const container = target.kind === 'group' ? target.pointer : `${rootPointer}/components`
    const containerKind = jsoncValueKind(source, container)
    // Component identifiers are schema keys, not user-defined names. Inventing
    // a `_copy` suffix silently creates a component Bedrock cannot recognize.
    if (
      !payload.name.trim() ||
      jsoncValueKind(source, `${container}/${escapePointerSegment(payload.name)}`) !== null
    )
      return null
    if (target.kind === 'group' && containerKind !== 'object') return null
    if (containerKind !== null && containerKind !== 'object') return null
    const next =
      containerKind === 'object'
        ? appendJsoncObjectProperty(source, container, payload.name, payload.value)
        : (appendJsoncObjectProperty(source, rootPointer, 'components', {
            [payload.name]: payload.value
          }) ??
          (rootPointer === ''
            ? appendJsoncRootProperty(source, 'components', { [payload.name]: payload.value })
            : null))
    return next
      ? {
          source: next,
          pointer: `${container}/${escapePointerSegment(payload.name)}`,
          name: payload.name
        }
      : null
  }

  if (payload.nodeKind === 'event') {
    const container = `${rootPointer}/events`
    return appendNamedProperty(
      source,
      container,
      rootPointer,
      payload.name,
      payload.value,
      'events'
    )
  }

  if (payload.nodeKind !== 'response') return null
  if (target.kind === 'event') {
    const responsePointer = `${target.pointer}/${escapePointerSegment(payload.name)}`
    const existingKind = jsoncValueKind(source, responsePointer)
    if (existingKind === 'array') {
      const next = appendJsoncArrayItem(source, responsePointer, payload.value)
      if (!next) return null
      const values = jsoncNodeValue(next, responsePointer)
      const index = Array.isArray(values) ? values.length - 1 : -1
      return index >= 0
        ? { source: next, pointer: `${responsePointer}/${index}`, name: payload.name }
        : null
    }
    if (existingKind !== null) return null
    const next = appendJsoncObjectProperty(source, target.pointer, payload.name, payload.value)
    return next ? { source: next, pointer: responsePointer, name: payload.name } : null
  }
  if (target.kind === 'sequence' || target.kind === 'randomize') {
    if (jsoncValueKind(source, target.pointer) !== 'array') return null
    const next = appendJsoncArrayItem(source, target.pointer, { [payload.name]: payload.value })
    if (!next) return null
    const array = jsoncNodeValue(next, target.pointer)
    const index = Array.isArray(array) ? array.length - 1 : -1
    return index >= 0
      ? {
          source: next,
          pointer: `${target.pointer}/${index}/${escapePointerSegment(payload.name)}`,
          name: payload.name
        }
      : null
  }
  return null
}
