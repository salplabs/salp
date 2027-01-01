import { createUniqueId, Errored, Loading, onSettled, Show } from 'solid-js'
import {
  Alert,
  Badge,
  Button,
  Input,
  LoadingState,
  Select,
  SkeletonRows,
  ToolbarButton,
  ToolbarToggleButton,
  classes
} from '@salplabs/ui'
import type { FeatureBase, FeatureInspection } from '~/project/featurePlanning'
import type { FeatureStudio } from '../createFeatureStudio'
import { variantLabel } from '../featureCatalog'
import { DraftPreview } from './DraftPreview'
import { MadeOf } from './MadeOf'
import { ValuesSection } from './ValuesSection'
import { WriteSummary } from './WriteSummary'

/** Configure: name the copy, change its values and files, see what it writes, then create it. */
export function ConfigureView(props: { studio: FeatureStudio; base: FeatureBase }) {
  const studio = props.studio
  const noun = () => (studio.currentKind()?.label ?? 'feature').toLowerCase()
  const reasonId = createUniqueId()
  const writesId = createUniqueId()
  const baseIssue = () => studio.issues().get('base')
  return (
    <div
      class="flex min-h-0 flex-1 flex-col"
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          void studio.act.create()
        }
        // Escape goes back while nothing was typed; popups handle their own first.
        if (event.key === 'Escape' && !event.defaultPrevented && !studio.dirty()) {
          event.preventDefault()
          studio.act.back()
        }
      }}
    >
      <header class="flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-[var(--salp-divider-color)] px-2 py-2 @xl/main:gap-x-3 @xl/main:px-4">
        <ToolbarButton
          icon="arrow-left"
          label="Back to browsing"
          tooltip="Back"
          disabled={studio.busy()}
          onClick={studio.act.back}
        />
        <div class="min-w-0 flex-1 basis-40">
          <h1 class="truncate text-sm font-semibold text-[var(--salp-text-highlighted)]">
            {`New ${noun()} from ${props.base.displayName}`}
          </h1>
          <p
            id={reasonId}
            class={classes(
              'truncate text-xs',
              studio.blocked() && !studio.busy()
                ? 'text-[var(--salp-danger)]'
                : 'text-[var(--salp-text-muted)]'
            )}
            aria-live="polite"
          >
            {studio.blocked() ?? 'Nothing is written until you create it.'}
          </p>
        </div>
        <Errored fallback={null}>
          <Loading fallback={null}>
            <Show when={studio.pinsReady() && studio.browse.bases()}>
              <ToolbarToggleButton
                icon={studio.isPinned(props.base) ? 'pin-off' : 'pin'}
                label={`${studio.isPinned(props.base) ? 'Unpin' : 'Pin'} ${props.base.displayName}`}
                tooltip={studio.isPinned(props.base) ? 'Unpin' : 'Pin'}
                pressed={studio.isPinned(props.base)}
                onPressedChange={pressed => studio.act.setPinned(props.base, pressed)}
              />
            </Show>
          </Loading>
        </Errored>
        <Show when={props.base.variants.length > 1}>
          <Select
            class="w-40"
            size="sm"
            ariaLabel="Version to start from"
            options={props.base.variants.map(variant => ({
              value: variant.path,
              label: variantLabel(props.base, variant.path),
              description: variant.identifier
            }))}
            value={studio.draft()?.base.path ?? props.base.path}
            disabled={studio.busy()}
            onValueChange={path => {
              if (path) studio.act.chooseVariant(path)
            }}
          />
        </Show>
        <Button
          tone="primary"
          variant="solid"
          icon="file-plus"
          loading={studio.busy()}
          disabled={!!studio.blocked()}
          focusableWhenDisabled
          aria-describedby={reasonId}
          onClick={() => void studio.act.create()}
        >
          {`Create ${noun()}`}
        </Button>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto grid max-w-6xl gap-6 p-3 @xl/main:p-6 @3xl/main:grid-cols-[minmax(14rem,19rem)_minmax(0,1fr)]">
          <Errored
            fallback={(cause, reset) => (
              <Alert
                class="@3xl/main:col-span-2"
                tone="danger"
                title="Could not read the original"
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
                <LoadingState class="@3xl/main:col-span-2" label="Reading the original…">
                  <SkeletonRows rows={5} variant="form" />
                </LoadingState>
              }
            >
              <Show when={studio.inspection()}>
                {inspection => (
                  <>
                    <aside class="flex min-w-0 flex-col gap-5 @3xl/main:sticky @3xl/main:top-0 @3xl/main:self-start">
                      <div class="flex min-w-0 items-start gap-3 @3xl/main:flex-col @3xl/main:items-stretch">
                        <DraftPreview
                          studio={studio}
                          inspection={inspection()}
                          icon={studio.currentKind()?.icon ?? 'file'}
                          class="w-28 shrink-0 @md/main:w-36 @3xl/main:w-full"
                        />
                        <BaseSummary base={inspection().base} />
                      </div>
                      <MadeOf studio={studio} files={inspection().files} />
                    </aside>
                    <div class="flex min-w-0 flex-col gap-6">
                      <Show when={studio.view.error}>
                        {message => (
                          <Alert
                            tone="danger"
                            title="Nothing was written"
                            description={message()}
                          />
                        )}
                      </Show>
                      <Show when={baseIssue()}>
                        {message => <Alert tone="danger" title={message()} />}
                      </Show>
                      <Identity studio={studio} inspection={inspection()} />
                      <ValuesSection studio={studio} inspection={inspection()} />
                      <section aria-labelledby={writesId} class="flex flex-col gap-2">
                        <h2
                          id={writesId}
                          class="text-sm font-medium text-[var(--salp-text-highlighted)]"
                        >
                          What gets written
                        </h2>
                        <Show
                          when={(() => {
                            const plan = studio.latestPlan()
                            return plan?.ok ? plan.plan : null
                          })()}
                          fallback={
                            <p class="text-xs text-[var(--salp-text-muted)]">
                              {studio.latestPlan()
                                ? 'Fix the problems above to see the files.'
                                : 'Preparing files…'}
                            </p>
                          }
                        >
                          {plan => <WriteSummary plan={plan()} onOpen={studio.act.openFile} />}
                        </Show>
                      </section>
                    </div>
                  </>
                )}
              </Show>
            </Loading>
          </Errored>
        </div>
      </div>
    </div>
  )
}

function BaseSummary(props: { base: FeatureBase }) {
  return (
    <div class="min-w-0 flex-1 space-y-0.5">
      <div class="flex flex-wrap items-center gap-1.5">
        <h2 class="truncate text-sm font-semibold text-[var(--salp-text-highlighted)]">
          {props.base.displayName}
        </h2>
        <Badge size="xs" variant="soft" tone={props.base.source === 'vanilla' ? 'success' : 'info'}>
          {props.base.source === 'vanilla' ? 'Minecraft' : 'Project'}
        </Badge>
      </div>
      <p class="truncate font-mono text-xs text-[var(--salp-text-muted)]">
        {props.base.identifier}
      </p>
      <p class="truncate text-xs text-[var(--salp-text-dimmed)]">The original stays as it is.</p>
    </div>
  )
}

/** Name and identifier, checked as you type. */
function Identity(props: { studio: FeatureStudio; inspection: FeatureInspection }) {
  const studio = props.studio
  const headingId = createUniqueId()
  let first: HTMLInputElement | undefined
  onSettled(() => first?.focus({ preventScroll: true }))
  return (
    <section aria-labelledby={headingId} class="flex flex-col gap-3" data-feature-identity>
      <h2 id={headingId} class="text-sm font-medium text-[var(--salp-text-highlighted)]">
        Name and identifier
      </h2>
      <div class="grid gap-3 @lg/main:grid-cols-2">
        <Show when={props.inspection.named}>
          <Input
            label="Name"
            description="Shown in game."
            value={studio.draft()?.name ?? ''}
            onValueChange={studio.act.setName}
            error={studio.issues().get('name')}
            disabled={studio.busy()}
            inputRef={element => {
              first = element
            }}
          />
        </Show>
        <Input
          label="Identifier"
          description="Namespaced and unique in the project, such as demo:mud_pig."
          value={studio.draft()?.identifier ?? ''}
          onValueChange={studio.act.setIdentifier}
          error={studio.issues().get('identifier')}
          disabled={studio.busy()}
          inputRef={element => {
            if (!props.inspection.named) first = element
          }}
          inputProps={{ spellcheck: false, autocomplete: 'off' }}
        />
      </div>
    </section>
  )
}
