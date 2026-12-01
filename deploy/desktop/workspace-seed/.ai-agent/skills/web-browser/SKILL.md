---
name: web-browser
description: >-
  Recipes for operating web pages with browser_* tools in the user's Chrome:
  reading pages, snapshots and refs, forms, dropdowns, uploads, downloads,
  native dialogs, links that open new tabs, pagination, logins, and recovery
  when an action does not land. Load before the first browser action in a
  conversation.
---

# Web browser

## Read and act

- Read prose with `browser_get_text`. To act, take a `browser_snapshot` and click only `[ref=eN]` from the latest one; bare `text:` lines are not clickable. Prefer the snapshot that click / type / fill / navigate already return over a new one.
- A large snapshot spills to a file and only the first lines come back inline: `Read` that Snapshot File path exactly. Never take snapshots in parallel.
- Snapshot `selector` is CSS only (`[ref=eN]` is rejected). Controls inside an iframe have refs like `f1e5`; click the inner control, not the iframe.
- Virtualized lists: `browser_scroll` through each segment and merge what you read.
- Use `browser_screenshot` only when the snapshot cannot answer (charts, canvas, a visual check).

## Controls

- Fill a form with one `browser_fill_form` instead of many `browser_type` calls. `browser_type` replaces the field's content; use `slowly` only when the widget needs key events.
- Native `<select>`: `browser_select_option`. Custom dropdowns: click to open, re-snapshot, click the option, then check the committed value.
- Date pickers: click the calendar days; do not type a date-range string.
- Hover menus: `browser_hover`. Drag-and-drop: `browser_drag`. Re-snapshot afterwards to check.
- Upload with `browser_file_upload` and file paths. Never click the visible Upload button: it opens an OS dialog the browser tools cannot reach.
- A button that may raise a native `alert` / `confirm` (approve, delete, submit): call `browser_handle_dialog` before the click, not after it fails. In-page modals are ordinary snapshot nodes; close overlays by ref first.

## Tabs

- Start with `browser_tabs` `list`. Reuse a tab the user shared or one whose URL matches the task; otherwise open one with `new` and navigate. An empty list is normal. Do not snapshot leftover tabs the user did not share, and never guess a tab id.
- Reading a page the user asked you to open is the job; do not refuse on privacy grounds before trying.
- If a click leaves the page unchanged, run `browser_tabs` `list` before anything else: links often open a new tab. `select` it and continue; do not report a failed click when it opened a tab.
- When the errand is done, close the tabs you opened. Keep one only when the user must still act in it (a login, a form left for them to submit), and say which you left open; letting them check your result is not a reason. Never close tabs you did not open.

## Waiting

Click, type, and navigate already wait for the page to settle. For a named condition use a short `browser_wait_for` or a fresh snapshot, never one long blind wait.

## Lists, downloads, submits

- "All" / "each" / "how many": a table may continue on later pages or behind "load more". Keep going until nothing is left, and say how many pages or items you checked.
- Downloads: `browser_wait_for_download`, then tell the user where the file is and read it with the file tools.
- After a submit, read the page that comes back. Done means a confirmation or a new record number. An error message means not done: quote it, and do not change the user's values (dates, amounts, types) to get past it without asking.

## Logins and handover

Login, captcha, 2FA, SSO, passkey, or payment entry: `browser_lock` `unlock`, tell the user exactly what to finish, wait for them, then `lock` and continue. A permission prompt is not "logged out". Never type or guess credentials.

## When an action does not land

- Stale ref: take one new snapshot and retry once.
- The same control fails twice: change approach (close the overlay, use another control, or the keyboard with `browser_press_key`).
- About four attempts without progress, or two approaches both failed: stop and report the current page, the target, what blocked you, and the next step for the user.
- Every retry must rest on something newly observed: a fresh snapshot, a different ref, a changed page.
