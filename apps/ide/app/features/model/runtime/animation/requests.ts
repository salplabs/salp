import {
  captureOwnedOperation,
  isOperationRetired,
  type CapturedOperation
} from '@salplabs/ide-core/workspace'
import { createEffect, createMemo, onCleanup } from '@solidjs/signals'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'

type RequestKind = 'effects' | 'viewer' | 'load' | 'preload'

/**
 * The running requests for animations. A new one replaces the one of its kind, and all of them
 * end when the studio shows another model.
 */
export function createAnimationRequests(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'modelResource'
    | 'activeGeometry'
    | 'activeAnimationPath'
    | 'connectedAnimationPaths'
    | 'setAnimateStatus'
    | 'emitState'
  >
) {
  const { props, modelResource, activeGeometry } = options
  const operations = new Map<RequestKind, CapturedOperation>()
  let disposed = false

  const geometryId = () => activeGeometry()?.description.identifier
  /** The model that the request is for. */
  function captureSource() {
    const { context, path } = props
    const resource = modelResource()
    const preferredGeometryId = geometryId() ?? props.seedIdentifier
    return {
      context,
      path,
      preferredGeometryId,
      extraPaths: [props.animationPath, options.activeAnimationPath()],
      existingPaths: [...options.connectedAnimationPaths()],
      isCurrent: () =>
        context === props.context &&
        path === props.path &&
        resource === modelResource() &&
        preferredGeometryId === (geometryId() ?? props.seedIdentifier)
    }
  }

  function invalidate(kind?: RequestKind) {
    for (const [key, operation] of operations) {
      if (kind && kind !== key && !(kind === 'viewer' && key === 'effects')) continue
      operation.cancel('superseded')
      operations.delete(key)
    }
  }

  function begin(
    kind: RequestKind,
    source: ReturnType<typeof captureSource>,
    isWanted: () => boolean = () => true
  ) {
    invalidate(kind)
    const isCurrent = () => !disposed && source.isCurrent() && isWanted()
    const operation =
      source.context?.captureOperation?.(isCurrent) ?? captureOwnedOperation({ isCurrent })
    operations.set(kind, operation)
    return operation
  }

  /** Runs a request, and shows its error unless it was replaced. */
  async function run(operation: CapturedOperation, read: () => Promise<void>) {
    try {
      await operation.run(read)
    } catch (cause) {
      if (isOperationRetired(cause) || !operation.isCurrent()) return
      options.setAnimateStatus(cause instanceof Error ? cause.message : String(cause))
      options.emitState()
    }
  }

  const identity = createMemo(
    () => [props.context, props.path, modelResource(), geometryId()] as const,
    { equals: (before, next) => before.every((value, index) => value === next[index]) }
  )
  createEffect(identity, () => invalidate(), { defer: true })
  onCleanup(() => {
    disposed = true
    for (const operation of operations.values()) operation.dispose()
    operations.clear()
  })

  return { captureSource, begin, run, invalidate, isDisposed: () => disposed }
}
export type AnimationRequests = ReturnType<typeof createAnimationRequests>
