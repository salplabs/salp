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

// `Date.now()` and `performance.now()` read a clock, not shared state.
const isCurrentValue = node =>
  node.type === 'CallExpression'
    ? /[a-z]Now$/.test(node.callee.property?.name ?? node.callee.name)
    : !node.computed &&
      node.property.name === 'now' &&
      !/^(Date|performance)$/.test(node.object.name)

/** Solid runs the first argument of these again when a value that it read changes. */
const TRACKS =
  /^(createMemo|createEffect|createRenderEffect|createTrackedEffect|heldWhileHidden|whileShown)$/
/** Array methods that call their callback before they return. */
const ITERATES = /^(every|filter|find|findLast|flatMap|forEach|map|reduce|some|toSorted)$/

/** Whether Solid would run the code around `node` again if it read a signal there. */
const isTracked = node => {
  for (let at = node; at.parent; at = at.parent) {
    const { parent } = at
    if (parent.type === 'JSXExpressionContainer')
      return !/^(on[A-Z]|ref$)/.test(parent.parent.name?.name)
    if (!/Function/.test(at.type)) continue
    if (parent.type !== 'CallExpression') return false
    if (TRACKS.test(parent.callee.name)) return parent.arguments[0] === at
    if (!ITERATES.test(parent.callee.property?.name)) return false
  }
  return false
}

// A current value doesn't tell its readers about changes, so the view would keep the old one.
const noTrackedNow = defineRule({
  meta: {
    messages: {
      now: 'Nothing runs this again when the current value changes. Read the reactive one: `cell.value` instead of `cell.now`, `isDirty(path)` instead of `isDirtyNow(path)`.'
    }
  },
  create(context) {
    const check = node => {
      if (isCurrentValue(node) && isTracked(node)) context.report({ node, messageId: 'now' })
    }
    return { CallExpression: check, MemberExpression: check }
  }
})

const APP = '/apps/ide/app/'

// State and logic must work without the components that show them, which are in `ui` folders.
// What puts the app together loads them: its start, a window's session and the list of editors.
const noComponentInModel = defineRule({
  meta: {
    messages: {
      component:
        'State and logic know no components. Move this code into a `ui` folder, or pass in what it needs.',
      place: 'Components belong into a `ui` folder.'
    }
  },
  create(context) {
    const file = context.filename.replaceAll('\\', '/')
    const start = file.lastIndexOf(APP)
    if (start < 0) return {}
    const app = file.slice(0, start + APP.length)
    const isComponent = path => path.startsWith(app) && path.includes('/ui/', app.length)
    if (
      isComponent(file) ||
      /^(?:boot\/|session\/workbench\/|features\/editors\.ts$)/.test(file.slice(app.length))
    )
      return {}
    const check = node => {
      const path = node.source?.value
      if (typeof path !== 'string' || !/^(?:[~@]\/|\.)/.test(path)) return
      const target = /^[~@]\//.test(path)
        ? posix.join(app, path.slice(2))
        : posix.join(posix.dirname(file), path)
      if (isComponent(target)) context.report({ node, messageId: 'component' })
    }
    return {
      JSXElement: node => context.report({ node, messageId: 'place' }),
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

const noNativeTooltip = defineRule({
  meta: {
    messages: { title: 'Use the shared Tooltip or toolbar control for keyboard and pointer hints.' }
  },
  create(context) {
    const controls = new Set([
      'Button',
      'IconButton',
      'IconToggleButton',
      'ToggleButton',
      'ToolbarButton',
      'ToolbarToggleButton',
      'TreeRow',
      'FileTab',
      'Badge',
      'TabAction',
      'Kbd'
    ])
    return {
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== 'ImportDeclaration') continue
          for (const specifier of statement.specifiers)
            if (controls.has(specifier.imported?.name)) controls.add(specifier.local.name)
        }
      },
      JSXAttribute(node) {
        if (node.name.name !== 'title') return
        const tag = node.parent.name
        const name = tag.name ?? tag.property?.name
        if (name && (/^[a-z]/.test(name) || controls.has(name)))
          context.report({ node, messageId: 'title' })
      },
      CallExpression(node) {
        if (node.callee.property?.name === 'setAttribute' && node.arguments[0]?.value === 'title')
          context.report({ node, messageId: 'title' })
      }
    }
  }
})

export default definePlugin({
  meta: { name: 'salp' },
  rules: {
    'direct-editor-commands': directEditorCommands,
    'no-native-tooltip': noNativeTooltip,
    'no-class-list': noClassList,
    'no-component-in-model': noComponentInModel,
    'no-eager-desktop-import': noEagerDesktopImport,
    'no-row-spread': noRowSpread,
    'no-signal-tuple': noSignalTuple,
    'no-state-copy': noStateCopy,
    'no-tracked-now': noTrackedNow
  }
})
