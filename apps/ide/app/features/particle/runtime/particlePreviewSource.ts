import { parsePreviewChange } from '~/workbench/preview/documentFrames'
import type { AssetChange } from '@salplabs/asset-source'
import { inferParticleDuration } from '@salplabs/editor-particle'
import { valueOf } from '@salplabs/json-source/tape'
import {
  parseParticleDocument,
  type ParticleDocument,
  type ParticleTextureStatus
} from '@salplabs/particle-renderer/core'
import type { ParticleRuntime, TextureSource } from '@salplabs/particle-renderer'
import { viewAssetListener } from '~/workbench/preview/assetListener'
import { assetPathsMatch, resolvePreviewTextureSource } from '~/workbench/preview/assetStore'
import { missingTexture, type MissingAsset } from '~/workbench/preview/missingAssets'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import { createQuietRevision } from './quietRevision'

import { createEffect, createSignal, onCleanup, untrack, type Setter } from '@solidjs/signals'
import type { FeatureRuntime, PreviewBinding } from '~/workbench/studio/runtime/featureRuntime'
import type { ParticlePreviewPanelProps } from './particlePreviewContracts'

export function createParticlePreviewSource(
  props: Pick<ParticlePreviewPanelProps, 'path' | 'context'>,
  sharedDocument: FeatureRuntime['document'],
  runtimeSession: PreviewBinding<ParticleRuntime>,
  setPreviewDuration: Setter<number>,
  requestFrame: () => void,
  setError: Setter<string | null>
) {
  const runtime = runtimeSession.snapshot
  const [status, setStatus] = createSignal<string | null>(null)
  const [missing, setMissing] = createSignal<readonly MissingAsset[]>([])
  let texturePath: string | null = null
  let textureRevision = 0
  let appliedSourceText: string | null = null
  let appliedSourceRevision: number | string | undefined
  let assetChangeUnsubscribe: (() => void) | undefined
  const pendingAssetChanges = new Map<string, AssetChange>()

  function currentSourceText(): string | null {
    const source = sharedDocument()?.source.value
    return source?.trim() ? source : null
  }

  const assetListener = viewAssetListener(change => void onAssetChange(change))
  function bindTexturePath(path: string | null) {
    if (texturePath === path && assetChangeUnsubscribe) return
    assetChangeUnsubscribe?.()
    assetChangeUnsubscribe = undefined
    texturePath = path
    const context = props.context
    if (!context) return
    if (context.subscribeAssetChanges) {
      assetChangeUnsubscribe = context.subscribeAssetChanges(assetListener)
      return
    }
    if (context.assetStore) {
      const paths = [props.path, ...(path ? [path] : [])]
      assetChangeUnsubscribe = context.assetStore.subscribeAsset(paths, assetListener)
    }
  }

  function rememberRevision(revision: number | string | undefined) {
    if (typeof revision === 'number') textureRevision = Math.max(textureRevision, revision)
  }

  function nextRevision() {
    rememberRevision(props.context?.revision?.())
    return ++textureRevision
  }

  async function readParticleDocument(context: ParticlePreviewContext): Promise<ParticleDocument> {
    const open = sharedDocument()
    if (open?.document.text.length) {
      const source = valueOf(open.document, open.document)
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        throw new Error('Particle source must contain a JSON object.')
      }
      return { path: props.path, source: source as Record<string, unknown> }
    }
    if (context.assetStore) {
      const document = await context.assetStore.readAssetJson(props.path)
      return { path: props.path, source: document.source }
    }
    const text = currentSourceText() ?? (await context.readText(props.path))
    let source: unknown
    try {
      source = await context.parseJsonc(text)
    } catch {
      source = JSON.parse(text)
    }
    if (!source || typeof source !== 'object') {
      throw new Error('Particle source must contain a JSON object.')
    }
    return { path: props.path, source: source as Record<string, unknown> }
  }

  async function resolveTexture(
    context: ParticlePreviewContext,
    reference: string,
    sourcePath?: string
  ) {
    const preferredPath =
      texturePath && assetPathsMatch(reference, texturePath) ? texturePath : null
    return context.assetStore
      ? context.assetStore.resolveAssetReference(reference, sourcePath, preferredPath)
      : resolvePreviewTextureSource(context, reference, sourcePath, preferredPath)
  }

  /** Say what keeps the particles from their texture; both messages go once it loads. */
  function showTextureStatus(texture: ParticleTextureStatus, linkedPath: string | null) {
    const name = texture.reference ?? linkedPath
    const isMissing = texture.state === 'fallback' && name
    setMissing(isMissing ? [missingTexture(name, texture.missing === false)] : [])
    setStatus(name ? null : 'No texture is set, so particles render untextured.')
  }

  let sourceRequest = 0
  async function updateParticleSource(
    content?: unknown,
    revision?: number | string,
    force = false,
    change?: AssetChange
  ) {
    const active = runtime()
    if (!active || !props.context) return
    const generation = runtimeSession.generation()
    const request = ++sourceRequest
    try {
      const liveText = change?.parseDraft ? null : currentSourceText()
      if (typeof content === 'string' && content === liveText && content === appliedSourceText)
        return
      if (
        !change?.parseDraft &&
        content === undefined &&
        revision !== undefined &&
        revision === appliedSourceRevision
      )
        return
      if (!force && content === undefined && liveText && liveText === appliedSourceText) return
      let nextContent = change?.parseDraft ? await change.parseDraft() : content
      if (typeof nextContent === 'string') {
        try {
          nextContent = change
            ? await parsePreviewChange(change, nextContent, props.context)
            : await props.context.parseJsonc(nextContent)
        } catch {
          nextContent = JSON.parse(nextContent as string)
        }
      } else if (nextContent === undefined) {
        nextContent = (await readParticleDocument(props.context)).source
      }
      if (
        request !== sourceRequest ||
        !runtimeSession.isCurrent(generation) ||
        runtime() !== active
      )
        return
      await active.particleUpdated({
        path: props.path,
        kind: 'particle',
        content: nextContent,
        revision: revision ?? nextRevision()
      })
      if (
        request !== sourceRequest ||
        !runtimeSession.isCurrent(generation) ||
        runtime() !== active
      )
        return
      appliedSourceText = typeof content === 'string' ? content : liveText
      appliedSourceRevision = revision
      if (nextContent && typeof nextContent === 'object' && !Array.isArray(nextContent)) {
        setPreviewDuration(
          inferParticleDuration(
            parseParticleDocument({
              path: props.path,
              source: nextContent as Record<string, unknown>
            })
          )
        )
      }
      const effect = active.effects.values().next().value
      if (effect) {
        const resolvedPath = effect.textureStatus.resolvedPath ?? null
        if (resolvedPath && (!texturePath || !assetPathsMatch(texturePath, resolvedPath))) {
          bindTexturePath(resolvedPath)
        }
        showTextureStatus(effect.textureStatus, texturePath)
      }
      setError(null)
      requestFrame()
    } catch (err) {
      if (request !== sourceRequest || !runtimeSession.isCurrent(generation)) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function onAssetChange(change: AssetChange) {
    const context = props.context
    if (!context) return
    rememberRevision(change.revision)
    if (change.kind === 'texture') context.assetStore?.invalidateAsset(change.path)
    const active = runtime()
    if (!active) {
      const relevant =
        assetPathsMatch(change.path, props.path) ||
        (texturePath !== null && assetPathsMatch(change.path, texturePath)) ||
        (context.subscribeAssetChanges !== undefined && change.kind === 'texture')
      if (!relevant) return
      pendingAssetChanges.set(change.path, change)
      return
    }
    const generation = runtimeSession.generation()
    if (assetPathsMatch(change.path, props.path)) {
      if (liveReloadFrame !== null) cancelAnimationFrame(liveReloadFrame)
      liveReloadFrame = null
      await updateParticleSource(
        change.parseDraft ? undefined : change.content,
        change.revision,
        false,
        change
      )
      return
    }
    if (texturePath && assetPathsMatch(change.path, texturePath)) {
      if (!runtimeSession.isCurrent(generation) || runtime() !== active) return
      await active.textureUpdated({
        path: change.path,
        kind: 'texture',
        revision: change.revision,
        ...(change.content !== undefined ? { content: change.content as TextureSource } : {})
      })
      if (!runtimeSession.isCurrent(generation) || runtime() !== active) return
      const effect = active.effects.values().next().value
      if (effect) showTextureStatus(effect.textureStatus, texturePath)
      requestFrame()
      return
    }
    if (change.kind === 'texture') {
      if (runtimeSession.isCurrent(generation) && runtime() === active) {
        await active.sourceUpdated(change)
        requestFrame()
      }
      return
    }
    if (change.kind !== 'particle') return
    // The project publishes text; a linked effect that does not parse keeps its last version.
    let content = change.parseDraft ? undefined : change.content
    if (change.parseDraft || typeof content === 'string')
      try {
        content = await (change.parseDraft?.() ?? context.parseJsonc(content as string))
      } catch {
        return
      }
    if (runtimeSession.isCurrent(generation) && runtime() === active) {
      await active.sourceUpdated({
        path: change.path,
        kind: change.kind,
        revision: change.revision,
        content
      })
      requestFrame()
    }
  }

  let liveReloadFrame: number | null = null
  createEffect(
    () =>
      props.context?.subscribeAssetChanges && sharedDocument()?.previewSnapshot
        ? undefined
        : sharedDocument()?.source.value,
    () => {
      liveReloadFrame ??= requestAnimationFrame(() => {
        liveReloadFrame = null
        void updateParticleSource()
      })
    },
    { defer: true }
  )
  createEffect(
    createQuietRevision(() => props.context),
    () => {
      void untrack(() => updateParticleSource(undefined, undefined, true))
    },
    { defer: true }
  )

  onCleanup(() => {
    if (liveReloadFrame !== null) cancelAnimationFrame(liveReloadFrame)
  })

  return {
    status,
    setStatus,
    missing,
    showTextureStatus,
    bindTexturePath,
    resolveTexture,
    readParticleDocument,
    currentSourceText,
    updateParticleSource,
    onAssetChange,
    get texturePath() {
      return texturePath
    },
    applied(text: string | null, revision: string | number | undefined) {
      appliedSourceText = text
      appliedSourceRevision = revision
    },
    takeChanges() {
      const changes = [...pendingAssetChanges.values()]
      pendingAssetChanges.clear()
      return changes
    },
    detach() {
      assetChangeUnsubscribe?.()
      assetChangeUnsubscribe = undefined
      texturePath = null
      appliedSourceText = null
      appliedSourceRevision = undefined
      pendingAssetChanges.clear()
    }
  }
}

export type ParticlePreviewSource = ReturnType<typeof createParticlePreviewSource>
