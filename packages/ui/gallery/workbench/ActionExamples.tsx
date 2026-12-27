import { createSignal, For } from 'solid-js'
import {
  Alert,
  Badge,
  Button,
  Card,
  Divider,
  Kbd,
  Popover,
  SidebarNotice,
  Switch,
  ToggleButton,
  ToggleGroup,
  ToolbarButton,
  ToolbarToggleButton,
  Tooltip,
  IconButton,
  IconToggleButton
} from '@salpland/ui'
import { useWorkbenchModel } from './model'

export function ActionExamples() {
  const [replace, setReplace] = createSignal(false)
  const [matchCase, setMatchCase] = createSignal(true)
  const [neutralLevels, setNeutralLevels] = createSignal({
    danger: true,
    warning: false,
    info: true
  })
  const { notify, setDialog, optionsOpen, setOptionsOpen, checked, setChecked, toast } =
    useWorkbenchModel()
  return (
    <>
      <Card
        title="Buttons & actions"
        description="A clear hierarchy for everyday work."
        actions={<Badge variant="subtle">5 sizes</Badge>}
      >
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Variants
            </p>
            <div class="salp-gallery-row flex flex-wrap items-center gap-2">
              <For each={['solid', 'soft', 'outline', 'subtle', 'ghost', 'link'] as const}>
                {variant => (
                  <Button
                    tone="primary"
                    variant={variant}
                    onClick={() => notify(`${variant} action`)}
                  >
                    {variant[0]!.toUpperCase() + variant.slice(1)}
                  </Button>
                )}
              </For>
            </div>
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Composition
            </p>
            <div class="salp-gallery-row flex flex-wrap items-center gap-2">
              <Button icon="plus" onClick={() => setDialog(true)}>
                New resource
              </Button>
              <Popover
                open={optionsOpen()}
                onOpenChange={setOptionsOpen}
                title="Preview options"
                description="Adjust your view of the world."
                ariaLabel="Preview options"
                renderTrigger={attributes => (
                  <Button {...attributes} variant="outline" trailingIcon="chevron-down">
                    Options
                  </Button>
                )}
              >
                <Switch label="Show overlays" checked={checked()} onCheckedChange={setChecked} />
              </Popover>
              <Tooltip
                content="Workspace settings"
                shortcuts={['⌘', ',']}
                trigger={attributes => (
                  <IconButton
                    {...attributes}
                    icon="settings"
                    label="Workspace settings"
                    variant="outline"
                    onClick={() => notify('Settings')}
                  />
                )}
              />
            </div>
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Sizes
            </p>
            <div class="salp-gallery-row flex flex-wrap items-center gap-2">
              <For each={['2xs', 'xs', 'sm', 'md', 'lg', 'xl'] as const}>
                {size => (
                  <Button size={size} variant="outline" onClick={() => notify(`${size} button`)}>
                    {size.toUpperCase()}
                  </Button>
                )}
              </For>
            </div>
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Toggle buttons · text and icon-only
            </p>
            <ToggleGroup ariaLabel="Search options example" wrap>
              <ToggleButton pressed={replace()} onPressedChange={setReplace} icon="replace">
                Replace
              </ToggleButton>
              <Tooltip
                content="Match case"
                trigger={attributes => (
                  <IconToggleButton
                    {...attributes}
                    pressed={matchCase()}
                    onPressedChange={setMatchCase}
                    icon="case-sensitive"
                    label="Match case"
                  />
                )}
              />
              <ToolbarToggleButton
                pressed={false}
                onPressedChange={() => {}}
                icon="regex"
                label="Regular expression unavailable"
                disabled
              />
            </ToggleGroup>
            <p class="mt-2 text-xs text-[var(--salp-text-muted)]">
              Pressed controls use a soft accent fill and tinted icon. Their labels stay the same.
            </p>
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Toolbar actions · focus or hover for hints
            </p>
            <ToggleGroup ariaLabel="Toolbar button example" density="compact">
              <ToolbarButton
                icon="save"
                label="Save resource"
                shortcuts={['Mod', 'S']}
                onClick={() => notify('Resource saved')}
              />
              <ToolbarToggleButton
                icon="case-sensitive"
                label="Match case in toolbar"
                pressed={matchCase()}
                onPressedChange={setMatchCase}
              />
              <ToolbarButton icon="upload" label="Publish unavailable" disabled />
            </ToggleGroup>
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Toggle appearances · primary and neutral
            </p>
            <ToggleGroup ariaLabel="Toggle appearance examples" wrap>
              <ToggleButton icon="filter" pressed={matchCase()} onPressedChange={setMatchCase}>
                Primary filter
              </ToggleButton>
              <ToggleButton
                icon="filter"
                activeAppearance="neutral"
                pressed={matchCase()}
                onPressedChange={setMatchCase}
              >
                Neutral filter
              </ToggleButton>
              <For
                each={
                  [
                    { tone: 'danger', icon: 'circle-x', label: 'Errors' },
                    { tone: 'warning', icon: 'triangle-alert', label: 'Warnings' },
                    { tone: 'info', icon: 'info', label: 'Information' }
                  ] as const
                }
              >
                {level => (
                  <ToggleButton
                    activeAppearance="neutral"
                    iconTone={level.tone}
                    icon={level.icon}
                    pressed={neutralLevels()[level.tone]}
                    onPressedChange={pressed =>
                      setNeutralLevels(previous => ({ ...previous, [level.tone]: pressed }))
                    }
                  >
                    {level.label}
                  </ToggleButton>
                )}
              </For>
            </ToggleGroup>
            <p class="mt-2 text-xs text-[var(--salp-text-muted)]">
              Neutral toggles keep active labels clear and use semantic icon colors. Inactive
              controls stay available.
            </p>
          </div>
          <Divider decorative spacing="none" />
          <div class="salp-gallery-states flex flex-wrap items-center gap-2">
            <Button loading loadingLabel="Building…" tone="primary">
              Build
            </Button>
            <Button disabled variant="outline">
              Unavailable
            </Button>
            <Button
              variant="ghost"
              tone="danger"
              icon="trash"
              onClick={() => notify('Remove action')}
            >
              Remove
            </Button>
          </div>
        </div>
      </Card>
      <Card title="Feedback & status" description="Helpful context without getting in the way.">
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <div class="salp-gallery-row flex flex-wrap items-center gap-2">
            <Badge tone="success" icon="circle-check">
              Synced
            </Badge>
            <Badge tone="primary" variant="subtle">
              Modified
            </Badge>
            <Badge tone="warning" variant="outline">
              2 warnings
            </Badge>
            <Badge>Draft</Badge>
            <Kbd keys={['mod', 'S']} />
          </div>
          <div>
            <p class="salp-gallery-label mb-2 text-2xs font-medium text-[var(--salp-text-muted)]">
              Badges · icons, counts and dots
            </p>
            <div class="flex flex-wrap items-center gap-3" role="group" aria-label="Badge shapes">
              <Badge icon="circle-check" label="Updates" />
              <Badge shape="pill" label={0} tone="default" variant="solid" />
              <Badge
                shape="pill"
                label={124}
                max={99}
                tone="danger"
                variant="solid"
                aria-label="124 unread notifications"
              />
              <Badge shape="dot" label="Unread activity" tone="primary" />
              <Badge shape="dot" label="Connected" tone="success" />
            </div>
          </div>
          <div class="rounded-md border border-[var(--salp-border)]">
            <SidebarNotice
              tone="warning"
              actions={
                <Button size="xs" variant="link" onClick={() => notify('Connection checked')}>
                  Check connection
                </Button>
              }
            >
              The agent is unavailable. Your project and review history are still accessible.
            </SidebarNotice>
          </div>
          <Alert
            title="Everything is up to date"
            tone="success"
            description="Your latest changes are saved to the project."
          />
          <Alert
            title="A new resource is ready"
            tone="default"
            variant="outline"
            description="Open it in the editor or keep exploring."
            actions={
              <Button size="xs" variant="outline" onClick={() => notify('Resource opened')}>
                Open
              </Button>
            }
          />
          <div class="salp-gallery-row flex flex-wrap items-center gap-2">
            <Button variant="outline" icon="circle-check" onClick={() => notify('Project saved')}>
              Show notification
            </Button>
            <Button
              variant="ghost"
              tone="danger"
              onClick={() =>
                toast.add({
                  title: 'Build needs attention',
                  description: 'Check the problems panel for details.',
                  tone: 'danger',
                  duration: 0
                })
              }
            >
              Show error
            </Button>
          </div>
        </div>
      </Card>
    </>
  )
}
