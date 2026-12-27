import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  isJsonObject,
  jsoncNodeValue,
  jsoncValueKind,
  removeJsoncNode,
  removeJsoncProperty,
  renameJsoncProperty,
  replaceJsoncValue,
  escapePointerSegment,
  lastPointerSegmentOf,
  parentPointerOf,
  isPointerWithin
} from '@salpland/json-source'

/** Move a component property into an explicit Flow group in one source edit. */
export function reparentFlowComponent(
  source: string,
  componentPointer: string,
  targetGroupPointer: string,
  targetIsRoot: boolean,
  rootPointer: string,
  name: string,
  value: unknown
): { source: string; pointer: string } | null {
  if (jsoncValueKind(source, `${targetGroupPointer}/${escapePointerSegment(name)}`) !== null)
    return null
  const removed =
    removeJsoncProperty(source, componentPointer) ?? removeJsoncNode(source, componentPointer)
  if (!removed) return null
  const moved =
    appendJsoncObjectProperty(removed, targetGroupPointer, name, value) ??
    (targetIsRoot
      ? appendJsoncObjectProperty(removed, rootPointer, 'components', { [name]: value })
      : null)
  if (!moved) return null
  const targetPointer = targetIsRoot
    ? `${rootPointer}/components/${escapePointerSegment(name)}`
    : `${targetGroupPointer}/${escapePointerSegment(name)}`
  return { source: moved, pointer: targetPointer }
}

export function componentNameFromPointer(pointer: string): string {
  return lastPointerSegmentOf(pointer)
}

/** Rename an event and every graph-known incoming trigger in one JSONC edit. */
export function renameFlowEvent(
  source: string,
  eventPointer: string,
  nextName: string,
  responsePointers: readonly string[]
): string | null {
  const name = nextName.trim()
  const previousName = lastPointerSegmentOf(eventPointer)
  if (
    !name ||
    name === previousName ||
    jsoncValueKind(source, `${parentPointerOf(eventPointer)}/${escapePointerSegment(name)}`) !==
      null
  )
    return null
  let next = source
  for (const pointer of new Set(responsePointers)) {
    const value = jsoncNodeValue(next, pointer)
    const target =
      value === previousName
        ? pointer
        : value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            (value as Record<string, unknown>).event === previousName
          ? `${pointer}/event`
          : null
    if (!target) continue
    const replaced = replaceJsoncValue(next, target, name)
    if (!replaced) return null
    next = replaced
  }
  return renameJsoncProperty(next, eventPointer, name)
}

function groupReferencePointers(value: unknown, pointer: string, name: string): string[] {
  if (typeof value === 'string') return value === name ? [pointer] : []
  if (Array.isArray(value))
    return value.flatMap((entry, index) =>
      groupReferencePointers(entry, `${pointer}/${index}`, name)
    )
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  return ['component_groups', 'groups'].flatMap(key =>
    groupReferencePointers(record[key], `${pointer}/${key}`, name)
  )
}

/** Keep add/remove connections intact while renaming a component group. */
export function renameFlowComponentGroup(
  source: string,
  groupPointer: string,
  nextName: string,
  responsePointers: readonly string[]
): string | null {
  const name = nextName.trim()
  const previousName = lastPointerSegmentOf(groupPointer)
  if (
    !name ||
    name === previousName ||
    jsoncValueKind(source, `${parentPointerOf(groupPointer)}/${escapePointerSegment(name)}`) !==
      null
  )
    return null
  const references = new Set(
    responsePointers.flatMap(pointer =>
      groupReferencePointers(jsoncNodeValue(source, pointer), pointer, previousName)
    )
  )
  let next = source
  for (const pointer of references) {
    const replaced = replaceJsoncValue(next, pointer, name)
    if (!replaced) return null
    next = replaced
  }
  return renameJsoncProperty(next, groupPointer, name)
}

/** Add one named entity event without reserializing the surrounding JSONC. */
export function appendFlowEvent(
  source: string,
  rootPointer: string,
  eventName: string,
  value: unknown = {}
): string | null {
  const name = eventName.trim()
  if (!name) return null
  const kind = jsoncValueKind(source, `${rootPointer}/events`)
  if (kind !== null && kind !== 'object') return null
  const eventPointer = `${rootPointer}/events/${escapePointerSegment(name)}`
  if (jsoncValueKind(source, eventPointer) !== null) return null
  return (
    appendJsoncObjectProperty(source, `${rootPointer}/events`, name, value) ??
    appendJsoncObjectProperty(source, rootPointer, 'events', { [name]: value }) ??
    (rootPointer === '' ? appendJsoncRootProperty(source, 'events', { [name]: value }) : null)
  )
}

/** Add one named component group to an event's standard Bedrock add response. */
export function appendFlowEventGroupReference(
  source: string,
  eventPointer: string,
  groupName: string,
  responseKey: 'add' | 'remove' = 'add'
): string | null {
  const name = groupName.trim()
  if (!name) return null
  const responsePointer = `${eventPointer}/${responseKey}`
  const responseKind = jsoncValueKind(source, responsePointer)
  if (responseKind === 'array') return appendJsoncArrayItem(source, responsePointer, name)
  if (responseKind === 'object') {
    const groupsPointer = `${responsePointer}/component_groups`
    if (jsoncValueKind(source, groupsPointer) === 'array')
      return appendJsoncArrayItem(source, groupsPointer, name)
    if (jsoncValueKind(source, groupsPointer) === null)
      return appendJsoncObjectProperty(source, responsePointer, 'component_groups', [name])
    return null
  }
  if (responseKind === null)
    return appendJsoncObjectProperty(source, eventPointer, responseKey, {
      component_groups: [name]
    })
  return null
}

/** Add a standard event response scaffold or append an item to an existing response array. */
export function appendFlowEventResponse(
  source: string,
  eventPointer: string,
  key: string,
  value: unknown
): string | null {
  const responsePointer = `${eventPointer}/${escapePointerSegment(key)}`
  const kind = jsoncValueKind(source, responsePointer)
  if (kind === 'array') return appendJsoncArrayItem(source, responsePointer, value)
  if (kind === null) return appendJsoncObjectProperty(source, eventPointer, key, value)
  return null
}

/** Append an editable response step to a sequence or randomize array. */
export function appendFlowEventResponseStep(
  source: string,
  responsePointer: string,
  value: unknown = {}
): string | null {
  return appendJsoncArrayItem(source, responsePointer, value)
}

/** Materialize an unattached schema response at a graph response input. */
export function appendFlowResponseToTarget(
  source: string,
  targetPointer: string,
  targetKind: 'event' | 'sequence' | 'randomize',
  responseName: string,
  value: unknown,
  eventName?: string
): string | null {
  // A Trigger draft is intentionally created with an empty event so it can
  // also be placed into a sequence/randomize response. When it is connected
  // directly to an entity event, materialize the target in the same edit;
  // otherwise the graph looks connected while Bedrock receives an invalid
  // empty trigger target.
  const responseValue =
    targetKind === 'event' &&
    responseName === 'trigger' &&
    eventName?.trim() &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
      ? { ...(value as Record<string, unknown>), event: eventName.trim() }
      : value
  return targetKind === 'event'
    ? appendFlowEventResponse(source, targetPointer, responseName, responseValue)
    : appendFlowEventResponseStep(source, targetPointer, { [responseName]: responseValue })
}

type DetachedFlowResponse = {
  source: string
  pointer: string
  name: string
  value: unknown
}

/** Remove one response property while preserving sibling response steps. */
export function detachFlowResponse(
  source: string,
  responsePointer: string
): DetachedFlowResponse | null {
  const value = jsoncNodeValue(source, responsePointer)
  if (value === undefined) return null
  const removed =
    removeJsoncProperty(source, responsePointer) ?? removeJsoncNode(source, responsePointer)
  if (!removed) return null

  // Sequence/randomize items are objects containing one or more responses.
  // Remove an empty item after detaching its final response, but leave sibling
  // actions in the item untouched.
  const parentPointer = parentPointerOf(responsePointer)
  const parent = jsoncNodeValue(removed, parentPointer)
  const nextSource =
    jsoncValueKind(removed, parentPointerOf(parentPointer)) === 'array' &&
    isJsonObject(parent) &&
    Object.keys(parent).every(key => key === 'weight')
      ? (removeJsoncNode(removed, parentPointer) ?? removed)
      : removed
  return {
    source: nextSource,
    pointer: responsePointer,
    name: lastPointerSegmentOf(responsePointer),
    value
  }
}

/** Connect a schema-backed component event response to an entity event. */
export function connectFlowEventResponse(
  source: string,
  responsePointer: string,
  eventName: string
): string | null {
  const name = eventName.trim()
  if (!name) return null
  const kind = jsoncValueKind(source, responsePointer)
  if (kind === 'string') return replaceJsoncValue(source, responsePointer, name)
  if (kind === 'object') {
    const eventPointer = `${responsePointer}/event`
    if (jsoncValueKind(source, eventPointer) !== null)
      return replaceJsoncValue(source, eventPointer, name)
    return appendJsoncObjectProperty(source, responsePointer, 'event', name)
  }
  return null
}

/** Clear an event/trigger response while retaining its schema-defined shape. */
export function disconnectFlowEventResponse(
  source: string,
  responsePointer: string
): string | null {
  const kind = jsoncValueKind(source, responsePointer)
  if (kind === 'string') return replaceJsoncValue(source, responsePointer, '')
  if (kind === 'object')
    return (
      removeJsoncProperty(source, `${responsePointer}/event`) ??
      removeJsoncNode(source, `${responsePointer}/event`)
    )
  return null
}

/** Connect an event/sequence/randomize group port to a named component group. */
export function connectFlowGroupResponse(
  source: string,
  pointer: string,
  operation: 'add' | 'remove',
  groupName: string,
  container: 'event' | 'sequence' | 'randomize'
): string | null {
  const name = groupName.trim()
  if (!name) return null
  if (container === 'event') return appendFlowEventGroupReference(source, pointer, name, operation)
  if (jsoncValueKind(source, pointer) !== 'array') return null
  return appendJsoncArrayItem(source, pointer, { [operation]: { component_groups: [name] } })
}

/** Remove one named group reference while preserving the response container. */
export function removeFlowGroupReference(
  source: string,
  responsePointer: string,
  groupName: string
): string | null {
  const response = jsoncNodeValue(source, responsePointer)
  const key = isJsonObject(response)
    ? ['component_groups', 'groups'].find(key => {
        const groups = response[key]
        return Array.isArray(groups) ? groups.includes(groupName) : groups === groupName
      })
    : undefined
  const groups = key && isJsonObject(response) ? response[key] : response
  const pointer = key ? `${responsePointer}/${key}` : responsePointer
  if (Array.isArray(groups)) {
    const index = groups.indexOf(groupName)
    if (index < 0) return null
    if (groups.length > 1) return removeJsoncNode(source, `${pointer}/${index}`)
  } else if (groups !== groupName) return null
  if (key && isJsonObject(response) && Object.keys(response).length > 1)
    return removeJsoncNode(source, pointer)
  return detachFlowResponse(source, responsePointer)?.source ?? null
}

/** Change an existing add/remove group connection in place. */
export function changeFlowGroupReferenceOperation(
  source: string,
  responsePointer: string,
  groupName: string,
  operation: 'add' | 'remove'
): string | null {
  const currentOperation = lastPointerSegmentOf(responsePointer)
  if (currentOperation !== 'add' && currentOperation !== 'remove') return null
  if (currentOperation === operation) return source
  const parentPointer = responsePointer.slice(0, responsePointer.lastIndexOf('/')) || ''
  // Keep the step alive while removing its old action, so its array index
  // and randomize weight still belong to the replacement operation.
  const added = appendFlowEventGroupReference(source, parentPointer, groupName, operation)
  return added ? removeFlowGroupReference(added, responsePointer, groupName) : null
}

/** Edit branch weight without replacing its responses or JSONC comments. */
export function setFlowEdgeWeight(
  source: string,
  stepPointer: string,
  weight: number
): string | null {
  if (!Number.isFinite(weight) || weight < 0 || jsoncValueKind(source, stepPointer) !== 'object')
    return null
  const pointer = `${stepPointer}/weight`
  return jsoncValueKind(source, pointer) === null
    ? appendJsoncObjectProperty(source, stepPointer, 'weight', weight)
    : replaceJsoncValue(source, pointer, weight)
}

/** Place an existing response at another hub, preserving its original branch. */
export function copyFlowResponseToTarget(
  source: string,
  responsePointer: string,
  targetPointer: string,
  targetKind: 'event' | 'sequence' | 'randomize'
): string | null {
  // Connecting a container to itself or a descendant would recursively grow it.
  if (isPointerWithin(targetPointer, responsePointer)) return null
  const value = jsoncNodeValue(source, responsePointer)
  if (value === undefined) return null
  if (parentPointerOf(responsePointer) === targetPointer) return null
  return appendFlowResponseToTarget(
    source,
    targetPointer,
    targetKind,
    lastPointerSegmentOf(responsePointer),
    value
  )
}

/** Attach a filter to its exact owner field without overwriting existing logic. */
export function appendFlowFilter(source: string, pointer: string, value: unknown): string | null {
  if (jsoncValueKind(source, pointer) === 'array')
    return appendJsoncArrayItem(source, pointer, value)
  if (jsoncValueKind(source, pointer) !== null) return null
  return appendJsoncObjectProperty(
    source,
    parentPointerOf(pointer),
    lastPointerSegmentOf(pointer),
    value
  )
}

/** Insert a condition into an event response while preserving its target. */
export function appendFlowEventFilter(
  source: string,
  responsePointer: string,
  filterPointer: string,
  value: unknown
): string | null {
  if (jsoncValueKind(source, filterPointer) !== null) return null
  const response = jsoncNodeValue(source, responsePointer)
  if (typeof response === 'string' && filterPointer === `${responsePointer}/filters`) {
    return replaceJsoncValue(source, responsePointer, { event: response, filters: value })
  }
  return appendFlowFilter(source, filterPointer, value)
}
