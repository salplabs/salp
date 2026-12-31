import { createSignal } from 'solid-js'
import {
  Button,
  Card,
  CommandRow,
  ListGroup,
  ListItem,
  ResultPanel,
  writeClipboardText
} from '@salplabs/ui'

/** A finished task: what it made, commands to try it, its files and next steps. */
export function ResultPanelExample() {
  const [last, setLast] = createSignal('')
  const copy = async (command: string) => {
    await writeClipboardText(command)
    setLast(command)
  }
  return (
    <Card title="Result panel" description="Shown in place of a form once its task is done.">
      <ResultPanel
        title="Created Mud Pig"
        subtitle="demo:mud_pig"
        description="A new entity from Pig. Wrote 3 files."
        actions={
          <>
            <Button tone="primary" variant="solid" icon="file-code">
              Open definition
            </Button>
            <Button icon="copy-plus">Create another from Pig</Button>
          </>
        }
      >
        <div class="flex flex-col gap-1.5">
          <CommandRow label="Summon it" command="/summon demo:mud_pig" onCopy={copy} />
          <CommandRow
            label="Give its spawn egg"
            command="/give @s demo:mud_pig_spawn_egg"
            onCopy={copy}
          />
        </div>
        <ListGroup>
          <ListItem
            density="compact"
            title="BP/entities/mud_pig.json"
            onActivate={() => setLast('Opened BP/entities/mud_pig.json')}
            activateLabel="Open BP/entities/mud_pig.json"
          />
          <ListItem
            density="compact"
            title="RP/texts/en_US.lang"
            onActivate={() => setLast('Opened RP/texts/en_US.lang')}
            activateLabel="Open RP/texts/en_US.lang"
          />
        </ListGroup>
        <p class="text-xs text-[var(--salp-text-muted)]" aria-live="polite">
          {last()}
        </p>
      </ResultPanel>
    </Card>
  )
}
