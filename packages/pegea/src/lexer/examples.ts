import {
  defineLanguage,
  FUNCTION,
  PROPERTY,
  TYPE,
  NUMBER,
  endOfSpace,
  endOfNumber,
  isDigit,
  type LexerSpec
} from './index'

const comments = { line: '//', block: ['/*', '*/'] } as const
const double = { quote: '"', escape: '\\' } as const
const single = { quote: "'", escape: '\\' } as const

/** Bedrock shaders and small scripts used to generate pack content. */
export const glsl = {
  comments,
  brackets: '{}[]()',
  keywords:
    'uniform varying attribute in out inout const if else for while do break continue return discard struct precision highp mediump lowp',
  types: 'void bool int float vec2 vec3 vec4 mat2 mat3 mat4 sampler2D',
  constants: 'true false',
  numbers: true,
  operators: '+-*/%=!<>&|^~?:'
} as const satisfies LexerSpec

export const squirrel = {
  comments,
  strings: [double, single],
  brackets: '{}[]()',
  keywords:
    'base break case catch class clone const continue default delete do else enum extends for foreach function if in instanceof local resume return switch throw try typeof while yield',
  constants: 'true false null',
  numbers: true,
  operators: '+-*/%=!<>&|^~?:'
} as const satisfies LexerSpec

export const jsonSpec = defineLanguage({
  name: 'JSON',
  comments,
  strings: [double],
  brackets: '{}[]',
  keywords: 'true false null',
  propertyStrings: true,
  numbers: true,
  triggers: {
    '-': (text, at, runs) => {
      if (!isDigit(text.charCodeAt(at + 1))) return at + 1
      const end = endOfNumber(text, at + 1)
      runs.add(at, end, NUMBER)
      return end
    }
  }
})

const namespaces = new Set(
  'query q variable v temp t context c math geometry material texture array'.split(' ')
)
export const molangSpec = defineLanguage({
  name: 'Molang',
  comments: { line: '//' },
  strings: [{ quote: "'" }],
  brackets: '(){}[]',
  keywords: 'return loop for_each break continue this',
  constants: 'true false',
  operators: '=-+*/<>!?:&|',
  numbers: true,
  caseInsensitive: true,
  wordRole(text, from, to, before, after) {
    let previous = from
    while (before === 32) before = text.charCodeAt(--previous - 1)
    if (before === 46) return text.charCodeAt(endOfSpace(text, to)) === 40 ? FUNCTION : PROPERTY
    return after === 46 && namespaces.has(text.slice(from, to).toLowerCase()) ? TYPE : 0
  }
})
