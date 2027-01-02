import { isJsonObject as isRecord } from '@salplabs/json-source'
import { error, type ExtensionError } from './extensionJson'

type ThemeColorValue = string | Record<string, string>

export type ThemeDocument = {
  schemaVersion: 1
  mode: 'light' | 'dark'
  ui: Record<string, ThemeColorValue>
  editor: {
    background: string
    foreground: string
    selection: string
    activeLine: string
    cursor: string
    gutter: string
    /** Underline of clickable document links; defaults to the UI accent. */
    link?: string
    syntax: Record<string, string>
    /** Bracket pair colors by nesting depth, outermost first; deeper pairs cycle. */
    brackets?: string[]
  }
  /**
   * Soft light behind the workbench chrome: `glow` sits top-left, `glowFar` bottom-right.
   * `transparent` turns one off. `salp` and `salpFar` color the salp chain of the welcome screen
   * from top to bottom, and default to the opaque colors of the glows.
   */
  chrome?: Partial<Record<(typeof CHROME_ROLES)[number], string>>
}

const CHROME_ROLES = ['glow', 'glowFar', 'salp', 'salpFar'] as const
const COLOR_NAME = /^[a-z]+$/i
const COLOR_FUNCTION = /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\([^{};]+\)$/i
const HEX_COLOR = /^#[0-9a-f]{3,8}$/i
const PALETTE_KEY = /^(?:50|100|200|300|400|500|600|700|800|900|950)$/

const UI_THEME_ROLES = [
  'background',
  'backgroundMuted',
  'backgroundElevated',
  'backgroundAccented',
  'backgroundInverted',
  'border',
  'borderMuted',
  'borderAccented',
  'borderInverted',
  'text',
  'textMuted',
  'textToned',
  'textHighlighted',
  'textInverted',
  'primary',
  'secondary',
  'success',
  'info',
  'warning',
  'error'
]

const EDITOR_SYNTAX_ROLES = [
  'comment',
  'name',
  'type',
  'property',
  'function',
  'string',
  'number',
  'keyword',
  'operator',
  'punctuation',
  'meta',
  'invalid'
]

/** Bracket pair colors a theme sets, one per depth before the colors cycle. */
const EDITOR_BRACKET_COLOR_COUNT = 3

function validColor(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('{') || trimmed.includes('}') || trimmed.includes(';')) {
    return false
  }
  return HEX_COLOR.test(trimmed) || COLOR_FUNCTION.test(trimmed) || COLOR_NAME.test(trimmed)
}

function validateColorValue(value: unknown, path: string): ExtensionError[] {
  if (typeof value === 'string') {
    return validColor(value) ? [] : [error('Invalid CSS color.', path)]
  }
  if (!isRecord(value)) {
    return [error('Expected a CSS color or palette object.', path)]
  }
  const errors: ExtensionError[] = []
  for (const [key, color] of Object.entries(value)) {
    if (!PALETTE_KEY.test(key)) {
      errors.push(error(`Invalid palette key '${key}'.`, `${path}.${key}`))
      continue
    }
    if (typeof color !== 'string' || !validColor(color)) {
      errors.push(error('Invalid CSS color.', `${path}.${key}`))
    }
  }
  return errors
}

export function validateTheme(
  value: unknown,
  path: string
): { document: ThemeDocument | null; errors: ExtensionError[] } {
  if (!isRecord(value)) {
    return { document: null, errors: [error('Theme must be a JSON object.', path)] }
  }
  const errors: ExtensionError[] = []
  if (value.schemaVersion !== 1) {
    errors.push(error('Theme schemaVersion must be 1.', `${path}.schemaVersion`))
  }
  if (value.mode !== 'light' && value.mode !== 'dark') {
    errors.push(error("Theme mode must be 'light' or 'dark'.", `${path}.mode`))
  }
  if (!isRecord(value.ui)) {
    errors.push(error('Theme ui must be an object.', `${path}.ui`))
  } else {
    for (const [role, color] of Object.entries(value.ui)) {
      if (!UI_THEME_ROLES.includes(role)) {
        errors.push(error(`Unsupported UI theme role '${role}'.`, `${path}.ui.${role}`))
        continue
      }
      errors.push(...validateColorValue(color, `${path}.ui.${role}`))
    }
  }

  const editor = value.editor
  if (!isRecord(editor)) {
    errors.push(error('Theme editor must be an object.', `${path}.editor`))
  } else {
    for (const key of ['background', 'foreground', 'selection', 'activeLine', 'cursor', 'gutter']) {
      if (typeof editor[key] !== 'string' || !validColor(editor[key])) {
        errors.push(error(`Editor ${key} must be a CSS color.`, `${path}.editor.${key}`))
      }
    }
    if (
      editor.link !== undefined &&
      (typeof editor.link !== 'string' || !validColor(editor.link))
    ) {
      errors.push(error('Editor link must be a CSS color.', `${path}.editor.link`))
    }
    if (!isRecord(editor.syntax)) {
      errors.push(error('Theme editor.syntax must be an object.', `${path}.editor.syntax`))
    } else {
      for (const [role, color] of Object.entries(editor.syntax)) {
        if (!EDITOR_SYNTAX_ROLES.includes(role)) {
          errors.push(
            error(`Unsupported editor syntax role '${role}'.`, `${path}.editor.syntax.${role}`)
          )
        } else if (typeof color !== 'string' || !validColor(color)) {
          errors.push(error('Invalid CSS color.', `${path}.editor.syntax.${role}`))
        }
      }
    }
    if (editor.brackets !== undefined) {
      if (
        !Array.isArray(editor.brackets) ||
        editor.brackets.length !== EDITOR_BRACKET_COLOR_COUNT
      ) {
        errors.push(
          error(
            `Theme editor.brackets must list ${EDITOR_BRACKET_COLOR_COUNT} CSS colors.`,
            `${path}.editor.brackets`
          )
        )
      } else {
        editor.brackets.forEach((color: unknown, index) => {
          if (typeof color !== 'string' || !validColor(color))
            errors.push(error('Invalid CSS color.', `${path}.editor.brackets.${index}`))
        })
      }
    }
  }

  const chrome = value.chrome
  if (chrome !== undefined) {
    if (!isRecord(chrome)) {
      errors.push(error('Theme chrome must be an object.', `${path}.chrome`))
    } else {
      for (const [key, color] of Object.entries(chrome)) {
        if (!(CHROME_ROLES as readonly string[]).includes(key))
          errors.push(error(`Unsupported chrome role '${key}'.`, `${path}.chrome.${key}`))
        else if (typeof color !== 'string' || !validColor(color))
          errors.push(error('Invalid CSS color.', `${path}.chrome.${key}`))
      }
    }
  }

  if (errors.length > 0) {
    return { document: null, errors }
  }
  return {
    document: value as unknown as ThemeDocument,
    errors: []
  }
}
