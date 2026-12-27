import { Errored, For, Loading, onSettled, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Alert,
  Badge,
  Button,
  CardGrid,
  Empty,
  Icon,
  Input,
  LoadingState,
  MediaCard,
  PageSection,
  SegmentedControl,
  SkeletonRows,
  ToggleGroup,
  ToolbarToggleButton
} from '@salpland/ui'
import { featureKindPlural, type FeatureBase, type FeatureKind } from '~/shared/featurePlanning'
import { VanillaPacksNotice } from '../vanillaPacks/VanillaPacksNotice'
import { baseKey, SEARCH_PREVIEW, type FeatureStudio } from './createFeatureStudio'
import { baseDetail } from './featureCatalog'
import { FeatureThumb } from './FeatureThumb'
import type { FeatureStudioSnapshot } from './featureStudioContracts'

const sources = [
  { value: 'both' as const, label: 'All', icon: 'layers' },
  { value: 'vanilla' as const, label: 'Minecraft', icon: 'i-mdi-minecraft' },
  { value: 'project' as const, label: 'Project', icon: 'folder' }
]

const capitalized = (text: string) => text.replace(/^./, letter => letter.toUpperCase())
const withArticle = (noun: string) => `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`

/** Browse: search, source and layout, then pinned, recent and every base of the kind. */
export function BrowseView(props: { studio: FeatureStudio; state: FeatureStudioSnapshot }) {
  const studio = props.studio
  const plural = () => featureKindPlural(studio.currentKind())
  const noun = () => (studio.currentKind()?.label ?? 'feature').toLowerCase()
  const iconOf = (base: FeatureBase) =>
    studio.kinds().find(kind => kind.id === base.kind)?.icon ?? 'file'
  let search: HTMLInputElement | undefined
  // Arriving from the tab or a kind: the search field; back from a draft: its card.
  onSettled(() => {
    if (!studio.view.returnTo) search?.focus({ preventScroll: true })
  })
  /** The card to focus in a collection: the one Configure was opened from, if it shows. */
  const returnKey = (list: string, bases: readonly FeatureBase[]) => {
    const target = studio.view.returnTo
    if (!target) return null
    const shown = (name: string) =>
      name === 'pinned' ? studio.browse.pinned() : name === 'recent' ? studio.browse.recent() : null
    // A card unpinned or gone from Recent meanwhile is focused in the full list.
    const from =
      target.list !== 'all' && shown(target.list)?.every(base => baseKey(base) !== target.key)
        ? 'all'
        : target.list
    return from === list && bases.some(base => baseKey(base) === target.key) ? target.key : null
  }
  const pinAction = (base: FeatureBase) => {
    const pinned = studio.isPinned(base)
    return {
      icon: pinned ? 'pin-off' : 'pin',
      label: `${pinned ? 'Unpin' : 'Pin'} ${base.displayName}`,
      tooltip: pinned ? 'Unpin' : 'Pin',
      pressed: pinned,
      onPress: () => studio.act.setPinned(base, !pinned)
    }
  }
  const collection = (input: {
    bases: readonly FeatureBase[]
    /** Which collection this is, for returning focus: `pinned`, `recent`, `all` or `search:<kind>`. */
    list: string
    label: string
    virtual?: boolean
    /** Remembers and restores the scroll of the browse pane under this key. */
    scrollKey?: string
  }) => (
    // Marks the collection showing the card Configure was opened from, which focusing the tab returns to.
    <div class="contents" data-feature-return={returnKey(input.list, input.bases) ? '' : undefined}>
      <CardGrid
        items={input.bases}
        itemKey={base => baseKey(base)}
        itemDescription={base =>
          [
            base.source === 'vanilla' ? `Minecraft · ${base.path}` : base.path,
            studio.isPinned(base) ? 'Pinned' : null
          ]
            .filter(Boolean)
            .join(' · ')
        }
        layout={studio.view.layout}
        ariaLabel={input.label}
        disabled={studio.busy()}
        focusKey={returnKey(input.list, input.bases)}
        virtual={input.virtual}
        scrollKey={input.scrollKey}
        scrollFor={studio.browse.scrollFor}
        onScrollChange={studio.act.rememberScroll}
        itemAction={base => (studio.pinsReady() ? pinAction(base) : null)}
        itemMenu={base => {
          if (!studio.pinsReady()) return []
          const pin = pinAction(base)
          return [[{ id: 'pin', label: pin.tooltip, iconName: pin.icon, onSelect: pin.onPress }]]
        }}
        onActivate={base => studio.act.choose(base, input.list)}
      >
        {(base, card) => (
          <MediaCard
            layout={card.layout}
            media={
              <FeatureThumb
                base={base}
                icon={iconOf(base)}
                thumbnail={studio.commands().thumbnail}
                revision={studio.thumbnailRevision()}
                iconSize={card.layout === 'grid' ? 28 : 18}
              />
            }
            title={base.displayName}
            subtitle={base.identifier}
            badges={
              <>
                <Show when={studio.view.source === 'both' && base.source === 'project'}>
                  <Badge size="xs" tone="info" variant="soft">
                    Project
                  </Badge>
                </Show>
                <Show when={base.variants.length > 1}>
                  <Badge size="xs" variant="soft" leadingIcon="layers">
                    {`${base.variants.length} versions`}
                  </Badge>
                </Show>
              </>
            }
            detail={baseDetail(base)}
          />
        )}
      </CardGrid>
    </div>
  )
  return (
    <>
      <header class="flex flex-wrap items-center gap-2 border-b border-[var(--salp-divider-color)] px-3 py-2 @xl/main:px-4">
        <Input
          class="w-full @xl/main:w-auto @xl/main:min-w-[12rem] @xl/main:max-w-md @xl/main:flex-1"
          size="sm"
          ariaLabel="Search features"
          placeholder="Search every kind by name or identifier"
          leading={<Icon name="search" size={14} />}
          value={studio.view.input}
          onValueChange={studio.act.search}
          inputRef={element => {
            search = element
          }}
          inputProps={{ spellcheck: false, autocomplete: 'off', 'data-feature-search': '' }}
          clearable
          clearLabel="Clear search"
          onClear={() => studio.act.search('')}
        />
        <SegmentedControl
          label="Source"
          value={studio.view.source}
          options={sources}
          onValueChange={studio.act.setSource}
        />
        <ToggleGroup ariaLabel="Layout" density="compact" class="ms-auto">
          <ToolbarToggleButton
            icon="layout-grid"
            label="Grid"
            size="sm"
            pressed={studio.view.layout === 'grid'}
            onPressedChange={() => studio.act.setLayout('grid')}
          />
          <ToolbarToggleButton
            icon="list"
            label="List"
            size="sm"
            pressed={studio.view.layout === 'list'}
            onPressedChange={() => studio.act.setLayout('list')}
          />
        </ToggleGroup>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="flex flex-col gap-5 p-3 @xl/main:p-4">
          <div class="min-w-0">
            <h1 class="truncate text-base font-semibold text-[var(--salp-text-highlighted)]">
              {studio.browse.searching()
                ? `Results for “${studio.view.query.trim()}”`
                : `Start from ${withArticle(noun())}`}
            </h1>
            <p class="text-sm text-[var(--salp-text-muted)]">
              {studio.browse.searching()
                ? 'Across every kind. Choose one to copy.'
                : 'Choose one to copy, then name it and change its values. The original stays as it is.'}
            </p>
          </div>
          <Show
            when={
              props.state.vanilla.state.status.kind !== 'installed' &&
              studio.view.source !== 'project'
            }
          >
            <VanillaPacksNotice
              variant={studio.view.source === 'vanilla' ? 'panel' : 'banner'}
              state={props.state.vanilla.state}
              canDownload={props.state.vanilla.canDownload}
              purpose={
                studio.view.source === 'both'
                  ? `to list Minecraft's ${plural()} here too`
                  : `to start from Minecraft's ${plural()}`
              }
              onRequest={studio.act.requestVanillaPacks}
              onRefresh={studio.act.refreshVanillaPacks}
            />
          </Show>
          <Show when={!studio.browse.vanillaMissing()}>
            <Errored
              fallback={(cause, reset) => (
                <Alert
                  tone="danger"
                  title={`Could not list ${plural()}`}
                  description={String(cause())}
                  actions={
                    <Button size="sm" icon="refresh-cw" onClick={reset}>
                      Retry
                    </Button>
                  }
                />
              )}
            >
              <Loading
                fallback={
                  <LoadingState label={`Finding ${plural()}…`}>
                    <SkeletonRows rows={4} />
                  </LoadingState>
                }
              >
                <Show
                  when={!studio.browse.searching()}
                  fallback={<SearchResults studio={studio} collection={collection} />}
                >
                  <Shelf title="Pinned" bases={studio.browse.pinned()}>
                    {collection({
                      bases: studio.browse.pinned(),
                      list: 'pinned',
                      label: 'Pinned'
                    })}
                  </Shelf>
                  <Shelf title="Recent" bases={studio.browse.recent()}>
                    {collection({
                      bases: studio.browse.recent(),
                      list: 'recent',
                      label: 'Recent'
                    })}
                  </Shelf>
                  <PageSection
                    title={
                      studio.view.narrowed && studio.view.query.trim()
                        ? `${capitalized(plural())} matching “${studio.view.query.trim()}”`
                        : `All ${plural()}`
                    }
                    count={studio.browse.filtered().length}
                  >
                    <Show
                      when={studio.browse.filtered().length}
                      fallback={<NoBases studio={studio} plural={plural()} />}
                    >
                      {collection({
                        bases: studio.browse.filtered(),
                        list: 'all',
                        label: `All ${plural()}`,
                        virtual: true,
                        scrollKey: studio.browse.listKey()
                      })}
                    </Show>
                  </PageSection>
                </Show>
              </Loading>
            </Errored>
          </Show>
        </div>
      </div>
    </>
  )
}

/** A short named row of bases above the full list; hidden when empty. */
function Shelf(props: { title: string; bases: readonly FeatureBase[]; children: JSX.Element }) {
  return (
    <Show when={props.bases.length}>
      <PageSection title={props.title}>{props.children}</PageSection>
    </Show>
  )
}

function NoBases(props: { studio: FeatureStudio; plural: string }) {
  const studio = props.studio
  const filtering = () => studio.view.narrowed && !!studio.view.query.trim()
  return (
    <Empty
      icon={filtering() ? 'search' : (studio.currentKind()?.icon ?? 'file')}
      title={
        filtering()
          ? 'Nothing matches'
          : studio.view.source === 'project'
            ? `This project has no ${props.plural} yet`
            : `No ${props.plural} to start from`
      }
      description={
        filtering()
          ? 'Try part of a name or an identifier.'
          : studio.view.source === 'project'
            ? `Start from one of Minecraft's instead.`
            : undefined
      }
      actions={
        filtering() ? (
          <Button size="sm" onClick={() => studio.act.search('')}>
            Clear search
          </Button>
        ) : studio.view.source === 'project' ? (
          <Button size="sm" onClick={() => studio.act.setSource('vanilla')}>
            {`Show Minecraft's ${props.plural}`}
          </Button>
        ) : undefined
      }
    />
  )
}

/** Matches from every kind while searching, a few per kind. */
function SearchResults(props: {
  studio: FeatureStudio
  collection(input: {
    bases: readonly FeatureBase[]
    list: string
    label: string
    scrollKey?: string
  }): JSX.Element
}) {
  const studio = props.studio
  return (
    <Show
      when={studio.browse.results().length}
      fallback={
        <Empty
          icon="search"
          title="Nothing matches"
          description="Try part of a name or an identifier, or another source."
        />
      }
    >
      <For each={studio.browse.results()} keyed={result => result.kind.id}>
        {result => (
          <PageSection
            title={kindTitle(result().kind)}
            count={result().bases.length}
            actions={
              <Show when={result().bases.length > SEARCH_PREVIEW}>
                <Button
                  size="xs"
                  variant="ghost"
                  trailingIcon="arrow-right"
                  onClick={() => studio.act.setKind(result().kind.id)}
                >
                  {`All ${result().bases.length}`}
                </Button>
              </Show>
            }
          >
            {props.collection({
              bases: result().bases.slice(0, SEARCH_PREVIEW),
              list: `search:${result().kind.id}`,
              label: kindTitle(result().kind),
              // The first section keeps the pane's scroll while the query stays.
              scrollKey:
                result().kind.id === studio.browse.results()[0]?.kind.id
                  ? studio.browse.resultsKey()
                  : undefined
            })}
          </PageSection>
        )}
      </For>
    </Show>
  )
}

const kindTitle = (kind: FeatureKind) => capitalized(featureKindPlural(kind))
