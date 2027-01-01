import { createEffect, createMemo, createSignal } from 'solid-js'
import { ColorPlane, Input, OpacitySlider } from '@salplabs/ui'
import { alphaPercentageToHex, parseHexColorInput } from '@salplabs/editor-texture'

export function TextureColorPicker(props: {
  color: string
  opacity: number
  min: number
  max: number
  disabled: boolean
  onColor(value: string): void
  onOpacity(value: number): void
}) {
  const [draft, setDraft] = createSignal('')
  const [focused, setFocused] = createSignal(false)
  const [invalid, setInvalid] = createSignal(false)
  let skipBlur = false
  const display = createMemo(
    () =>
      `${props.color.toUpperCase()}${props.opacity === 100 ? '' : alphaPercentageToHex(props.opacity).toUpperCase()}`
  )
  createEffect(
    () => ({ value: display(), focused: focused() }),
    value => {
      if (!value.focused) setDraft(value.value)
    }
  )
  const apply = (value: string) => {
    const parsed = parseHexColorInput(value)
    if (!parsed) {
      setInvalid(!!value.trim())
      return
    }
    props.onColor(parsed.color)
    if (parsed.opacity !== null && !props.disabled) props.onOpacity(parsed.opacity)
    setInvalid(false)
  }
  return (
    <div class="flex flex-col gap-2" role="group" aria-label="Texture color picker">
      <ColorPlane
        class="h-36"
        ariaLabel="Texture color"
        areaLabel="Color saturation and brightness"
        hueLabel="Color hue"
        value={props.color}
        onValueChange={props.onColor}
      />
      <OpacitySlider
        color={props.color}
        label="Opacity"
        ariaLabel="Color opacity"
        value={props.opacity}
        min={props.min}
        max={props.max}
        disabled={props.disabled}
        onValueChange={props.onOpacity}
      />
      <Input
        ariaLabel="Color hex value"
        label="Hex"
        value={draft()}
        invalid={invalid()}
        size="xs"
        onValueChange={value => {
          setDraft(value)
          setInvalid(false)
          const digits = value.trim().replace(/^['"`#]+|['"`]+$/g, '')
          if (digits.length === 6 || digits.length === 8) {
            const parsed = parseHexColorInput(value)
            if (parsed) {
              props.onColor(parsed.color)
              if (parsed.opacity !== null && !props.disabled) props.onOpacity(parsed.opacity)
            }
          }
        }}
        inputProps={{
          onFocus: () => setFocused(true),
          onBlur: event => {
            if (!skipBlur) apply(event.currentTarget.value)
            setFocused(false)
          },
          onKeyDown: event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              apply(event.currentTarget.value)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setDraft(display())
              setInvalid(false)
              // Blur is synchronous; the canceled draft has not published yet.
              skipBlur = true
              try {
                event.currentTarget.blur()
              } finally {
                skipBlur = false
              }
            }
          }
        }}
      />
    </div>
  )
}
