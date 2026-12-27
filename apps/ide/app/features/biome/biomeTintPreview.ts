import { createMemo, createSignal } from '@solidjs/signals'
import type { useBiomeTintPreviewState } from './biomeTintPreviewState'
import {
  loadBiomeTintCatalog,
  type BiomeTint,
  type BiomeTintCategory,
  type BiomeTintContext
} from './model/biomeTint'
import {
  biomeTintCategory,
  inferBiomeTintCategory,
  resolveBiomeTints,
  tintMethodCategory,
  type BiomeTintUsage,
  type BiomeTintUsageContext
} from './model/biomeTintResolver'
import { builtInVanillaBiomeTints } from './model/vanillaBiomePalette'

type PreviewContext = Omit<BiomeTintUsageContext, 'revision' | 'cacheKey'> &
  Pick<BiomeTintContext, 'listFiles' | 'readText' | 'parseJsonc'> & { revision?: () => number }
type Options = {
  preferences: ReturnType<typeof useBiomeTintPreviewState>
  loaded(): void
  fallback?(): void
  settled?(): void
}

function exactCategories(usages: BiomeTintUsage[]): Set<BiomeTintCategory> {
  return new Set(usages.map(usage => tintMethodCategory(usage.tintMethod)))
}

/** Exact usages decide the category; otherwise the override, then inference. */
function effectiveCategory(
  usages: BiomeTintUsage[],
  override: BiomeTintCategory | null,
  inferred: BiomeTintCategory | null
): BiomeTintCategory | null {
  return usages.length > 0 ? null : (override ?? inferred)
}

function visibleTints(
  tints: BiomeTint[],
  usages: BiomeTintUsage[],
  category: BiomeTintCategory | null
): BiomeTint[] {
  if (usages.length > 0) {
    const exact = exactCategories(usages)
    return tints.filter(tint => exact.has(tint.category))
  }
  return category ? tints.filter(tint => tint.category === category) : tints
}

/** Shared palette discovery and selection; each preview retains its own resource lifetime and rendering. */
export function createBiomeTintPreview(options: Options) {
  const {
    selectedBiomeTintId,
    enabled: biomeTintEnabled,
    categoryOverride: biomeTintCategoryOverride,
    layerSelection: biomeTintLayerSelection
  } = options.preferences
  const biomeTints = createSignal(builtInVanillaBiomeTints())
  const biomeTintUsages = createSignal<BiomeTintUsage[]>([])
  const inferredBiomeTintCategory = createSignal<BiomeTintCategory | null>(null)
  const biomeTintLoading = createSignal(false)
  const biomeTintError = createSignal<string | null>(null)
  const selectedBiomeTint = createMemo(
    () => biomeTints[0]().find(tint => tint.id === selectedBiomeTintId[0]()) ?? null
  )
  const effectiveBiomeTintCategory = createMemo(() =>
    effectiveCategory(
      biomeTintUsages[0](),
      biomeTintCategoryOverride[0](),
      inferredBiomeTintCategory[0]()
    )
  )
  const visibleBiomeTints = createMemo(() =>
    visibleTints(biomeTints[0](), biomeTintUsages[0](), effectiveBiomeTintCategory())
  )
  let requestGeneration = 0

  function repairSelection(available: BiomeTint[]) {
    if (!available.some(tint => tint.id === selectedBiomeTintId[0]())) {
      selectedBiomeTintId[1](available[0]?.id ?? null)
      biomeTintEnabled[1](false)
    }
  }
  function setBiomeTintCategoryOverride(category: BiomeTintCategory | null) {
    const usages = biomeTintUsages[0]()
    if (usages.length > 0) return
    biomeTintCategoryOverride[1](category)
    repairSelection(
      visibleTints(biomeTints[0](), usages, category ?? inferredBiomeTintCategory[0]())
    )
  }
  async function refreshBiomeTints(
    context: PreviewContext | null | undefined,
    path: string,
    ownsRequest: () => boolean,
    discoverProjectFiles = false
  ): Promise<boolean> {
    const request = ++requestGeneration
    const isCurrent = () => request === requestGeneration && ownsRequest()
    biomeTintLoading[1](true)
    biomeTintError[1](null)
    try {
      // Startup uses the built-in palette and the index; opening the panel
      // admits project palette discovery.
      const biomeContext = {
        listFiles: discoverProjectFiles ? context?.listFiles : undefined,
        readText: context?.readText,
        parseJsonc: context?.parseJsonc,
        requestBiomeTints: context?.requestBiomeTints,
        cacheKey: context ?? undefined,
        revision: context?.revision
          ? {
              get value() {
                return context.revision!()
              }
            }
          : undefined
      }
      const revision = context?.revision?.()
      const [catalog, tints] = await Promise.all([
        loadBiomeTintCatalog(biomeContext),
        resolveBiomeTints(biomeContext, path)
      ])
      if (!isCurrent()) return false
      // An index update can retire the answer while the same texture is still open.
      if (context?.revision?.() !== revision)
        return refreshBiomeTints(context, path, ownsRequest, discoverProjectFiles)
      const inferred = biomeTintCategory(path, tints)
      biomeTints[1](catalog.tints)
      biomeTintUsages[1](tints.usages)
      inferredBiomeTintCategory[1](inferred)
      biomeTintError[1](catalog.error ?? null)
      // Repair from the answer itself: signal writes publish on settlement.
      repairSelection(
        visibleTints(
          catalog.tints,
          tints.usages,
          effectiveCategory(tints.usages, biomeTintCategoryOverride[0](), inferred)
        )
      )
      options.loaded()
      return true
    } catch (cause) {
      if (!isCurrent()) return false
      biomeTints[1](builtInVanillaBiomeTints())
      biomeTintUsages[1]([])
      biomeTintCategoryOverride[1](null)
      inferredBiomeTintCategory[1](inferBiomeTintCategory(path))
      selectedBiomeTintId[1](null)
      biomeTintEnabled[1](false)
      biomeTintError[1](cause instanceof Error ? cause.message : String(cause))
      options.fallback?.()
      return true
    } finally {
      if (isCurrent()) {
        biomeTintLoading[1](false)
        options.settled?.()
      }
    }
  }
  return {
    biomeTints,
    selectedBiomeTintId,
    biomeTintEnabled,
    biomeTintCategoryOverride,
    biomeTintLayerSelection,
    inferredBiomeTintCategory,
    biomeTintLoading,
    biomeTintError,
    biomeTintUsages,
    selectedBiomeTint,
    effectiveBiomeTintCategory,
    visibleBiomeTints,
    refreshBiomeTints,
    setBiomeTintCategoryOverride
  }
}
