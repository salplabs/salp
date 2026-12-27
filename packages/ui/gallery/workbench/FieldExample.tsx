import { createSignal } from 'solid-js'
import {
  NumberScrubField,
  Card,
  ColorField,
  Field,
  Icon,
  Input,
  Select,
  Textarea
} from '@salpland/ui'
import { useWorkbenchModel } from './model'

export function FieldExample() {
  const {
    name,
    setName,
    identifier,
    setIdentifier,
    description,
    setDescription,
    number,
    setNumber,
    color,
    setColor
  } = useWorkbenchModel()
  const [step, setStep] = createSignal(16)
  return (
    <>
      <Card title="Project details" description="Clear labels, quiet help, and useful validation.">
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <Input
            label="Project name"
            value={name()}
            onValueChange={setName}
            leading={<Icon name="folder" />}
            clearable
            description="This is how your project appears in the Library."
          />
          <Field
            label="Identifier"
            required
            error={
              !identifier().includes(':')
                ? 'Add a namespace, for example forest:custom_block.'
                : undefined
            }
          >
            <Input
              value={identifier()}
              onValueChange={setIdentifier}
              leading={<Icon name="brackets" />}
            />
          </Field>
          <ColorField label="Accent color" value={color()} onValueChange={setColor} />
          <Textarea
            label="Description"
            value={description()}
            onValueChange={setDescription}
            rows={2}
            autoResize
            maxRows={4}
          />
          <div class="salp-gallery-columns grid grid-cols-2 gap-5 max-md:grid-cols-1">
            <div class="space-y-3">
              <NumberScrubField
                label="Texture size"
                size="md"
                value={number()}
                onValueChange={setNumber}
                min={1}
                max={4096}
                step={step()}
                description="Drag the handle or press the arrow keys; Shift ×10, Alt ×0.1."
              />
              <Select
                label="Step"
                value={String(step())}
                options={[
                  { value: '0.25', label: '0.25' },
                  { value: '1', label: '1' },
                  { value: '16', label: '16' }
                ]}
                onValueChange={value => {
                  if (value !== null) setStep(Number(value))
                }}
              />
            </div>
            <Input
              label="Project type"
              value="Minecraft Bedrock"
              onValueChange={() => {}}
              readOnly
            />
          </div>
        </div>
      </Card>
    </>
  )
}
