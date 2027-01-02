import { createSignal } from 'solid-js'
import {
  ActionCard,
  Badge,
  Card,
  Icon,
  ListGroup,
  ListItem,
  ListItemSeparator,
  PageSection,
  ToolbarButton,
  ToolbarToggleButton
} from '@salplabs/ui'

function Monogram(props: { label: string; hue: number }) {
  return (
    <span
      aria-hidden="true"
      class="grid size-9 place-items-center rounded-lg text-xs font-semibold text-white"
      style={{ background: `oklch(0.58 0.16 ${props.hue})` }}
    >
      {props.label}
    </span>
  )
}

/** Page sections, bordered lists with whole-row activation, and wrapping action cards. */
export function ListExample() {
  const [opened, setOpened] = createSignal('Nothing opened yet')
  const [starred, setStarred] = createSignal(true)
  return (
    <Card
      class="col-span-full"
      title="Lists & action cards"
      description="Whole-row activation keeps nested controls as siblings, never descendants."
    >
      <div class="grid gap-6 md:grid-cols-[1.4fr_1fr]">
        <PageSection
          title="Recent"
          count={2}
          actions={<ToolbarButton icon="plus" label="Add an example project" size="xs" />}
        >
          <ListGroup>
            <ListItem
              onActivate={() => setOpened('Opened Castle Builders')}
              activateLabel="Open Castle Builders"
              leading={<Monogram label="CB" hue={300} />}
              title="Castle Builders"
              meta={
                <>
                  <Icon name="hard-drive" size={12} class="opacity-75" />
                  <span class="truncate">Salp workspace</span>
                  <ListItemSeparator />
                  <span class="shrink-0">Opened 5 hr. ago</span>
                </>
              }
              actions={
                <ToolbarToggleButton
                  size="sm"
                  icon="star"
                  label={starred() ? 'Remove from favorites' : 'Add to favorites'}
                  pressed={starred()}
                  onPressedChange={setStarred}
                />
              }
            />
            <ListItem
              onActivate={() => setOpened('Opened Weather Systems')}
              activateLabel="Open Weather Systems"
              leading={<Monogram label="WS" hue={20} />}
              title="Weather Systems"
              meta={<span class="truncate">~/minecraft/projects/weather</span>}
              footer={
                <Badge
                  tone="warning"
                  variant="soft"
                  size="xs"
                  icon="shield-alert"
                  label="Needs access"
                />
              }
              actions={
                <ToolbarButton
                  icon="ellipsis"
                  label="More actions for Weather Systems"
                  tooltip="More actions"
                  size="sm"
                />
              }
            />
          </ListGroup>
          <div class="mt-4 grid">
            <ListItem
              variant="plain"
              onActivate={() => setOpened('Opened Ruby Tools')}
              activateLabel="Open Ruby Tools"
              leading={<Monogram label="RT" hue={140} />}
              title="Ruby Tools"
              meta="Just now"
            />
            <ListItem
              variant="plain"
              onActivate={() => setOpened('Opened Mob Arena')}
              activateLabel="Open Mob Arena"
              leading={<Monogram label="MA" hue={200} />}
              title="Mob Arena"
              meta="~/addons/mob-arena"
            />
          </div>
          <p role="status" class="mt-2 text-xs text-[var(--salp-text-muted)]">
            {opened()}
          </p>
        </PageSection>
        <PageSection title="Get started">
          <div class="grid gap-2">
            <ActionCard
              emphasis="primary"
              icon="plus"
              title="Create a new project"
              description="Start from a template or from a clean layout; long descriptions wrap."
              onClick={() => setOpened('Create requested')}
            />
            <ActionCard
              icon="folder-open"
              title="Open an existing project"
              description="Pick a project folder on this device."
              onClick={() => setOpened('Open requested')}
            />
            <ActionCard
              variant="row"
              icon="file-input"
              title="Import an add-on"
              description="A row without a frame, for a short list of actions."
              onClick={() => setOpened('Import requested')}
            />
          </div>
        </PageSection>
      </div>
    </Card>
  )
}
