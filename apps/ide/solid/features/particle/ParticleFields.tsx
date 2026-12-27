import { Button, IconButton, PropertyRow, Select, Switch } from '@salpland/ui'
import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { useParticle } from './ParticleContext'
import { ParticleExpression } from './ParticleExpression'
import type { ValueProps } from './ParticleObjectValue'

type Read<T> = T | (() => T)
const read = <T,>(value: Read<T>): T => (typeof value === 'function' ? (value as () => T)() : value)

/**
 * Shared props for the leaf widgets (expressions, gradients, curves).
 * Pointer and label may be accessors; every prop is a getter, read where consumed.
 */
export function useValueProps(
  pointer: Read<string>,
  label: Read<string>
): Omit<ValueProps, 'value' | 'onChange'> {
  const context = useParticle()
  const document = context.studio.document
  return {
    get label() {
      return read(label)
    },
    get identity() {
      return `particle:${context.studio.partPath()}:${read(pointer)}`
    },
    get filePath() {
      return context.studio.partPath()
    },
    get readOnly() {
      return context.readOnly()
    },
    codeOptions: context.codeOptions,
    onGestureStart: document.beginGesture,
    onGestureEnd: document.endGesture
  }
}

export function FieldError(props: { pointer: string }) {
  const document = useParticle().studio.document
  return (
    <Show when={document.errors[props.pointer]}>
      {message => (
        <p role="alert" class="text-3xs text-[var(--salp-danger)]">
          {message()}
        </p>
      )}
    </Show>
  )
}

/** A labeled run of fields inside a section. */
export function ParticleGroup(props: {
  label: string
  actions?: JSX.Element
  children: JSX.Element
}) {
  return (
    <div role="group" aria-label={props.label} class="space-y-1.5 pt-1">
      <div class="flex h-5 items-center gap-1">
        <span class="min-w-0 flex-1 truncate text-2xs font-medium text-[var(--salp-text)]">
          {props.label}
        </span>
        {props.actions}
      </div>
      {props.children}
    </div>
  )
}

/** A sentence that explains why something has no effect, with the fix beside it. */
export function ParticleHint(props: { children: JSX.Element; action?: string; onAction?(): void }) {
  const context = useParticle()
  return (
    <div class="flex items-center gap-2 text-2xs text-[var(--salp-text-muted)]">
      <p class="min-w-0 flex-1">{props.children}</p>
      <Show when={props.action}>
        {label => (
          <Button
            label={label()}
            size="xs"
            variant="soft"
            disabled={context.readOnly()}
            onClick={() => props.onAction?.()}
          />
        )}
      </Show>
    </div>
  )
}

export function ParticleToggleField(props: {
  pointer: string
  label: string
  fallback?: boolean
  description?: JSX.Element
}) {
  const context = useParticle()
  const value = () => {
    const raw = context.studio.document.value(props.pointer)
    return typeof raw === 'boolean' ? raw : (props.fallback ?? false)
  }
  return (
    <Switch
      label={props.label}
      description={props.description}
      size="sm"
      checked={value()}
      readOnly={context.readOnly()}
      onCheckedChange={checked => void context.studio.document.write(props.pointer, checked)}
    />
  )
}

/** Adds or removes a whole component, for parts that are on or off. */
export function ParticleComponentSwitch(props: {
  component: string
  label: string
  description?: JSX.Element
  /** What to write when it is turned on; an empty component by default. */
  setting?: string
}) {
  const context = useParticle()
  const document = context.studio.document
  const pointer = () => `/particle_effect/components/minecraft:${props.component}`
  return (
    <Switch
      label={props.label}
      description={props.description}
      size="sm"
      checked={document.value(pointer()) !== undefined}
      readOnly={context.readOnly()}
      onCheckedChange={on =>
        void document.edit(
          !on
            ? { kind: 'removeComponent', component: props.component }
            : props.setting
              ? { kind: 'addSetting', setting: props.setting }
              : { kind: 'set', pointer: pointer(), value: {} }
        )
      }
    />
  )
}

export function ParticleChoiceField(props: {
  pointer: string
  label: string
  options: readonly { label: string; value: string }[]
  fallback: string
}) {
  const context = useParticle()
  const value = () => {
    const raw = context.studio.document.value(props.pointer)
    return typeof raw === 'string' ? raw : props.fallback
  }
  return (
    <PropertyRow label={props.label}>
      <Select
        ariaLabel={props.label}
        size="xs"
        class="min-w-0 flex-1"
        value={value()}
        options={
          props.options.some(option => option.value === value())
            ? props.options
            : [{ value: value(), label: value() }, ...props.options]
        }
        disabled={context.readOnly()}
        onValueChange={next => next && void context.studio.document.write(props.pointer, next)}
      />
    </PropertyRow>
  )
}

/** Semicolon-separated Molang statements, such as setup code. */
export function ParticleScriptField(props: {
  pointer: string
  label: string
  when: string
  onRemove(): void
}) {
  const context = useParticle()
  const leaf = useValueProps(
    () => props.pointer,
    () => props.label
  )
  const value = () => {
    const raw = context.studio.document.value(props.pointer)
    return Array.isArray(raw) ? raw.join('; ') : typeof raw === 'string' ? raw : ''
  }
  return (
    <ParticleGroup
      label={props.label}
      actions={
        <>
          <span class="shrink-0 text-3xs text-[var(--salp-text-dimmed)]">{props.when}</span>
          <IconButton
            label={`Remove ${props.label.toLowerCase()}`}
            icon="x"
            size="xs"
            variant="ghost"
            disabled={context.readOnly()}
            onClick={() => props.onRemove()}
          />
        </>
      }
    >
      <ParticleExpression
        {...leaf}
        value={value()}
        onChange={next => {
          const text = String(next).trim()
          void (text
            ? context.studio.document.writeExpression(props.pointer, text)
            : context.studio.document.write(props.pointer, ''))
        }}
      />
      <FieldError pointer={props.pointer} />
    </ParticleGroup>
  )
}
