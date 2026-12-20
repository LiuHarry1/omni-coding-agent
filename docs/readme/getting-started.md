# BrickWing Quick Start

English · [简体中文](getting-started.zh-CN.md) · [Latest release](https://github.com/LiuHarry1/BrickWing/releases/latest)

You need an AI model with tool support. Have its model ID, API base URL and API key ready. A chat subscription does not necessarily include API access. You do **not** need Git, Node.js or a browser extension to use the desktop installer.

[Install BrickWing and connect a model · 38 seconds, MP4](./assets/brickwing-setup.mp4) — The walkthrough uses the community setup wizard and a local test server.

## Install

1. Open [Releases](https://github.com/LiuHarry1/BrickWing/releases/latest) and expand **Assets**. Choose an installer, not the source code archive.
   - **Mac:** Apple menu → **About This Mac**. An M-series chip needs `mac-arm64.dmg`; an Intel processor needs `mac-x64.dmg`.
   - **Windows:** Settings → System → About → **System type**. For an x64-based PC use `win-x64.exe`.
2. Download `SHA256SUMS.txt` from the same release. To check your installer, run the matching command in your Downloads folder, substituting the exact filename for your version.

   **macOS Terminal**

   ```bash
   shasum -a 256 BrickWing-1.1.1-mac-arm64.dmg
   ```

   **Windows PowerShell**

   ```powershell
   Get-FileHash .\BrickWing-1.1.1-win-x64.exe -Algorithm SHA256
   ```

   Compare the hash with the matching filename in `SHA256SUMS.txt` (case does not matter). If it differs, stop and download again.
3. **Mac:** open the disk image and drag BrickWing to Applications. **Windows:** launch the installer. The Mac builds are ad-hoc signed but not notarized; Windows builds are unsigned. If your OS warns you, check the download source and your organization's policy. Don't disable security protections.

## Connect a model

Use [Model setup](#model-setup) in BrickWing v1.1.1. No need to edit a settings file.

<a id="manual-setup"></a>
<details>
<summary>Still using v1.0.0? Manual setup for the old installer</summary>

1. Open BrickWing once and wait for the chat window. Quit completely. On a Mac, use **⌘Q**.
2. Open the default workspace settings in a plain-text editor:
   - **Mac:** In Finder press **⇧⌘G**, enter `~/.ai-agent/workspace/.ai-agent/`, then open `settings.json`.
   - **Windows:** Paste `%USERPROFILE%\.ai-agent\workspace\.ai-agent` into File Explorer, then open `settings.json` with Notepad.
3. Back up the file. In a fresh install, replace the **value of `models` only** (the object after `"models":`) with the following example. Keep the rest of the file, including the comma before the next setting. This uses one chat model for all tiers. If you have a custom `vision` profile, keep it alongside `large`.

   ```json
   {
     "large": {
       "provider": "openai",
       "baseURL": "https://api.openai.com/v1",
       "model": "YOUR_MODEL_ID",
       "apiKey": "YOUR_API_KEY"
     }
   }
   ```

4. Replace both placeholders. For Anthropic use `anthropic` and `https://api.anthropic.com/v1`. For Chat Completions use `openai-compatible` and the provider's base URL, **without** `/chat/completions`. `localhost:4141` only works if you run a service there.
5. Save and reopen BrickWing. This file applies to the default workspace. Other projects can have their own `.ai-agent/settings.json` and `.ai-agent/settings.local.json`. Manual settings store keys in plain text: never commit them, paste them into chat or include them in screenshots.

</details>

### Model setup

**Connect your model** opens on first launch if you haven't configured a model. You can also open **Desktop app** (the avatar at the top right) → **Model setup**. To switch languages, use the top-right language button.

**Using an enterprise build?** Your company supplies the models, so the wizard and personal model menu are unavailable. Start chatting directly. If the connection fails, contact your administrator.

<img src="./assets/model-setup.png" width="420" alt="BrickWing model setup with provider, API base URL, model ID, API key and Test connection" />

1. Select **OpenAI**, **Anthropic**, or **OpenAI-compatible**. For a custom service enter its HTTPS base URL. Local servers can use HTTP on localhost, for example `http://127.0.0.1:11434/v1`.
2. Pick or type an exact model ID supported by your provider. Enter the API key **after** the URL. It is optional for a compatible local server without authentication.
3. Click **Test connection**. This sends a short request to the chosen provider, not your files. API charges may apply. On success choose **Save & start**, or **Save & restart** if changing the model. Finish any active tasks before restarting.

Saving writes your API key **in plain text** to `~/.ai-agent/.desktop-model.json`. Programs running as your user can read it. Do not share or commit this file. The wizard does not access Keychain or read the old encrypted profile. If you relied on that profile, enter your settings once after upgrading.

Existing custom settings and managed policies take precedence. **Set up later** opens the app without saving a profile. Adding a new key requires entering it again; the previous key is not displayed.

## Try your first task

In **Work Assistant**, send *“Reply with ‘Connected’ without opening files or running commands.”* A reply verifies the model connection. Then choose a trusted test folder and ask *“Summarize the README in three bullets. Do not change any files.”*

The default desktop workspace uses `bypassPermissions`: tools may act without a confirmation prompt. A prompt asking for read-only work is not a permission boundary. Only open trusted workspaces. Relevant text and file contents may go to your model provider.

For a browser task, choose **Browser Automation** and ask *“Open https://example.com and tell me the title.”* Expect **Example Domain**. Desktop `attach` mode asks to connect to your running Chrome or Edge. Only grant access if you intend to share that browser. See the [browser guide](browser.md) for alternatives.

## Troubleshooting

- **No wizard:** If you already have model settings, open **Desktop app → Model setup**. On v1.0.0, upgrade to the [latest release](https://github.com/LiuHarry1/BrickWing/releases/latest) or use [manual setup](#manual-setup).
- **Access denied / 401 / 403:** check the API key, model access and chosen provider. **429:** check your API quota or retry later.
- **No reply / 404:** verify the API protocol, base URL and model ID. A local model server must be running. Check for project overrides before changing global settings.
- **Cannot save:** check disk space and folder permissions. Do not use **Restore initial state** to change a model; it deletes app data, chats and the default workspace.

Next: [Run from source](development.md) · [VS Code / Cursor](integrations/vscode-acp.md) · [IntelliJ IDEA](integrations/intellij-acp.md) · [All guides](../index.md)
