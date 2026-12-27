import { createSignal, Show } from 'solid-js'
import {
  ActionList,
  Button,
  Card,
  Divider,
  Icon,
  Input,
  MorphPopover,
  MorphSurface,
  SectionHeader,
  Spinner,
  Switch,
  Textarea,
  ToolbarButton,
  useMorphSurface
} from '@salpland/ui'

function PickerHeader(props: { loading: boolean }) {
  const surface = useMorphSurface()
  return (
    <header class="flex flex-col">
      <div class="flex h-10 items-center gap-2 px-3">
        <Icon name="box" size={16} />
        <span class="flex-1 text-xs">{props.loading ? 'Finding files…' : 'demo:fox'}</span>
        <Show when={props.loading}>
          <Spinner />
        </Show>
      </div>
      <Show when={surface.expanded}>
        <SectionHeader title="Add Connected Files" />
        <Divider decorative spacing="none" />
      </Show>
    </header>
  )
}

/** Both examples exercise the same measured surface and retain their drafts through close reversals. */
export function MorphExample() {
  const [open, setOpen] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [summon, setSummon] = createSignal(false)
  const [pillVisible, setPillVisible] = createSignal(true)
  const [draft, setDraft] = createSignal('')
  const [query, setQuery] = createSignal('')
  let summonDemo: HTMLDivElement | undefined
  return (
    <Card
      class="col-span-full"
      title="Pills & expanding panels"
      description="One surface changes shape; connected actions follow the main panel."
    >
      <div class="grid grid-cols-2 gap-6 max-md:grid-cols-1">
        <div class="flex flex-col items-start gap-3">
          <Switch
            label="Finding connected files"
            checked={loading()}
            onCheckedChange={setLoading}
          />
          <MorphPopover
            open={open()}
            onOpenChange={setOpen}
            loading={loading()}
            header={<PickerHeader loading={loading()} />}
            renderTrigger={attributes => (
              <Button {...attributes} icon="files" variant="outline">
                Connected files
              </Button>
            )}
            companion={
              <ActionList
                ariaLabel="Example file actions"
                groups={[
                  [
                    {
                      id: 'close',
                      label: 'Close picker',
                      iconName: 'x',
                      onSelect: () => setOpen(false)
                    }
                  ]
                ]}
              />
            }
            collapsed={
              <span class="sr-only" role="status">
                Finding connected files…
              </span>
            }
          >
            <div class="flex flex-col gap-2 p-2.5">
              <Input
                value={query()}
                onValueChange={setQuery}
                ariaLabel="Find an example file"
                placeholder="Search connected files…"
              />
              <Button variant="ghost" icon="file-code" onClick={() => setOpen(false)}>
                fox.json
              </Button>
            </div>
          </MorphPopover>
        </div>
        <div class="flex flex-col gap-3">
          <Button
            size="sm"
            variant="outline"
            class="self-start"
            onClick={() => {
              if (pillVisible()) setSummon(false)
              setPillVisible(!pillVisible())
            }}
          >
            {pillVisible() ? 'Hide pill' : 'Show pill'}
          </Button>
          <div
            ref={element => {
              summonDemo = element
            }}
            class="flex min-h-40 items-end justify-center"
          >
            <MorphSurface
              expanded={summon()}
              visible={pillVisible()}
              preset="summon"
              anchor="bottom-center"
              origin={() => {
                const bounds = summonDemo?.getBoundingClientRect()
                return bounds ? new DOMRect(bounds.x + bounds.width / 2, bounds.bottom, 0, 0) : null
              }}
              width={480}
              collapsed={
                <button
                  type="button"
                  class="flex items-center gap-2 px-3 py-1.5 text-xs"
                  onClick={() => setSummon(true)}
                >
                  <Icon name="sparkles" size={14} />
                  <span>3 changes to review</span>
                </button>
              }
            >
              <div class="flex flex-col gap-2 p-2">
                <div class="flex items-center px-1 text-xs">
                  <Icon name="sparkles" size={14} />
                  <span class="ml-2 flex-1">Ask in place</span>
                  <ToolbarButton
                    icon="x"
                    label="Minimize example"
                    size="xs"
                    onClick={() => setSummon(false)}
                  />
                </div>
                <Textarea
                  appearance="plain"
                  ariaLabel="Example message"
                  value={draft()}
                  onValueChange={setDraft}
                  placeholder="Ask the agent…"
                  rows={2}
                />
              </div>
            </MorphSurface>
          </div>
        </div>
      </div>
    </Card>
  )
}
