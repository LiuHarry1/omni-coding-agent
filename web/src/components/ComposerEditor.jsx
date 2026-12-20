import { useLayoutEffect, useMemo } from 'react'
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
} from '@tiptap/react'
import { Dropcursor } from '@tiptap/extensions'
import { useAuthedImage } from '../hooks/useAuthedImage.js'
import { ComposerImage, composerExtensions } from '../lib/composer-document.js'

function ImageView({ editor, node, extension, getPos, deleteNode, selected }) {
  const attachment = editor.storage.composerImage.images.get(node.attrs.id)
  const remote = useAuthedImage(node.attrs.url)
  const src = attachment?.previewUrl || remote.src
  const name = attachment?.name || 'Attached image'
  // Even hidden text inside a non-editable image can break Chromium's IME
  // range after the image. Render the status and remove glyph via CSS.
  return (
    <NodeViewWrapper
      as='span'
      data-drag-handle=''
      className={`composer-image${selected ? ' is-selected' : ''}`}
      title={`${name} · Click to preview, drag to move`}
      onClick={() => {
        editor.chain().focus().setNodeSelection(getPos()).run()
        if (src) extension.options.onPreview(src)
      }}
    >
      {src ? (
        <img src={src} alt={name} draggable={false} />
      ) : (
        <span
          className='composer-image__status'
          role='img'
          aria-label={remote.failed ? 'Unavailable' : 'Loading…'}
        />
      )}
      <button
        type='button'
        className='composer-image__remove'
        aria-label={`Remove ${name}`}
        disabled={!editor.isEditable}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.stopPropagation()
          deleteNode()
          editor.commands.focus()
        }}
      />
    </NodeViewWrapper>
  )
}

const InlineImage = ComposerImage.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ImageView)
  },
})

export function useComposerEditor({
  disabled,
  isStreaming,
  placeholder,
  onPreview,
  onKeyDown,
}) {
  const extensions = useMemo(
    () => [
      ...composerExtensions,
      InlineImage.configure({ onPreview }),
      Dropcursor.configure({ color: 'var(--accent)', width: 2 }),
    ],
    [onPreview],
  )
  const editorProps = useMemo(
    () => ({
      attributes: state => ({
        class: 'input-textarea',
        'aria-label': 'Message',
        'aria-multiline': 'true',
        'aria-disabled': String(disabled),
        'data-placeholder': state.doc.firstChild.content.size
          ? ''
          : placeholder,
        title: isStreaming
          ? 'Enter to queue · Shift+Enter newline'
          : 'Enter to send · Shift+Tab switch mode · Shift+Enter newline',
      }),
      dragCopies: () => false,
      // Leave confirmation keys entirely to the IME, including Safari's 229
      // keydown after compositionend. DOM handlers don't prevent native input.
      handleDOMEvents: {
        keydown: (_, event) => event.isComposing || event.keyCode === 229,
      },
      handleKeyDown(view, event) {
        return !view.composing && onKeyDown.current?.(event)
      },
    }),
    [disabled, isStreaming, placeholder, onKeyDown],
  )
  const editor = useEditor({
    extensions,
    editorProps,
    editable: !disabled,
    autofocus: !disabled,
    shouldRerenderOnTransaction: true,
  })
  useLayoutEffect(() => {
    if (!editor) return
    const wasDisabled = !editor.isEditable
    editor.setEditable(!disabled, false)
    if (wasDisabled && !disabled) editor.commands.focus()
  }, [disabled, editor])
  return editor
}
