import { describe, expect, it } from 'vitest'
import {
  displayDialogueText,
  formatStructuredCommand,
  parseStructuredCommand,
  parseDialogueModel,
  parseLangFileKeys,
  quoteCommandArg,
  removeDialogueSceneReferences,
  renameDialogueSceneReferences,
  renderDialogueText,
  tokenizeCommand,
  transitionFromCommand,
  updateStructuredCommandTarget,
  validateDialogueDocument
} from './dialogueModel'
import type { DialogueDocument } from './types'

describe('dialogue model', () => {
  it('normalizes scenes and preserves Bedrock raw text components', () => {
    const model = parseDialogueModel({
      format_version: '1.20.80',
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            text: {
              rawtext: [
                { text: 'Hello ' },
                { selector: '@initiator' },
                { score: { name: '*', objective: 'coins' } }
              ]
            }
          }
        ]
      }
    })

    expect(model.scenes[0]?.scene_tag).toBe('intro')
    expect(model.scenes[0]?.text).toEqual({
      rawtext: [
        { text: 'Hello ' },
        { selector: '@initiator' },
        { score: { name: '*', objective: 'coins' } }
      ]
    })
    expect(displayDialogueText(model.scenes[0]?.text)).toBe('Hello ⟦@initiator⟧⟦score⟧')
  })

  it('reads change commands without the optional players argument', () => {
    expect(parseStructuredCommand('/dialogue change @s lore')).toEqual({
      action: 'change',
      npc: '@s',
      target: 'lore',
      player: ''
    })
    expect(
      formatStructuredCommand({ action: 'change', npc: '@s', player: '', target: 'lore' })
    ).toBe('/dialogue change @s lore')
  })

  it('extracts open and change scene targets from native commands', () => {
    expect(
      transitionFromCommand('/dialogue open @e[type=npc,c=1] @initiator castle:market', 0)
    ).toMatchObject({
      action: 'open',
      target: 'castle:market',
      commandIndex: 0
    })
    expect(transitionFromCommand('dialogue change @s castle:entry @initiator', 2)).toMatchObject({
      action: 'change',
      target: 'castle:entry',
      commandIndex: 2
    })
    expect(transitionFromCommand('/say hello', 0)).toBeNull()
  })

  it('reports duplicate tags, invalid targets, and the button limit', () => {
    const document = {
      format_version: '1.20.80',
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            buttons: Array.from({ length: 7 }, (_, index) => ({
              name: `Choice ${index}`,
              commands: ['/dialogue open @s @initiator missing']
            }))
          },
          { scene_tag: 'intro' }
        ]
      }
    }
    const diagnostics = validateDialogueDocument(document)
    expect(diagnostics.some(diagnostic => diagnostic.message.includes('Duplicate scene tag'))).toBe(
      true
    )
    expect(diagnostics.some(diagnostic => diagnostic.message.includes('at most six'))).toBe(true)
    expect(diagnostics.some(diagnostic => diagnostic.message.includes('does not exist'))).toBe(true)
  })

  it('does not diagnose an omitted button URL when the button has commands', () => {
    const diagnostics = validateDialogueDocument({
      format_version: '1.20.80',
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            buttons: [{ name: 'Continue', commands: ['/say continue'] }]
          }
        ]
      }
    })

    expect(diagnostics.some(diagnostic => diagnostic.message.includes('Button URL'))).toBe(false)
    expect(diagnostics.some(diagnostic => diagnostic.message.includes('commands or a URL'))).toBe(
      false
    )
  })

  it('validates the original source shape instead of hiding malformed roots', () => {
    const model = parseDialogueModel({ format_version: '1.20.80' })
    expect(
      model.diagnostics.some(diagnostic =>
        diagnostic.message.includes('Missing minecraft:npc_dialogue')
      )
    ).toBe(true)

    const malformed = parseDialogueModel({
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            text: { rawtext: [{ score: { name: '*' } }] }
          }
        ]
      }
    })
    expect(
      malformed.diagnostics.some(diagnostic => diagnostic.message.includes('format_version'))
    ).toBe(true)
    expect(
      malformed.diagnostics.some(diagnostic => diagnostic.message.includes('score rawtext'))
    ).toBe(true)
  })

  it('tokenizes quoted arguments and round-trips escapes', () => {
    expect(tokenizeCommand('/dialogue open @s @initiator "my scene"')).toEqual([
      'dialogue',
      'open',
      '@s',
      '@initiator',
      'my scene'
    ])
    expect(tokenizeCommand('dialogue open @s @p "say \\"hi\\""')).toEqual([
      'dialogue',
      'open',
      '@s',
      '@p',
      'say "hi"'
    ])
    expect(tokenizeCommand('dialogue open @s @p "unclosed')).toEqual([
      'dialogue',
      'open',
      '@s',
      '@p',
      'unclosed'
    ])
    expect(quoteCommandArg('plain')).toBe('plain')
    expect(quoteCommandArg('has space')).toBe('"has space"')
    expect(quoteCommandArg('say "hi"')).toBe('"say \\"hi\\""')
  })

  it('renders preview values and edits native command targets structurally', () => {
    expect(
      renderDialogueText(
        {
          rawtext: [
            { selector: '@initiator' },
            { text: ' has ' },
            { score: { name: '*', objective: 'coins' } }
          ]
        },
        {
          initiator: 'Alex',
          scores: { coins: 12 }
        }
      )
    ).toBe('Alex has 12')
    expect(
      renderDialogueText(
        { rawtext: [{ translate: 'dialogue.player', with: ['Alex'] }] },
        {
          translations: { 'dialogue.player': 'Hello %s' }
        }
      )
    ).toBe('Hello Alex')
    expect(parseStructuredCommand('/dialogue open @s @initiator intro')).toEqual({
      action: 'open',
      npc: '@s',
      player: '@initiator',
      target: 'intro'
    })
    expect(
      formatStructuredCommand({ action: 'change', npc: '@s', player: '@initiator', target: 'shop' })
    ).toBe('/dialogue change @s shop @initiator')
    expect(updateStructuredCommandTarget('/dialogue open @s @initiator intro', 'shop')).toBe(
      '/dialogue open @s @initiator shop'
    )
    expect(parseStructuredCommand('/dialogue open @s @initiator "my scene"')).toEqual({
      action: 'open',
      npc: '@s',
      player: '@initiator',
      target: 'my scene'
    })
    expect(
      formatStructuredCommand({
        action: 'open',
        npc: '@s',
        player: '@initiator',
        target: 'my scene'
      })
    ).toBe('/dialogue open @s @initiator "my scene"')
    expect(
      formatStructuredCommand({
        action: 'change',
        npc: '@s',
        player: '@initiator',
        target: 'castle:market'
      })
    ).toBe('/dialogue change @s castle:market @initiator')
  })

  it('accepts string substitutions in rawtext with values', () => {
    const diagnostics = validateDialogueDocument({
      format_version: '1.20.80',
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            text: {
              rawtext: [{ translate: 'dialogue.greeting', with: ['Alex'] }, { with: ['Alex'] }]
            }
          }
        ]
      }
    })

    expect(diagnostics.some(diagnostic => diagnostic.message.includes('with value'))).toBe(false)
  })

  it('parses Minecraft .lang keys for autocomplete', () => {
    expect(parseLangFileKeys('# comment\ndialogue.hello=Hello\n  dialogue.bye = Bye \n')).toEqual([
      'dialogue.hello',
      'dialogue.bye'
    ])
  })

  it('keeps new choices in commands mode across unrelated tag edits', () => {
    const scene = { scene_tag: 'intro', buttons: [{ name: 'New choice', commands: [] }] }
    const document = { 'minecraft:npc_dialogue': { scenes: [scene] } }
    renameDialogueSceneReferences(document, 'shop', 'store')
    expect(scene.buttons[0]?.commands).toEqual([])
    removeDialogueSceneReferences(document, 'store')
    expect(scene.buttons[0]?.commands).toEqual([])
  })

  it('renames and removes scene references without touching unrelated commands', () => {
    const document = {
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'intro',
            on_open_commands: ['/dialogue open @s @initiator shop'],
            buttons: [{ commands: ['/dialogue change @s intro @initiator', '/say keep'] }]
          },
          { scene_tag: 'shop' }
        ]
      }
    } as DialogueDocument
    expect(renameDialogueSceneReferences(document, 'intro', 'start')).toBe(1)
    expect(document['minecraft:npc_dialogue'].scenes?.[0]?.buttons?.[0]?.commands?.[0]).toBe(
      '/dialogue change @s start @initiator'
    )
    expect(removeDialogueSceneReferences(document, 'shop')).toBe(1)
    expect(document['minecraft:npc_dialogue'].scenes?.[0]?.on_open_commands).toBeUndefined()
  })
})
