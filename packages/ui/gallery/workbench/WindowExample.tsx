import { createSignal } from 'solid-js'
import {
  Button,
  Card,
  Input,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow,
  SettingsPageHeader,
  SidebarWindow,
  Switch,
  Window
} from '@salplabs/ui'

export function WindowExample() {
  const [open, setOpen] = createSignal<'window' | 'sidebar' | null>(null)
  const [page, setPage] = createSignal('appearance')
  const [choice, setChoice] = createSignal<string | null>('system')
  const [wrap, setWrap] = createSignal(false)
  const [spacing, setSpacing] = createSignal('comfortable')
  return (
    <Card
      title="Application windows"
      description="Shared neutral chrome, owned focus, nested pickers, and controlled navigation."
    >
      <div class="flex gap-2">
        <Button variant="soft" icon="app-window" onClick={() => setOpen('window')}>
          Open window
        </Button>
        <Button variant="soft" icon="panel-left" onClick={() => setOpen('sidebar')}>
          Sidebar window
        </Button>
      </div>
      <Window
        title="Project details"
        description="A reusable application window with quiet, neutral chrome."
        icon="folder"
        open={open() === 'window'}
        onOpenChange={value => {
          if (!value) setOpen(null)
        }}
      >
        <div class="space-y-4">
          <Input label="Name" value="Forest expansion" onValueChange={() => {}} />
          <Select
            label="Theme"
            value={choice()}
            onValueChange={setChoice}
            options={[
              { value: 'system', label: 'System' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' }
            ]}
          />
          <div class="flex justify-end">
            <Button tone="primary" onClick={() => setOpen(null)}>
              Done
            </Button>
          </div>
        </div>
      </Window>
      <SidebarWindow
        title="Preferences"
        icon="settings"
        open={open() === 'sidebar'}
        onOpenChange={value => {
          if (!value) setOpen(null)
        }}
        elements={[
          {
            type: 'category',
            id: 'general',
            label: 'General',
            open: true,
            items: [
              { type: 'item', id: 'appearance', label: 'Appearance', icon: 'palette', badge: 2 },
              { type: 'item', id: 'editor', label: 'Editor', icon: 'text-cursor-input' },
              { type: 'item', id: 'disabled', label: 'Unavailable', icon: 'cloud', disabled: true }
            ]
          }
        ]}
        value={page()}
        onValueChange={setPage}
      >
        <SettingsPageHeader
          icon={page() === 'appearance' ? 'palette' : 'text-cursor-input'}
          eyebrow="General"
          title={page() === 'appearance' ? 'Appearance' : 'Editor'}
          description="Setting rows pair an explanation with one control; modified rows show a marker and reset action."
        />
        <SettingGroup title="Display">
          <SettingRow
            label="Color mode"
            description="Follow the system or choose a fixed mode."
            modified={choice() !== 'system'}
            onReset={() => setChoice('system')}
          >
            <Select
              ariaLabel="Color mode"
              class="w-44"
              value={choice()}
              onValueChange={setChoice}
              options={[
                { value: 'system', label: 'System' },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' }
              ]}
            />
          </SettingRow>
          <SettingRow
            label="Word wrap"
            description="Wrap long lines at the edge of the editor."
            modified={wrap()}
            onReset={() => setWrap(false)}
          >
            <Switch ariaLabel="Word wrap" checked={wrap()} onCheckedChange={setWrap} />
          </SettingRow>
          <SettingRow
            label="Line spacing"
            modified={spacing() !== 'comfortable'}
            onReset={() => setSpacing('comfortable')}
          >
            <SegmentedControl
              label="Line spacing"
              layout="fill"
              value={spacing()}
              onValueChange={setSpacing}
              options={[
                { value: 'compact', label: 'Compact' },
                { value: 'comfortable', label: 'Comfortable' },
                { value: 'relaxed', label: 'Relaxed' }
              ]}
            />
          </SettingRow>
        </SettingGroup>
      </SidebarWindow>
    </Card>
  )
}
