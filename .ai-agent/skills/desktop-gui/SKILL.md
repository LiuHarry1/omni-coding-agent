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

## When an action does not land

- If a background action did not land, retry it once with `delivery_mode: "foreground"`, or use a UI element instead of a shortcut (for example the title-bar Close button instead of a close hotkey).
- If no lasting signal exists and the action was delivered with `effect: "confirmed"` or to the right element, report it as done and say how you checked.
- A window that was behind another app (Chrome, this app) often drops input. `bring_to_front` it before foreground typing.

## Control recipes

- **Typing into a document (Notepad, editors):** `set_value` often fails on editors (Windows 11 Notepad has no ValuePattern) and would replace everything anyway. Click in the text area or use `press_key` `end` with `modifiers: ["ctrl"]` to reach the end, then `type_text`. Read the current text first: if it already ends with a line break, do not type another one before the new line.
- **Dropdowns / combo boxes:** focus the control by its element token (not pixels), then Alt+Down, arrow keys or the item's first letters, and Enter. Then read the value with a separate `get_window_state` call; the observation returned in the same batch can predate the commit. Also check the neighboring controls: if a neighbor changed, a click landed on it.
- **Files in Explorer/Finder:** select a file by typing its name while the file list has focus. A click on a file shortly after another click (for example right after double-clicking a folder) can register as a double-click and open it. Never double-click or press Enter on a file unless the task says to open it.
- **Explorer address bar:** focus it (Alt+D or Ctrl+L) in foreground, type the full path, press Delete to drop the autocomplete suggestion, then Enter. Read the window's path back afterwards.
- **Dialogs (Save As, confirmations):** find the dialog window with `list_windows` and act on its own buttons (Cancel, Don't Save) by element. Do not send keys to the parent window. To cancel a standard file dialog, `press_key` Escape on the dialog in foreground mode, then confirm with `list_windows` that it is gone.
- **Menus in classic Windows apps:** menu titles are localized (Notepad shows `文件(F)` on a Chinese system, not `File`). Read the exact menu titles with `get_window_state` before `invoke_menu`. If the menu still won't open, use the access keys in foreground mode instead of clicking coordinates (for example Alt+F, then A for Save As in Notepad).

## Platform notes

- **Windows:** Windows 11 Notepad, Calculator, and Settings are XAML apps; `hotkey` cannot find accelerators there, so send shortcuts with `press_key` and `modifiers`. Launch by full path when a name is ambiguous (`launch_app` with `name: "notepad"` may open Notepad++; use `C:\Windows\System32\notepad.exe`). The driver needs an interactive desktop session.
- **macOS:** Accessibility and Screen Recording must be granted to CuaDriver.app. A locked screen or sleeping display hides windows and actions are refused.
- **Linux:** needs a graphical session; run `check_permissions` / `health_report` if windows or the accessibility tree come back empty.

For anything not covered here, `get_guide` with a topic (`drag`, `menus`, `batching`, `permissions`) returns the driver's own guide.
