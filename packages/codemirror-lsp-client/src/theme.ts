import { EditorView } from '@codemirror/view'
export const lspTheme = EditorView.baseTheme({
  '.cm-lsp-documentation': {
    padding: '0 7px',
    '& p, & pre': {
      margin: '2px 0'
    }
  },

  '.cm-lsp-signature-tooltip': {
    padding: '2px 6px',
    borderRadius: '2.5px',
    position: 'relative',
    maxWidth: '30em',
    maxHeight: '10em',
    overflowY: 'scroll',
    '& .cm-lsp-documentation': {
      padding: '0',
      fontSize: '80%'
    },
    '& .cm-lsp-signature-num': {
      fontFamily: 'monospace',
      position: 'absolute',
      left: '2px',
      top: '4px',
      fontSize: '70%',
      lineHeight: '1.3'
    },
    '& .cm-lsp-signature': {
      fontFamily: 'monospace',
      textIndent: '1em hanging'
    },
    '& .cm-lsp-active-parameter': {
      fontWeight: 'bold'
    }
  },
  '.cm-lsp-signature-multiple': {
    paddingLeft: '1.5em'
  },

  '.cm-lsp-diagnostic': {
    '& .cm-lsp-diagnostic-help': {
      marginTop: '4px',
      opacity: '0.85'
    },
    '& .cm-lsp-diagnostic-related': {
      margin: '4px 0 0',
      padding: '0 0 0 1em'
    },
    '& .cm-lsp-diagnostic-location': {
      background: 'none',
      border: 'none',
      padding: '0',
      font: 'inherit',
      fontFamily: 'monospace',
      color: 'inherit',
      textDecoration: 'underline',
      cursor: 'pointer'
    },
    '& .cm-lsp-diagnostic-docs': {
      display: 'inline-block',
      marginTop: '4px',
      color: 'inherit'
    }
  },

  '.cm-lsp-message button[type=submit]': {
    display: 'block'
  },

  '.cm-lsp-reference-panel': {
    fontFamily: 'monospace',
    whiteSpace: 'pre',
    padding: '3px 6px',
    maxHeight: '120px',
    overflow: 'auto',
    '& .cm-lsp-reference-file': {
      fontWeight: 'bold'
    },
    '& .cm-lsp-reference': {
      cursor: 'pointer',
      '&[aria-selected]': {
        backgroundColor: '#0077ee44'
      }
    },
    '& .cm-lsp-reference-line': {
      opacity: '0.7'
    }
  }
})
