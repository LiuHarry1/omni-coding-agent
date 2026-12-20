---
name: desktop-gui
description: >-
  Control recipes and platform notes for operating native desktop apps with
  cua-driver tools on Windows, macOS, and Linux: typing into documents,
  dropdowns, file lists, dialogs, localized menus, background vs foreground
  input, and recovery when an action does not land. Load before the first
  cua-driver action in a conversation.
---

# Desktop GUI

## Getting started

- Get `pid` and `window_id` from `list_windows` or `launch_app`. Check the platform from `health_report` or `list_windows` before assuming app names or shortcuts.
- Run `list_windows` when the task starts; you will compare against it before you report.

## Acting

- Act by `element_token` from a fresh `get_window_state` with a narrow `query`. Look at the image only when the accessibility tree cannot answer: `get_window_state` returns the window screenshot, `get_desktop_state` the whole display, and `zoom` a region at full resolution. There is no separate `screenshot` tool. Keep snapshots small (no `full_output`).
- Send the steps you already know in one `run_steps` call with `observe: {}` instead of one call plus one read per step.
- Pass only the arguments you need; never fill optional fields with defaults or empty strings. `screenshot_quality` only with `screenshot_format: "jpeg"`. For `click` / typing use either `target: {kind,pid,window_id}` or `pid` + `window_id` + `scope`, never both; no empty `capture_id`.
- On `stale_element_token` or a schema error, fix the arguments and retry once; never repeat the same failing call.

## Background vs foreground

- On Windows, Notepad (classic and Windows 11), Paint, the Explorer rename box, and file dialogs ignore background keyboard input: use `delivery_mode: "foreground"` for typing and keys there from the first attempt.
- If a background action elsewhere did not land, retry it once in foreground, or use a UI element instead of a shortcut (for example the title-bar Close button instead of a close hotkey).
- A window that was behind another app (Chrome, this app) often drops input. `bring_to_front` it before foreground typing.

## Control recipes

- **Typing into a document (Notepad, editors):** put the caret where the text belongs (click in the text area, or `press_key` `end` with `modifiers: ["ctrl"]`), then `type_text`. Never rewrite the whole content with `set_value`: values read back from the tree are often truncated, and the rest of the document would be lost (Windows 11 Notepad has no ValuePattern anyway). Read the current text first: if it already ends with a line break, do not type another one.
- **Shortcuts:** `press_key` with `modifiers`; `hotkey` fails on many apps, including the XAML ones below.
- **Dropdowns / combo boxes:** `set_value`, or focus the control by its element token (not pixels) and use Alt+Down, arrow keys or the item's first letters, and Enter. Never click an item inside an open popup: when it closes, the same point hits the control underneath. Then read the value with a separate `get_window_state` call (the observation in the same batch can predate the commit) and check the neighboring controls: if a neighbor changed, a click landed on it.
- **Files in Explorer / Finder:** select a file by typing its name while the file list has focus. A click on a file shortly after another click (for example right after double-clicking a folder) can register as a double-click and open it. Never double-click or press Enter on a file unless the task says to open it.
- **Explorer address bar:** focus it (Alt+D or Ctrl+L) in foreground, type the full path, press Delete to drop the autocomplete suggestion, then Enter. Read the window's path back afterwards.
- **Dialogs (Save As, confirmations):** find the dialog window with `list_windows` and act on its own buttons (Cancel, Don't Save) by element. Do not send keys to the parent window. To cancel a standard file dialog, `press_key` Escape on the dialog in foreground, then confirm with `list_windows` that it is gone.
- **Menus in classic Windows apps:** menu titles are localized (Notepad shows `文件(F)` on a Chinese system, not `File`). Read the exact titles with `get_window_state` before `invoke_menu`. If the menu still will not open, use the access keys in foreground instead of clicking coordinates (for example Alt+F, then A for Save As in Notepad).

## Verify before you report

- `effect: "unverifiable"` means sent, not done. Read the control back before moving on. Before repeating a typing or key action, read the value first: an unverifiable action often did land, and repeating it doubles the input.
- Verify the committed value, not what is highlighted: an item highlighted in an open popup is not selected until it is committed and the popup is closed.
- For brief effects (a toast, an animation), confirm through a lasting signal such as status text, a counter, or the control's state. Do not repeat a once-only action just to see it again. If no lasting signal exists and the action was delivered with `effect: "confirmed"` or to the right element, report it as done and say how you checked.
- Run `list_windows` again right before you report. Close any window, app, or dialog that appeared and was not asked for (without saving) and mention it. Enter, double-click, and clicks on files or menu items are the usual causes.

## Platform notes

- **Windows:** Windows 11 Notepad, Calculator, and Settings are XAML apps. Launch by full path when a name is ambiguous (`launch_app` with `name: "notepad"` may open Notepad++; use `C:\Windows\System32\notepad.exe`). The driver needs an interactive desktop session.
- **macOS:** Accessibility and Screen Recording must be granted to BrickWing. The desktop app runs cua-driver embedded, so a grant on CuaDriver.app does not apply. A locked screen or sleeping display hides windows and actions are refused.
- **Linux:** needs a graphical session; run `check_permissions` / `health_report` if windows or the accessibility tree come back empty.

For anything not covered here, `get_guide` with a topic (`drag`, `menus`, `batching`, `permissions`) returns the driver's own guide.
