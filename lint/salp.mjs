/** Repository lint rules that built-in Oxlint rules cannot express. */
import { posix } from 'node:path'
import { definePlugin, defineRule } from 'vite-plus/lint/plugins'

const DESKTOP = '@salplabs/ide-runtime/desktop'

const typeOnly = node =>
  node.importKind === 'type' ||
  node.exportKind === 'type' ||
  (node.specifiers?.length > 0 &&
    node.specifiers.every(
      specifier => specifier.importKind === 'type' || specifier.exportKind === 'type'
    ))

// The browser graph must not load the Tauri transport; native hosts import it dynamically.
const noEagerDesktopImport = defineRule({
  meta: {
    messages: {
      eager: `Eager ${DESKTOP} import; load the desktop transport with a native-host dynamic import.`
    }
  },
  create(context) {
    const check = node => {
      if (node.source?.value === DESKTOP && !typeOnly(node))
        context.report({ node, messageId: 'eager' })
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check
    }
  }
})

// Solid splits a list into its names each time it applies the element's attributes.
const noClassList = defineRule({
  meta: {
    messages: { list: 'Join class names with `classes(...)` from @salplabs/ui instead of a list.' }
  },
  create(context) {
    return {
      JSXAttribute(node) {
        const type = node.name.name === 'class' && node.value?.expression?.type
        if (type === 'ArrayExpression' || type === 'ObjectExpression')
          context.report({ node, messageId: 'list' })
      }
    }
  }
})

const isState = node =>
  node?.type === 'MemberExpression' && !node.computed && node.property.name === 'state'
const functionAround = node => {
  while (node && !/Function/.test(node.type)) node = node.parent
  return node
}

// The setup of a component or hook runs once, so a copy of `state` made there never updates.
const noStateCopy = defineRule({
  meta: {
    messages: { copy: 'Read the fields of `state` where they are used. A copy does not update.' }
  },
  create(context) {
    const check = (node, source) => {
      if (isState(source) && /^(use|create)?[A-Z]/.test(functionAround(node)?.id?.name))
        context.report({ node, messageId: 'copy' })
    }
    return {
      SpreadElement(node) {
        if (node.parent.type === 'ObjectExpression') check(node, node.argument)
      },
      VariableDeclarator(node) {
        if (node.id.type === 'ObjectPattern') check(node, node.init)
      }
    }
  }
})

// A spread puts all attributes of an element in one effect, which is too much for each row of a list.
const noRowSpread = defineRule({
  meta: {
    messages: {
      spread: 'Write the attributes of a row by name and pass the rest with `applyRest`.'
    }
  },
  create(context) {
    return {
      JSXSpreadAttribute(node) {
        if (
          node.argument.name === 'rest' &&
          node.parent.name.type === 'JSXIdentifier' &&
          /^[a-z]/.test(node.parent.name.name) &&
          /(Row|Option|Cell)$/.test(functionAround(node)?.id?.name)
        )
          context.report({ node, messageId: 'spread' })
      }
    }
  }
})

// `const busy = createSignal(false)` makes every reader write `busy[0]()`.
const noSignalTuple = defineRule({
  meta: {
    messages: {
      tuple:
        'Name both parts where you make the signal: `const [busy, setBusy] = createSignal(false)`.'
    }
  },
  create(context) {
    if (!context.sourceCode.text.includes('createSignal')) return {}
    const names = new Set()
    return {
      ImportSpecifier(node) {
        if (node.imported.name === 'createSignal') names.add(node.local.name)
      },
      CallExpression(node) {
        if (!names.has(node.callee.name)) return
        let { parent } = node
        while (/^TS|^Parenthesized/.test(parent.type)) parent = parent.parent
        if ((parent.id ?? parent.left)?.type !== 'ArrayPattern')
          context.report({ node, messageId: 'tuple' })
      }
    }
  }
})

const APP = '/apps/ide/app/'
const SOLID = '/apps/ide/solid/'

// State and logic must work without the components that show them.
const noSolidInApp = defineRule({
  meta: {
    messages: {
      solid:
        '`app/` holds state and logic and knows no components. Move this code to `solid/`, or pass in what it needs.'
    }
  },
  create(context) {
    const file = context.filename.replaceAll('\\', '/')
    const start = file.lastIndexOf(APP)
    if (start < 0) return {}
    const app = file.slice(0, start + APP.length)
    const solid = file.slice(0, start) + SOLID
    const check = node => {
      const path = node.source?.value
      if (typeof path !== 'string') return
      const target = /^[~@]\//.test(path)
        ? posix.join(app, path.slice(2))
        : posix.join(posix.dirname(file), path)
      if (target.startsWith(solid)) context.report({ node, messageId: 'solid' })
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
      TSImportType: check
    }
  }
})

const directEditorCommands = defineRule({
  meta: {
    messages: {
      direct: 'Call a typed action on the group or workspace instead of dispatching by name.'
    }
  },
  create(context) {
    return {
      Identifier(node) {
        if (node.name === '__exposed') context.report({ node, messageId: 'direct' })
      },
      CallExpression(node) {
        const name = node.callee.property?.name ?? node.callee.name
        if (name === 'emit' && typeof node.arguments[0]?.value === 'string')
          context.report({ node, messageId: 'direct' })
      }
    }
  }
})

export default definePlugin({
  meta: { name: 'salp' },
  rules: {
    'direct-editor-commands': directEditorCommands,
    'no-class-list': noClassList,
    'no-eager-desktop-import': noEagerDesktopImport,
    'no-row-spread': noRowSpread,
    'no-signal-tuple': noSignalTuple,
    'no-solid-in-app': noSolidInApp,
    'no-state-copy': noStateCopy
  }
})
