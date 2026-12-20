# Desktop Computer Use

> **Optional, for developers and custom builds.** Public macOS and Windows installers do not bundle Cua Driver. Installing it separately does not enable embedded control in those builds. For web pages, use [Browser Automation](browser.md) instead.

Drive native apps on Windows, macOS, or Linux: open them, read the window, click, type, and check the result. The **Work Assistant** agent does this through [Cua Driver](https://cua.ai/docs/cua-driver/guides/connect-your-agent) (`cua-driver mcp`), alongside its file, shell, and `browser_*` tools. It only falls back to the desktop when there is no file, command-line, or web-page route. Control recipes and platform notes live in the `desktop-gui` skill, which the agent loads before its first desktop action.

This guide is for the desktop app. Select **Work Assistant** in the agent picker (the default).

## Prerequisites

| Item        | Requirement                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| OS          | Windows (interactive session), macOS (Accessibility + Screen Recording), or Linux (graphical session) |
| Desktop app | `npm run desktop:dev`, or the packaged app                                                            |
| Cua Driver  | Installed and granted permissions (below)                                                             |
| LLM API     | Configured in `.ai-agent/settings.json`                                                               |

## 1. Install Cua Driver

The desktop app starts Cua in embedded mode: BrickWing spawns `cua-driver serve --embedded` itself, and the MCP process only proxies to that daemon. macOS then records Accessibility and Screen Recording on **BrickWing**. A grant already given to CuaDriver.app does not carry over. After changing those switches, quit BrickWing and open it again.

Build with `BAIZE_COMPUTER_USE=1` to include the driver and its workspace configuration. Only development mode can fall back to a standard per-user install (`~/.local/bin/cua-driver` on macOS and Linux, `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe` on Windows). The following steps are for the development machine:

### Windows

In PowerShell:

```powershell
irm https://cua.ai/driver/install.ps1 | iex
cua-driver doctor
```

The installer puts `cua-driver.exe` in `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin` and adds it to `PATH`. No permission grant is needed, but the driver must run in your logged-in desktop session, not as a service.

### macOS

In Terminal:

```bash
/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"
cua-driver permissions grant
```

The installer puts `cua-driver` on `~/.local/bin` and installs `CuaDriver.app`. With the desktop app open, grant **Accessibility** and **Screen Recording** to **BrickWing**. `permissions grant` is for a standalone CuaDriver.app, which the embedded desktop app does not use.

Check:

```bash
export PATH="$HOME/.local/bin:$PATH"
cua-driver call check_permissions
```

Both `accessibility` and `screen_recording` should be `true`.

### Linux

Use the same `install.sh` command as macOS, then run `cua-driver doctor` from inside your graphical session.

## 2. Register the MCP server

The agent only sees Cua tools when `cua-driver` is configured as an MCP server.

Dev checkout — copy the example if you do not already have a local file, then confirm this block is present in `.ai-agent/settings.local.json`:

```json
{
  "mcpServers": {
    "cua-driver": {
      "command": "cua-driver",
      "args": ["mcp"]
    }
  }
}
```

The same block is in `.ai-agent/settings.example.json`. `settings.local.json` overrides `settings.json` and is the right place for this machine.

Packaged desktop app: the workspace seed ships the same server in `deploy/desktop/workspace-seed/.ai-agent/settings.local.json`. After you change MCP settings, restart the app.

The desktop app adds the Cua installer directory to the agent `PATH` (`~/.local/bin` on macOS and Linux, `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin` on Windows) for the fallback that still launches `command: "cua-driver"`. Embedded mode does not use that lookup: it spawns the absolute binary BrickWing already resolved.

## 3. Start a Work Assistant session

1. Start the app: `npm run desktop:dev`.
2. Choose **Work Assistant** (not Browser Automation).
3. Ask it to operate a real app.

Example:

> Open Notepad (or TextEdit) and write “hello from desktop”.

> Open the docs folder in Explorer (or Finder) and list what is in it.

The agent uses `cua-driver_*` tools: list windows, snapshot a window, click or type by accessibility token, then verify. Keep the machine unlocked. A locked screen or sleeping display hides app windows from accessibility, and actions are refused until you unlock.

### Platform notes

- **Windows:** Cua prefers background input, which classic Win32 apps (for example Windows 10 Notepad) often ignore. Typing and shortcuts may need `delivery_mode: "foreground"`, which briefly takes focus; `hotkey` is the least reliable. Launch apps by full path when a name is ambiguous: `notepad` can resolve to Notepad++. One app with a hung UI Automation provider can make whole-desktop accessibility reads time out; `cua-driver doctor` reports this as `ax_capability`.
- **macOS:** permissions belong to BrickWing, as above.
- **All platforms:** most actions return `effect: "unverifiable"`. That means the input was sent, not that it worked; the agent should read the window back before continuing.

## What you can ask for

| Task                     | What the agent uses                                     |
| ------------------------ | ------------------------------------------------------- |
| Open an app and type     | `launch_app`, `set_value` / `type_text`, `verify_state` |
| Switch or resize windows | `list_windows`, `bring_to_front`, `set_window_frame`    |
| Click what is on screen  | `get_window_state` or `get_desktop_state`, then `click` |
| Clipboard, keys, scroll  | `clipboard_*`, `hotkey`, `press_key`, `scroll`          |
| Several steps at once    | `run_steps`                                             |

Pages in Chrome go through the extension's `browser_*` tools, not Cua; the Cua browser tools are not enabled for this agent.

Prefer accessibility tokens from a fresh `get_window_state` over raw pixel clicks. Tokens go stale after the UI changes; the agent should snapshot again.

`screenshot_quality` is only valid with `screenshot_format: "jpeg"`. PNG is the default and must not include `screenshot_quality`.

## Safety

The agent can click and type in any app you can see. It will not quit Cursor, the terminal, this app, the system shell (`explorer.exe`, Finder), or a browser you are using unless you name that exact target.

Desktop actions follow the same risk tiers as files and the browser: pressing Send, Submit, Approve, or Save over an existing file in a desktop app needs your confirmation right before it happens. Before the first foreground action in a task, the agent tells you it is taking the mouse and keyboard. Scheduled (unattended) runs never use foreground input.
