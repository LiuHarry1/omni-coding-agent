import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import { fileToAttachment, revokeAttachment } from './composer-attachments.js'
import {
  clearComposer,
  composerExtensions,
  ComposerImage,
  composerMessage,
  insertParts,
  mentionAt,
  readComposer,
  restoreComposer,
  textPart,
} from './composer-document.js'

const image = id => ({ type: 'image', id })
const remote = { type: 'image', url: '/sessions/s/uploads/restored.png' }
const chip = fileToAttachment(new File(['notes'], 'notes.txt'))

describe('inline composer', () => {
  let editor, images
  const message = (chips = []) =>
    composerMessage(editor.state.doc, images, chips)
  const insert = (...parts) => insertParts(editor.view, parts)
  const attach = name => {
    const att = fileToAttachment(
      new File(['pixels'], name, { type: 'image/png' }),
    )
    images.set(att.id, att)
    return att
  }

  beforeEach(() => {
    editor = new Editor({
      element: null,
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      extensions: [...composerExtensions, ComposerImage],
    })
    // Headless Tiptap does not install view plugins until mount.
    editor.registerPlugin(history())
    images = editor.storage.composerImage.images
  })

  afterEach(() => {
    editor.destroy()
    vi.restoreAllMocks()
  })

  it('round trips text, blank lines, adjacent images and trailing whitespace', () => {
    const local = attach('photo.png')
    const parts = [
      textPart('  <tag> 🗺️\n\n'),
      image(local.id),
      remote,
      textPart('\nafter \n'),
    ]
    insert(...parts)
    expect(message([chip])).toEqual({
      text: '<tag> 🗺️\n\n\nafter',
      attachments: [local, chip],
      parts,
    })
    expect(JSON.stringify(editor.getJSON())).not.toContain('blob:')
    const draft = message([chip])
    clearComposer(editor, draft.attachments)
    const restored = restoreComposer(editor.view, images, draft)
    expect(message(restored)).toEqual(draft)
    expect(images.get(local.id).file).toBe(local.file)
  })

  it('uses the legacy text for image-only sends but never adds it to parts', () => {
    const local = attach('shot.png')
    insert(image(local.id))
    expect(message()).toEqual({
      text: '(attached shot.png)',
      attachments: [local],
      parts: [image(local.id)],
    })
    editor.commands.undo()
    insert(remote)
    expect(message()).toEqual({
      text: '(attached image)',
      attachments: [],
      parts: [remote],
    })
    expect(message([chip]).text).toBe('(attached 2 files)')
  })

  it('leaves parts optional for plain text and non-image chips', () => {
    expect(message([chip])).toEqual({
      text: '(attached notes.txt)',
      attachments: [chip],
      parts: undefined,
    })
    insert(textPart('a\r\nb\rc'))
    expect(message()).toEqual({
      text: 'a\nb\nc',
      attachments: [],
      parts: undefined,
    })
    const chips = restoreComposer(editor.view, images, {
      text: '(attached notes.txt)',
      attachments: [chip],
    })
    expect(message(chips).text).toBe('a\nb\nc')
    expect(chips).toEqual([chip])
  })

  it('inserts hard breaks next to images and rejects missing local references', () => {
    insert(remote)
    editor.commands.setHardBreak()
    editor.commands.setHardBreak()
    insert(textPart('after'))
    expect(message().parts).toEqual([remote, textPart('\n\nafter')])
    insert(image('missing'))
    expect(message()).toBeNull()
  })

  it('inserts at the selection and keeps image identities across moves, deletion and undo/redo', () => {
    const a = attach('same.png')
    const b = attach('same.png')
    insert(textPart('ab'))
    editor.commands.setTextSelection(2)
    insert(image(a.id), image(b.id))
    expect(message().parts).toEqual([
      textPart('a'),
      image(a.id),
      image(b.id),
      textPart('b'),
    ])
    editor.commands.setNodeSelection(2)
    const { tr, selection } = editor.state
    editor.view.dispatch(
      tr.deleteSelection().replace(4, 4, selection.content()),
    )
    expect(message().attachments).toEqual([b, a])
    editor.commands.setNodeSelection(2)
    editor.commands.deleteSelection()
    expect(message().attachments).toEqual([a])
    editor.commands.undo()
    expect(message().attachments).toEqual([b, a])
    editor.commands.redo()
    expect(message().attachments).toEqual([a])
  })

  it('prepends failed parts without discarding newer edits or inserting fallback text', () => {
    const next = attach('new.png')
    insert(textPart('new draft'), image(next.id))
    const failed = fileToAttachment(new File(['old'], 'old.png'))
    const chips = restoreComposer(editor.view, images, {
      text: '(attached 2 files)',
      parts: [image(failed.id)],
      attachments: [failed, chip],
    })
    expect(message(chips)).toEqual({
      text: 'new draft',
      parts: [image(failed.id), textPart('\n\nnew draft'), image(next.id)],
      attachments: [failed, next, chip],
    })
    restoreComposer(editor.view, images, { text: 'queued' })
    expect(message().parts[0]).toEqual(textPart('queued\n\n'))
  })

  it('keeps quoted mention replacement inside its text run', () => {
    insert(remote, textPart('@"a b'), remote, textPart('after'))
    editor.commands.setTextSelection(5)
    const match = mentionAt(editor.state.selection)
    expect(match).toEqual({ token: '@"a b', startPos: 2, isQuoted: true })
    insertParts(editor.view, [textPart('@path ')], {
      from: match.startPos,
      to: match.startPos + match.token.length,
    })
    expect(message().parts).toEqual([
      remote,
      textPart('@path '),
      remote,
      textPart('after'),
    ])
  })

  it('drops undo history and releases only unsent previews on transfer', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const kept = attach('sent.png')
    const removed = attach('removed.png')
    insert(image(kept.id), image(removed.id))
    editor.commands.setNodeSelection(2)
    editor.commands.deleteSelection()
    clearComposer(editor, message().attachments)
    expect(editor.commands.undo()).toBe(false)
    expect(editor.commands.redo()).toBe(false)
    expect(readComposer(editor.state.doc).parts).toEqual([])
    expect(images.size).toBe(0)
    expect(revoke).toHaveBeenCalledExactlyOnceWith(removed.previewUrl)
    const unsent = attach('unsent.png')
    editor.destroy()
    expect(revoke).toHaveBeenCalledWith(unsent.previewUrl)
    expect(revoke).not.toHaveBeenCalledWith(kept.previewUrl)
    revokeAttachment(kept)
  })
})
