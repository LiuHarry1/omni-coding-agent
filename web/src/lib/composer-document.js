import { Node } from '@tiptap/core'
import HardBreak from '@tiptap/extension-hard-break'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { UndoRedo } from '@tiptap/extensions'
import { closeHistory } from '@tiptap/pm/history'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { extractCompletionToken } from './at-mention.js'
import { revokeAttachments } from './composer-attachments.js'

// One textblock: every newline and every image occupies exactly one position.
const Doc = Node.create({ name: 'doc', topNode: true, content: 'paragraph' })

export const ComposerImage = Node.create({
  name: 'composerImage',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { id: { default: null }, url: { default: null } }
  },
  // Internal drags carry the actual node in a ProseMirror slice. Don't export
  // File references or accept arbitrary image markup from the clipboard.
  renderHTML() {
    return ['span', '[image]']
  },
  addStorage() {
    return { images: new Map() }
  },
  onDestroy() {
    revokeAttachments(this.storage.images.values())
    this.storage.images.clear()
  },
})

export const composerExtensions = [Doc, Paragraph, Text, HardBreak, UndoRedo]

export function textPart(text) {
  return { type: 'text', text }
}

export function inlineNodes(schema, parts) {
  const nodes = []
  for (const part of parts) {
    if (part.type === 'image') {
      const attrs = part.id ? { id: part.id } : { url: part.url }
      nodes.push(schema.nodes.composerImage.create(attrs))
    } else if (part.type === 'text') {
      const lines = part.text.split(/\r\n?|\n/)
      lines.forEach((line, index) => {
        if (index) nodes.push(schema.nodes.hardBreak.create())
        if (line) nodes.push(schema.text(line))
      })
    }
  }
  return nodes
}

// All input paths use literal text (including pasted HTML-looking code).
export function insertParts(view, parts, range = view.state.selection) {
  const { state } = view
  const nodes = inlineNodes(state.schema, parts)
  // A browser "select all" can encompass the wrapping paragraph.
  const from = Math.max(1, range.from)
  const to = Math.min(state.doc.content.size - 1, range.to)
  const tr = closeHistory(state.tr).replaceWith(from, to, nodes)
  const end = from + nodes.reduce((length, node) => length + node.nodeSize, 0)
  tr.setSelection(TextSelection.create(tr.doc, range.cursor ?? end))
  view.dispatch(tr.scrollIntoView())
  // Keep typing right after a paste separate from undoing the paste.
  view.dispatch(closeHistory(view.state.tr))
}

// Limit completion to the contiguous text at the caret. Even an unterminated
// quoted mention must never consume an adjacent image or the next line.
export function mentionAt(selection) {
  if (!selection.empty) return null
  const { $from } = selection
  const left = $from.nodeBefore?.text ?? ''
  const right = $from.nodeAfter?.text ?? ''
  const match = extractCompletionToken(left + right, left.length, true)
  if (!match?.token.startsWith('@')) return null
  return { ...match, startPos: $from.pos - left.length + match.startPos }
}

export function readComposer(doc) {
  const parts = []
  let imageCount = 0
  let text = ''
  doc.firstChild.forEach(node => {
    if (node.type.name === 'composerImage') {
      const { id, url } = node.attrs
      parts.push(id ? { type: 'image', id } : { type: 'image', url })
      imageCount++
    } else {
      const value = node.isText ? node.text : '\n'
      text += value
      const prev = parts.at(-1)
      if (prev?.type === 'text') prev.text += value
      else parts.push(textPart(value))
    }
  })
  return { text, imageCount, parts }
}

function describeAttachments(count, name) {
  return count === 1
    ? `(attached ${name || 'image'})`
    : `(attached ${count} files)`
}

export function composerMessage(doc, images, chips) {
  const { text, parts, imageCount } = readComposer(doc)
  const active = new Set()
  for (const part of parts) {
    if (part.type !== 'image' || part.url) continue
    const attachment = images.get(part.id)
    if (!attachment) return null
    active.add(attachment)
  }
  const attachments = [...active, ...chips]
  const count = imageCount + chips.length
  return {
    text:
      text.trim() ||
      (count ? describeAttachments(count, attachments[0]?.name) : ''),
    attachments,
    parts: imageCount ? parts : undefined,
  }
}

export function restoreComposer(view, images, draft) {
  const chips = []
  const local = []
  const attachments = draft.attachments ?? []
  for (const att of attachments) {
    if (att.kind === 'image') {
      images.set(att.id, att)
      local.push({ type: 'image', id: att.id })
    } else chips.push(att)
  }
  const parts = [...(draft.parts ?? [])]
  if (!parts.length) {
    const fallback =
      attachments.length &&
      describeAttachments(attachments.length, attachments[0].name)
    if (draft.text && draft.text !== fallback) parts.push(textPart(draft.text))
    parts.push(...local)
  }
  if (!parts.length) return chips
  if (view.state.doc.firstChild.content.size) parts.push(textPart('\n\n'))
  insertParts(view, parts, { from: 1, to: 1 })
  return chips
}

export function clearComposer(editor, outgoing) {
  // Clearing content alone leaves undo capable of resurrecting a previous
  // message. Start a new history before releasing any preview URLs.
  editor.commands.deleteRange({
    from: 1,
    to: editor.state.doc.content.size - 1,
  })
  const { doc, plugins } = editor.state
  editor.view.updateState(EditorState.create({ doc, plugins }))
  const { images } = editor.storage.composerImage
  for (const att of outgoing) images.delete(att.id)
  revokeAttachments(images.values())
  images.clear()
}
