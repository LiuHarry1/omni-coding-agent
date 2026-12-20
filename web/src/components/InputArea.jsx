import {
  useRef,
  useCallback,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
} from 'react'
import { EditorContent } from '@tiptap/react'
import { useChatStore } from '../stores/chat-store.js'
import { useComposerStore } from '../stores/composer-store.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { useSubagentTabsStore } from '../stores/subagent-tabs-store.js'
import ModePicker from './ModePicker.jsx'
import ContextNotice from './ContextNotice.jsx'
import SchedulePicker from './SchedulePicker.jsx'
import { useComposerEditor } from './ComposerEditor.jsx'
import { agentApi } from '../lib/api/agent.js'
import { createEnvironmentFsClient } from '../lib/environment-fs.js'
import {
  extractSearchToken,
  formatAtMentionReplacement,
  formatAgentMentionReplacement,
  toWorkspaceRelative,
} from '../lib/at-mention.js'
import {
  MAX_ATTACHMENTS,
  attachmentRejection,
  fileToAttachment,
  formatBytes,
  extractDroppedFiles,
} from '../lib/composer-attachments.js'
import {
  clearComposer,
  composerMessage,
  insertParts,
  mentionAt,
  readComposer,
  restoreComposer,
  textPart,
} from '../lib/composer-document.js'
import {
  INITIAL_VISIBLE,
  getSlashFilter,
  groupEntries,
  rowFromSectionRow,
  SlashMenuIcon,
} from '../lib/slash-menu.jsx'

const MODE_PLACEHOLDERS = {
  agent: 'Describe your task… @file or @agent',
  ask: 'Ask about your codebase…',
  plan: 'Plan your implementation…',
}

const KIND_LABEL = { pdf: 'PDF', text: 'TXT', binary: 'BIN' }

function transferFiles(data) {
  return data.files?.length ? [...data.files] : extractDroppedFiles(data)
}

export default function InputArea() {
  const sessionReadOnly = useChatStore(s => s.sessionReadOnly)
  const viewingOwnerEmail = useChatStore(s => s.viewingOwnerEmail)
  const [sessionKey, setSessionKey] = useState(0)

  // Remount the entire draft (history, files and menus) on navigation. The
  // first upload/stream assigns a session id without loading a conversation.
  useLayoutEffect(
    () =>
      useChatStore.subscribe((next, prev) => {
        if (
          next.draftResetKey !== prev.draftResetKey ||
          (next.currentSessionId !== prev.currentSessionId &&
            (prev.currentSessionId || next.sessionLoading))
        ) {
          setSessionKey(key => key + 1)
        }
      }),
    [],
  )

  if (sessionReadOnly) {
    return (
      <div className='input-area input-area--readonly'>
        Read-only conversation
        {viewingOwnerEmail ? ` · ${viewingOwnerEmail}` : ''}
      </div>
    )
  }
  return <Composer key={sessionKey} />
}

function Composer() {
  const sendMessage = useChatStore(s => s.sendMessage)
  const isStreaming = useChatStore(s => s.isStreaming)
  const sessionLoading = useChatStore(s => s.sessionLoading)
  const isAwaitingInteraction = useChatStore(s => s.isAwaitingInteraction)
  const stopStreaming = useChatStore(s => s.stopStreaming)
  const queueMessage = useChatStore(s => s.queueMessage)
  const removeQueuedMessage = useChatStore(s => s.removeQueuedMessage)
  const queuedMessages = useChatStore(s => s.queuedMessages)
  const restoredDraft = useChatStore(s => s.restoredDraft)
  const consumeRestoredDraft = useChatStore(s => s.consumeRestoredDraft)
  const composerPending = useComposerStore(s => s.pending)
  const consumeComposerPending = useComposerStore(s => s.consume)
  const setComposerHasDraft = useComposerStore(s => s.setHasDraft)
  const lastStarter = useRef(null)
  const workspace = useWorkspaceContextStore(s => s.cwd)
  const workspaceHandle = useWorkspaceContextStore(s => s.handle)
  const agentMode = useChatStore(s => s.agentMode)
  const cycleAgentMode = useChatStore(s => s.cycleAgentMode)
  const keyHandler = useRef(null)
  const fileInputRef = useRef(null)
  const fileBarRef = useRef(null)
  const previousFileCount = useRef(0)
  const slashMenuRef = useRef(null)
  const atMenuRef = useRef(null)
  const slashActiveRef = useRef(null)
  const [chips, setChips] = useState([])
  const [attachError, setAttachError] = useState(null)
  const [dragOver, setDragOver] = useState(false)
  const [lightbox, setLightbox] = useState(null)
  const editor = useComposerEditor({
    disabled: sessionLoading,
    isStreaming,
    placeholder: isStreaming
      ? 'Add a message for the agent — it is picked up after the current step'
      : (MODE_PLACEHOLDERS[agentMode] ?? MODE_PLACEHOLDERS.agent),
    onPreview: setLightbox,
    onKeyDown: keyHandler,
  })
  const doc = editor?.state.doc
  const selection = editor?.state.selection
  const draft = useMemo(() => doc && readComposer(doc), [doc])
  const attachmentCount = chips.length + (draft?.imageCount ?? 0)
  const hasDraft = Boolean(draft?.text.trim() || attachmentCount)
  const [slashEntries, setSlashEntries] = useState([])
  const [slashIndex, setSlashIndex] = useState(0)
  const [expandedSections, setExpandedSections] = useState(new Set())
  const [atSuggestions, setAtSuggestions] = useState([])
  const [atIndex, setAtIndex] = useState(0)
  const [subagentMentions, setSubagentMentions] = useState([])
  const [uploadingDrop, setUploadingDrop] = useState(false)
  const [slashMenuSuppressed, setSlashMenuSuppressed] = useState(false)
  const [atMenuSuppressed, setAtMenuSuppressed] = useState(false)
  const workspaceFs = useMemo(
    () =>
      createEnvironmentFsClient(
        workspaceHandle || { environmentId: 'local', cwd: workspace },
      ),
    [workspace, workspaceHandle],
  )

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const data = await agentApi.getSlashCommands(workspace || undefined)
        if (!cancelled && Array.isArray(data.entries)) {
          setSlashEntries(data.entries)
        }
      } catch {
        if (!cancelled) setSlashEntries([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspace])

  useEffect(() => {
    if (!workspaceHandle?.environmentId || !workspaceHandle?.cwd) return
    let cancelled = false
    ;(async () => {
      try {
        const data = await agentApi.getAgents(workspaceHandle)
        if (cancelled) return
        const list = Array.isArray(data.agents) ? data.agents : []
        setSubagentMentions(
          list.filter(a => (a.mode ?? 'subagent') !== 'primary'),
        )
      } catch {
        if (!cancelled) setSubagentMentions([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspaceHandle])

  const slashText = doc?.firstChild.firstChild?.text
  const slashFilter =
    slashText && selection.empty && selection.from <= slashText.length + 1
      ? getSlashFilter(slashText)
      : null

  const slashMatches = useMemo(() => {
    if (slashFilter === null) return []
    return slashEntries.filter(e =>
      e.name.toLowerCase().startsWith(slashFilter),
    )
  }, [slashEntries, slashFilter])

  const showSlashMenu =
    !slashMenuSuppressed &&
    slashFilter !== null &&
    slashEntries.length > 0 &&
    slashMatches.length > 0

  const atToken = useMemo(() => {
    if (showSlashMenu || !selection) return null
    return mentionAt(selection)
  }, [selection, showSlashMenu])

  const showAtMenu =
    !atMenuSuppressed &&
    atToken?.token.startsWith('@') &&
    atSuggestions.length > 0 &&
    !showSlashMenu

  const slashGroups = useMemo(() => groupEntries(slashMatches), [slashMatches])

  const { slashMenuSections, slashMenuRows } = useMemo(() => {
    let flatIdx = 0
    const sections = slashGroups.map(group => {
      const expanded = expandedSections.has(group.label)
      const shown = expanded
        ? group.items
        : group.items.slice(0, INITIAL_VISIBLE)
      const hiddenCount = group.items.length - shown.length
      const rows = []

      for (const entry of shown) {
        rows.push({ kind: 'item', flatIdx: flatIdx++, entry })
      }
      if (hiddenCount > 0) {
        rows.push({ kind: 'more', flatIdx: flatIdx++, count: hiddenCount })
      } else if (expanded && group.items.length > INITIAL_VISIBLE) {
        rows.push({ kind: 'less', flatIdx: flatIdx++ })
      }

      return { label: group.label, icon: group.icon, rows }
    })

    const rows = sections.flatMap(section =>
      section.rows.map(row => rowFromSectionRow(section, row)),
    )
    return { slashMenuSections: sections, slashMenuRows: rows }
  }, [slashGroups, expandedSections])

  const toggleSlashSection = useCallback((groupLabel, expand) => {
    setExpandedSections(prev => {
      const next = new Set(prev)
      if (expand) next.add(groupLabel)
      else next.delete(groupLabel)
      return next
    })
  }, [])

  useEffect(() => {
    setSlashMenuSuppressed(false)
    if (slashFilter === null) {
      setSlashIndex(0)
      setExpandedSections(new Set())
      return
    }
    setSlashIndex(0)
  }, [slashFilter])

  useEffect(() => {
    setAtMenuSuppressed(false)
  }, [atToken?.token])

  useEffect(() => {
    setSlashIndex(i => Math.min(i, Math.max(0, slashMenuRows.length - 1)))
  }, [slashMenuRows.length])

  useEffect(() => {
    slashActiveRef.current?.scrollIntoView({ block: 'nearest' })
  }, [slashIndex, slashMenuRows])

  useEffect(() => {
    setAtIndex(0)
  }, [atToken?.token, atSuggestions.length])

  // Clear stale suggestions when workspace changes.
  useEffect(() => {
    setAtSuggestions([])
  }, [workspace])

  // Debounced @ search: agents + files (files retained; agents superimposed)
  useEffect(() => {
    if (!atToken?.token.startsWith('@') || showSlashMenu || !workspace) {
      setAtSuggestions([])
      return undefined
    }
    const searchToken = extractSearchToken(atToken).toLowerCase()
    let cancelled = false
    const timer = setTimeout(async () => {
      const agentEntries = subagentMentions
        .filter(a => {
          const type = String(a.agentType || '').toLowerCase()
          const label = String(a.label || '').toLowerCase()
          if (!searchToken) return true
          return type.includes(searchToken) || label.includes(searchToken)
        })
        .slice(0, 8)
        .map(a => ({
          kind: 'agent',
          agentType: a.agentType,
          label: a.label || a.agentType,
          path: a.agentType,
        }))

      let fileEntries = []
      try {
        const data = await workspaceFs.searchFiles(searchToken, workspace)
        if (Array.isArray(data.entries)) {
          fileEntries = data.entries.map(e => ({ ...e, kind: 'file' }))
        }
      } catch {
        fileEntries = []
      }
      if (!cancelled) {
        setAtSuggestions([...agentEntries, ...fileEntries])
      }
    }, 120)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [atToken, showSlashMenu, workspace, workspaceFs, subagentMentions])

  useEffect(() => {
    if (!showSlashMenu && !showAtMenu) return undefined

    const onDocMouseDown = e => {
      const target = e.target
      if (slashMenuRef.current?.contains(target)) return
      if (atMenuRef.current?.contains(target)) return
      if (editor?.view.dom.contains(target)) return
      if (showSlashMenu) setSlashMenuSuppressed(true)
      if (showAtMenu) setAtMenuSuppressed(true)
    }

    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [editor, showSlashMenu, showAtMenu])

  // Reveal newly added files without moving the page or jumping on removal.
  useLayoutEffect(() => {
    const bar = fileBarRef.current
    if (bar && chips.length > previousFileCount.current) {
      bar.scrollTop = bar.scrollHeight
    }
    previousFileCount.current = chips.length
  }, [chips.length])

  const addFiles = useCallback(
    (files, range) => {
      if (!editor?.isEditable) return
      const rejections = []
      const accepted = []
      for (const file of files) {
        const reason = attachmentRejection(file)
        if (reason) rejections.push(reason)
        else accepted.push(file)
      }

      const remaining = Math.max(
        0,
        MAX_ATTACHMENTS -
          chips.length -
          readComposer(editor.state.doc).imageCount,
      )
      if (accepted.length > remaining) {
        rejections.push(`Only ${MAX_ATTACHMENTS} attachments per message`)
      }
      const parts = []
      const filesOnly = []
      for (const file of accepted.slice(0, remaining)) {
        const att = fileToAttachment(file)
        if (att.kind === 'image') {
          editor.storage.composerImage.images.set(att.id, att)
          parts.push({ type: 'image', id: att.id })
        } else filesOnly.push(att)
      }
      if (parts.length) insertParts(editor.view, parts, range)
      if (filesOnly.length) setChips(prev => [...prev, ...filesOnly])
      setAttachError(rejections.length > 0 ? rejections.join(' · ') : null)
      editor.commands.focus()
    },
    [editor, chips.length],
  )

  const applySlashSelection = useCallback(
    entry => {
      if (!editor?.isEditable || !slashText) return
      const prefix = `/${entry.name} `
      insertParts(
        editor.view,
        [textPart(prefix + (entry.argumentHint || ''))],
        {
          from: 1,
          to: 1 + slashText.length,
          cursor: 1 + prefix.length,
        },
      )
      editor.commands.focus()
    },
    [editor, slashText],
  )

  const activateSlashRow = useCallback(
    row => {
      if (row.kind === 'item') {
        applySlashSelection(row.entry)
      } else if (row.kind === 'more') {
        toggleSlashSection(row.groupLabel, true)
      } else if (row.kind === 'less') {
        toggleSlashSection(row.groupLabel, false)
      }
    },
    [applySlashSelection, toggleSlashSection],
  )

  const dismissSlashMenu = useCallback(() => {
    if (!editor?.isEditable || !slashText) return
    insertParts(editor.view, [], { from: 1, to: 1 + slashText.length })
    editor.commands.focus()
  }, [editor, slashText])

  const applyAtSelection = useCallback(
    entry => {
      if (!editor?.isEditable || !atToken) return
      let replacementValue
      if (entry.kind === 'agent') {
        replacementValue = formatAgentMentionReplacement(entry.agentType, {
          quoted: true,
        })
      } else {
        const hasAtPrefix = atToken.token.startsWith('@')
        const needsQuotes = entry.path.includes(' ')
        replacementValue = formatAtMentionReplacement(entry.path, {
          hasAtPrefix,
          needsQuotes,
          isQuoted: atToken.isQuoted,
          isDir: entry.isDir,
        })
      }
      insertParts(editor.view, [textPart(replacementValue)], {
        from: atToken.startPos,
        to: atToken.startPos + atToken.token.length,
      })
      editor.commands.focus()
      if (entry.kind === 'agent' || !entry.isDir) setAtSuggestions([])
    },
    [atToken, editor],
  )

  const insertAtMentions = useCallback(
    relativePaths => {
      if (!editor?.isEditable || relativePaths.length === 0) return
      const mentions = relativePaths
        .filter(Boolean)
        .map(p => (p.includes(' ') ? `@"${p}" ` : `@${p} `))
        .join('')
      const before = editor.state.selection.$from.nodeBefore?.text || ''
      insertParts(editor.view, [
        textPart((/\S$/.test(before) ? ' ' : '') + mentions),
      ])
      editor.commands.focus()
    },
    [editor],
  )

  const handleSend = useCallback(() => {
    if (!editor?.isEditable || editor.view.composing || sessionLoading) return
    const message = composerMessage(
      editor.state.doc,
      editor.storage.composerImage.images,
      chips,
    )
    if (!message) {
      setAttachError('Missing image. Please remove and reattach it.')
      return
    }
    const { text, attachments, parts } = message
    if (!text) return
    if (isStreaming && (attachments.length || parts)) {
      setAttachError(
        'Attachments can be sent once the current reply is finished.',
      )
      return
    }
    if (
      (parts?.filter(p => p.type === 'image').length || 0) + chips.length >
      MAX_ATTACHMENTS
    ) {
      setAttachError(`Only ${MAX_ATTACHMENTS} attachments per message`)
      return
    }
    clearComposer(editor, attachments)
    setChips([])
    setLightbox(null)
    setAttachError(null)
    setAtSuggestions([])
    if (isStreaming) {
      queueMessage(text)
      return
    }
    // The message goes to the chat, not to the subagent whose tab is open.
    useSubagentTabsStore.getState().showChat()
    sendMessage(text, attachments, parts)
  }, [editor, sendMessage, queueMessage, isStreaming, sessionLoading, chips])

  // A failed upload or stopped turn can arrive after typing has resumed.
  useEffect(() => {
    if (
      !editor ||
      !restoredDraft ||
      restoredDraft !== useChatStore.getState().restoredDraft
    )
      return
    const restored = restoreComposer(
      editor.view,
      editor.storage.composerImage.images,
      restoredDraft,
    )
    if (restored.length) setChips(prev => [...restored, ...prev])
    consumeRestoredDraft()
    editor.commands.focus('end')
  }, [editor, restoredDraft, consumeRestoredDraft])

  // Home starters, and anything else that hands the box a sentence.
  // Skipped while a fill is in flight, so an empty box doesn't clear the
  // flag before the text lands.
  useEffect(() => {
    if (composerPending) return
    setComposerHasDraft(hasDraft)
  }, [hasDraft, composerPending, setComposerHasDraft])

  useEffect(() => {
    if (
      !editor ||
      !composerPending ||
      composerPending !== useComposerStore.getState().pending
    )
      return
    // Switching examples is safe until the user edits the text or adds an inline image.
    const current = readComposer(editor.state.doc)
    if (
      (current.imageCount ||
        (current.text.trim() && current.text !== lastStarter.current)) &&
      !window.confirm(
        'Replace your draft, including any inline images, with this example?',
      )
    ) {
      consumeComposerPending()
      editor.commands.focus()
      return
    }
    insertParts(editor.view, [textPart(composerPending)], {
      from: 1,
      to: editor.state.doc.content.size - 1,
    })
    lastStarter.current = composerPending
    consumeComposerPending()
    // A starter can end in a replaceable field. Select it for a single paste.
    const field = composerPending.match(/【[^】\n]+】$/u)
    if (field) {
      const to = editor.state.doc.content.size - 1
      editor.commands.setTextSelection({ from: to - field[0].length, to })
    }
    editor.commands.focus()
  }, [editor, composerPending, consumeComposerPending])

  const handleKeyDown = useCallback(
    e => {
      if (lightbox) {
        setLightbox(null)
        return e.key !== 'Backspace' && e.key !== 'Delete'
      }
      if (showSlashMenu && slashMenuRows.length > 0) {
        if (e.key === 'ArrowDown') {
          setSlashIndex(i => (i + 1) % slashMenuRows.length)
          return true
        }
        if (e.key === 'ArrowUp') {
          setSlashIndex(
            i => (i - 1 + slashMenuRows.length) % slashMenuRows.length,
          )
          return true
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          activateSlashRow(slashMenuRows[slashIndex])
          return true
        }
        if (e.key === 'Escape') {
          dismissSlashMenu()
          return true
        }
      }

      if (showAtMenu) {
        if (e.key === 'ArrowDown') {
          setAtIndex(i => (i + 1) % atSuggestions.length)
          return true
        }
        if (e.key === 'ArrowUp') {
          setAtIndex(i => (i - 1 + atSuggestions.length) % atSuggestions.length)
          return true
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          applyAtSelection(atSuggestions[atIndex])
          return true
        }
        if (e.key === 'Escape') {
          setAtMenuSuppressed(true)
          return true
        }
      }

      if (e.key === 'Tab' && e.shiftKey && !showSlashMenu && !showAtMenu) {
        cycleAgentMode()
        return true
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        handleSend()
        return true
      }
      return false
    },
    [
      lightbox,
      showSlashMenu,
      slashMenuRows,
      slashIndex,
      activateSlashRow,
      dismissSlashMenu,
      showAtMenu,
      atSuggestions,
      atIndex,
      applyAtSelection,
      handleSend,
      cycleAgentMode,
    ],
  )

  useLayoutEffect(() => {
    keyHandler.current = handleKeyDown
  }, [handleKeyDown])

  const handlePaste = useCallback(
    e => {
      if (!editor?.isEditable || editor.view.composing) return
      const files = transferFiles(e.clipboardData)
      const text = e.clipboardData.getData('text/plain')
      e.preventDefault()
      if (files.length) addFiles(files)
      else if (text) insertParts(editor.view, [textPart(text)])
    },
    [editor, addFiles],
  )

  const [dropToWorkspace, setDropToWorkspace] = useState(false)

  const handleDragOver = useCallback(
    e => {
      if (!e.dataTransfer.types.includes('Files') || editor?.view.dragging)
        return
      e.preventDefault()
      if (!editor?.isEditable) return
      setDragOver(true)
      setDropToWorkspace(e.shiftKey && !!workspace)
    },
    [editor, workspace],
  )

  const handleDragLeave = useCallback(e => {
    if (e.currentTarget.contains(e.relatedTarget)) return
    setDragOver(false)
    setDropToWorkspace(false)
  }, [])

  const handleDrop = useCallback(
    async e => {
      setDragOver(false)
      // Leave internal drags to ProseMirror; it moves the selected node in
      // one transaction, preserving both the attachment id and undo history.
      if (editor?.view.dragging) return
      const files = transferFiles(e.dataTransfer)
      if (!files.length) return
      e.preventDefault()
      if (!editor?.isEditable) return
      const point = editor.view.posAtCoords({ left: e.clientX, top: e.clientY })
      const pos =
        point &&
        Math.max(1, Math.min(point.pos, editor.state.doc.content.size - 1))

      // Plain drop attaches to this message; Shift+drop copies into the
      // workspace so the agent can edit the file later.
      if (!e.shiftKey || !workspace) {
        addFiles(files, pos ? { from: pos, to: pos } : undefined)
        return
      }

      if (pos) editor.commands.setTextSelection(pos)
      setUploadingDrop(true)
      try {
        const result = await workspaceFs.uploadFiles(workspace, files)
        if (editor.isDestroyed) return
        const paths = (result.uploaded ?? []).map(u =>
          toWorkspaceRelative(u.path, workspace),
        )
        insertAtMentions(paths)
      } catch (err) {
        console.error('Drop upload failed:', err)
        setAttachError(err?.message || 'Workspace upload failed')
      } finally {
        setUploadingDrop(false)
      }
    },
    [editor, addFiles, workspace, workspaceFs, insertAtMentions],
  )

  const handleFileChange = useCallback(
    e => {
      const files = [...e.target.files]
      if (files.length > 0) addFiles(files)
      e.target.value = ''
    },
    [addFiles],
  )

  return (
    <div
      className={`input-area ${dragOver ? 'input-area--dragover' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDropCapture={handleDrop}
    >
      {showSlashMenu && (
        <div
          className='slash-menu'
          ref={slashMenuRef}
          role='listbox'
          aria-label='Slash commands'
        >
          {slashMenuSections.map(section =>
            section.rows.length === 0 ? null : (
              <div key={section.label} className='slash-menu__group'>
                <div className='slash-menu__section'>{section.label}</div>
                {section.rows.map(row => {
                  const active = row.flatIdx === slashIndex
                  if (row.kind === 'item') {
                    return (
                      <button
                        key={`${row.entry.kind}-${row.entry.name}`}
                        type='button'
                        role='option'
                        aria-selected={active}
                        ref={active ? slashActiveRef : undefined}
                        className={`slash-menu__item${active ? ' slash-menu__item--active' : ''}`}
                        onMouseDown={ev => {
                          ev.preventDefault()
                          applySlashSelection(row.entry)
                        }}
                        onMouseEnter={() => setSlashIndex(row.flatIdx)}
                      >
                        <SlashMenuIcon type={section.icon} />
                        <span className='slash-menu__label'>
                          {row.entry.name}
                        </span>
                      </button>
                    )
                  }
                  if (row.kind === 'more') {
                    return (
                      <button
                        key={`more-${section.label}`}
                        type='button'
                        role='option'
                        aria-selected={active}
                        ref={active ? slashActiveRef : undefined}
                        className={`slash-menu__show-more${active ? ' slash-menu__show-more--active' : ''}`}
                        onMouseDown={ev => {
                          ev.preventDefault()
                          toggleSlashSection(section.label, true)
                        }}
                        onMouseEnter={() => setSlashIndex(row.flatIdx)}
                      >
                        Show {row.count} more
                      </button>
                    )
                  }
                  return (
                    <button
                      key={`less-${section.label}`}
                      type='button'
                      role='option'
                      aria-selected={active}
                      ref={active ? slashActiveRef : undefined}
                      className={`slash-menu__show-more${active ? ' slash-menu__show-more--active' : ''}`}
                      onMouseDown={ev => {
                        ev.preventDefault()
                        toggleSlashSection(section.label, false)
                      }}
                      onMouseEnter={() => setSlashIndex(row.flatIdx)}
                    >
                      Show less
                    </button>
                  )
                })}
              </div>
            ),
          )}
        </div>
      )}
      {showAtMenu && (
        <div
          className='slash-menu at-menu'
          ref={atMenuRef}
          role='listbox'
          aria-label='Mention suggestions'
        >
          {atSuggestions.some(e => e.kind === 'agent') && (
            <div className='slash-menu__section'>Agents</div>
          )}
          {atSuggestions.map((entry, idx) =>
            entry.kind === 'agent' ? (
              <button
                key={`agent-${entry.agentType}`}
                type='button'
                role='option'
                aria-selected={idx === atIndex}
                className={`slash-menu__item${idx === atIndex ? ' slash-menu__item--active' : ''}`}
                onMouseDown={ev => {
                  ev.preventDefault()
                  applyAtSelection(entry)
                }}
                onMouseEnter={() => setAtIndex(idx)}
              >
                <div className='slash-menu__row-top'>
                  <span className='slash-menu__name'>
                    @{entry.agentType} (agent)
                  </span>
                  <span className='slash-menu__badge'>agent</span>
                </div>
              </button>
            ) : null,
          )}
          {atSuggestions.some(e => e.kind !== 'agent') && (
            <div className='slash-menu__section'>Files</div>
          )}
          {atSuggestions.map((entry, idx) =>
            entry.kind === 'agent' ? null : (
              <button
                key={entry.path}
                type='button'
                role='option'
                aria-selected={idx === atIndex}
                className={`slash-menu__item${idx === atIndex ? ' slash-menu__item--active' : ''}`}
                onMouseDown={ev => {
                  ev.preventDefault()
                  applyAtSelection(entry)
                }}
                onMouseEnter={() => setAtIndex(idx)}
              >
                <div className='slash-menu__row-top'>
                  <span className='slash-menu__name'>
                    @{entry.path}
                    {entry.isDir ? '/' : ''}
                  </span>
                  {entry.isDir && (
                    <span className='slash-menu__badge'>dir</span>
                  )}
                </div>
              </button>
            ),
          )}
        </div>
      )}
      <div className={`input-wrapper input-wrapper--${agentMode}`}>
        {chips.length > 0 && (
          <div className='file-chip-bar' ref={fileBarRef}>
            {chips.map(att => (
              <div
                key={att.id}
                className='file-chip'
                title={`${att.name} · ${formatBytes(att.size)}`}
              >
                <span
                  className={`file-chip__kind file-chip__kind--${att.kind}`}
                >
                  {KIND_LABEL[att.kind] ?? 'FILE'}
                </span>
                <span className='file-chip__name'>{att.name}</span>
                <span className='file-chip__size'>{formatBytes(att.size)}</span>
                <button
                  className='file-chip__remove'
                  aria-label={`Remove ${att.name}`}
                  onClick={() =>
                    setChips(prev => prev.filter(item => item.id !== att.id))
                  }
                  title='Remove'
                >
                  &times;
                </button>
              </div>
            ))}
          </div>
        )}
        {queuedMessages.length > 0 && (
          <div className='queued-messages' aria-label='Queued messages'>
            {queuedMessages.map(message => (
              <div
                key={message.id}
                className='queued-message'
                title='Sent to the agent after its current step'
              >
                <span className='queued-message__label'>Queued</span>
                <span className='queued-message__text'>{message.text}</span>
                <button
                  className='queued-message__remove'
                  onClick={() => removeQueuedMessage(message.id)}
                  title='Remove'
                  aria-label='Remove queued message'
                  type='button'
                >
                  &times;
                </button>
              </div>
            ))}
          </div>
        )}
        <ContextNotice />
        {attachError && (
          <div className='attach-error' role='alert'>
            {attachError}
            <button
              className='attach-error__dismiss'
              onClick={() => setAttachError(null)}
              title='Dismiss'
            >
              &times;
            </button>
          </div>
        )}
        <div className='input-row'>
          <ModePicker />
          <button
            className='attach-btn'
            disabled={sessionLoading || !editor}
            onClick={() => fileInputRef.current?.click()}
            title='Attach files (images, PDF, CSV, …)'
            aria-label={`Attach files (${attachmentCount} of ${MAX_ATTACHMENTS} attached, including images)`}
            type='button'
          >
            <svg
              width='16'
              height='16'
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
            >
              <path d='M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48' />
            </svg>
            {attachmentCount > 0 && (
              <span className='attach-btn__count'>
                {attachmentCount}/{MAX_ATTACHMENTS}
              </span>
            )}
          </button>
          <input
            ref={fileInputRef}
            type='file'
            multiple
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />
          <SchedulePicker />
          <EditorContent
            className='composer-editor'
            editor={editor}
            onPasteCapture={handlePaste}
          />
          {isAwaitingInteraction ? (
            <button
              className='composer-btn composer-btn--stop'
              onClick={stopStreaming}
              title='Cancel'
              aria-label='Cancel'
              type='button'
            >
              <svg
                width='14'
                height='14'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2.5'
                strokeLinecap='round'
              >
                <line x1='6' y1='6' x2='18' y2='18' />
                <line x1='18' y1='6' x2='6' y2='18' />
              </svg>
            </button>
          ) : isStreaming ? (
            <button
              className='composer-btn composer-btn--stop'
              onClick={stopStreaming}
              title='Stop'
              aria-label='Stop'
              type='button'
            >
              <svg
                width='14'
                height='14'
                viewBox='0 0 24 24'
                fill='currentColor'
              >
                <rect x='6' y='6' width='12' height='12' rx='2' />
              </svg>
            </button>
          ) : (
            <button
              className='composer-btn composer-btn--send'
              onClick={handleSend}
              title={sessionLoading ? 'Loading conversation…' : 'Send (Enter)'}
              type='button'
              disabled={sessionLoading || !hasDraft}
            >
              <svg
                width='16'
                height='16'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2.5'
                strokeLinecap='round'
                strokeLinejoin='round'
              >
                <line x1='12' y1='19' x2='12' y2='5' />
                <polyline points='5 12 12 5 19 12' />
              </svg>
            </button>
          )}
        </div>
      </div>
      {(dragOver || uploadingDrop) && (
        <div className='drop-overlay'>
          {uploadingDrop
            ? 'Uploading…'
            : dropToWorkspace
              ? 'Drop to copy into the workspace as @path'
              : 'Drop to attach · hold Shift to copy into the workspace'}
        </div>
      )}
      {lightbox && (
        <div className='lightbox' onClick={() => setLightbox(null)}>
          <img src={lightbox} alt='Preview' />
        </div>
      )}
    </div>
  )
}
