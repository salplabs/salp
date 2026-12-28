import { describe, expect, it } from 'vite-plus/test'
import { requestWorkspaceSymbols } from './documentSymbols'
import { answeringConnection } from './lspRequestsTesting'

function scriptedConnection(result: unknown) {
  const sent: Array<{ method: string; params: unknown }> = []
  return { sent, connection: answeringConnection(result, request => sent.push(request)) }
}

describe('requestWorkspaceSymbols', () => {
  it('maps workspace symbols to 1-based project positions and drops foreign URIs', async () => {
    const { connection, sent } = scriptedConnection([
      {
        name: 'demo:zombie',
        kind: 5,
        containerName: 'BP/entities/zombie.json',
        location: {
          uri: 'file:///p/BP/entities/zombie.json',
          range: { start: { line: 3, character: 36 } }
        }
      },
      {
        name: 'outside',
        kind: 12,
        location: {
          uri: 'file:///elsewhere/a.mcfunction',
          range: { start: { line: 0, character: 0 } }
        }
      }
    ])
    const symbols = await requestWorkspaceSymbols(connection, 'zom', uri =>
      uri.startsWith('file:///p/') ? uri.slice('file:///p/'.length) : null
    )
    expect(sent).toEqual([{ method: 'workspace/symbol', params: { query: 'zom' } }])
    expect(symbols).toEqual([
      { name: 'demo:zombie', kind: 5, path: 'BP/entities/zombie.json', line: 4, column: 37 }
    ])
  })

  it('treats a non-array result as no symbols', async () => {
    const { connection } = scriptedConnection(null)
    await expect(requestWorkspaceSymbols(connection, '', () => 'a')).resolves.toEqual([])
  })
})
