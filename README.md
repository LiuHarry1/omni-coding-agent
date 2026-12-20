<p align="center"><img src="web/public/brickwing.png" width="76" alt="" /></p>
<h1 align="center">BrickWing</h1>
<p align="center"><strong>Give Your Code Wings.</strong></p>
<p align="center">An open-source desktop assistant for working with code, files, and the web. Bring your own AI model.</p>
<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a> ·
  <a href="docs/readme/getting-started.md">Quick start</a> ·
  <a href="https://github.com/LiuHarry1/BrickWing/releases/latest">Latest release</a>
</p>

## Download BrickWing

**[Mac · Apple Silicon](https://github.com/LiuHarry1/BrickWing/releases/download/v1.1.0/BrickWing-1.1.0-mac-arm64.dmg)** &nbsp; · &nbsp;
**[Mac · Intel](https://github.com/LiuHarry1/BrickWing/releases/download/v1.1.0/BrickWing-1.1.0-mac-x64.dmg)** &nbsp; · &nbsp;
**[Windows · x64](https://github.com/LiuHarry1/BrickWing/releases/download/v1.1.0/BrickWing-1.1.0-win-x64.exe)**

Desktop **v1.1.0** · No Git or Node.js required. On a Mac, check **Apple menu → About This Mac**: choose Apple Silicon for an M-series chip. [Verify your download and install](docs/readme/getting-started.md#install).

<a href="docs/readme/assets/brickwing-demo.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/public/brickwing-desktop.png">
    <img src="docs/readme/assets/brickwing-demo.webp" width="100%" alt="BrickWing reads a coffee shop README, writes a sales report from a CSV and checks the best seller’s stock in a browser. Open the 30-second video.">
  </picture>
</a>

[30-second demo · MP4, 1080p](docs/readme/assets/brickwing-demo.mp4) — Scripted model replies, real file and browser actions on a sample storefront.

## Browser automation

> Find wireless headphones under $100 on Waveform. Rank by rating and save a report.

<a href="docs/readme/assets/brickwing-browser.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/readme/assets/brickwing-browser-still.webp">
    <img src="docs/readme/assets/brickwing-browser.webp" width="100%" alt="BrickWing’s action log on the left and Chrome on the right. The agent types a search, filters six results down to three, sorts by rating and saves headphones.md.">
  </picture>
</a>

[Full 30-second video · MP4, 1080p](docs/readme/assets/brickwing-browser.mp4) — Watch BrickWing on the left control Chrome on the right. The model is scripted; the browser actions and report are real. Waveform is a local sample store.

## Desktop automation with cua-driver

> Use Calculator to split the bill in TextEdit four ways. Add the total and each share to the note.

<a href="docs/readme/assets/brickwing-desktop.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/readme/assets/brickwing-desktop-still.webp">
    <img src="docs/readme/assets/brickwing-desktop.webp" width="100%" alt="BrickWing on the left operates macOS Calculator and TextEdit on the right. It adds a $24 tip to a $168 dinner, divides by four and writes $48 per person and $192 total into the note.">
  </picture>
</a>

[Full 30-second video · MP4, 1080p](docs/readme/assets/brickwing-desktop.mp4) — A scripted model guides Work Assistant. The macOS windows and actions are real. This demo uses a development build with [Cua Driver](docs/readme/desktop-computer-use.md), which is not bundled with the public installers.

## Your first conversation

1. **Install.** Open the `.dmg` and drag BrickWing to Applications, or run the Windows `.exe`. These builds are not notarized on macOS or signed on Windows. Check the installer before proceeding.
2. **Connect a model.** In [Model setup](docs/readme/getting-started.md#model-setup), choose your provider, enter the base URL, model ID and API key, then click **Test connection** → **Save & start**. Already configured? Open **Desktop app → Model setup** from the top-right avatar.
3. **Try Work Assistant.** Send: *“Reply with ‘Connected’ without opening files or running commands.”* If you get a reply, choose a trusted folder and try one of the tasks below.

> BrickWing runs on your computer. Your chosen provider receives prompts and relevant context and may charge for API usage. The desktop workspace allows tools to act without asking each time. Start with a test folder, not sensitive files.

## What can I try?

- **Understand a project:** “Read the README and explain how to run this project. Do not change any files.”
- **Find a bug:** “Look at the current diff. Which edge case should I test first, and why?”
- **Work with files:** “List the PDFs in this folder and suggest a naming scheme. Don’t rename anything yet.”
- **Check a website:** Select **Browser Automation** and ask: “Open https://example.com and tell me the page title.” [Browser access and permissions](docs/readme/browser.md)

## Common questions

**Do I need a subscription?** BrickWing is MIT licensed. You supply the model. Use OpenAI Responses, Anthropic Messages, or an OpenAI-compatible Chat Completions endpoint, including a local server. Choose a model with tool support.

**Why does the app try `localhost:4141`?** Older workspaces may reference this example server. It isn't bundled. Open [Model setup](docs/readme/getting-started.md#model-setup) and check for custom workspace settings that override your profile.

**Do I need a browser extension?** No for chat or file tasks. Desktop browser automation defaults to connecting to Chrome or Edge with your permission. [Isolated browsing and extension mode](docs/readme/browser.md) are alternatives. Native desktop control requires a [separate Computer Use build](docs/readme/desktop-computer-use.md); the public installers do not bundle Cua Driver.

## Integrations and guides

[VS Code / Cursor](docs/readme/integrations/vscode-acp.md) · [IntelliJ IDEA](docs/readme/integrations/intellij-acp.md) · [TypeScript SDK](sdks/typescript/README.md) · [Docker deployment](deploy/README.md) · [Documentation](docs/index.md)

## Build from source

Developers need Git and [Node.js 22+](https://nodejs.org/). Run these commands from a terminal:

```bash
git clone https://github.com/LiuHarry1/BrickWing.git
cd BrickWing
npm ci
npm run desktop:dev
```

The desktop app starts its own backend. See [Local development](docs/readme/development.md) for the Web UI, manual settings and commands. Existing `.ai-agent` settings and `BAIZE_*` variables are still supported.

## Contributing

[Report an issue](https://github.com/LiuHarry1/BrickWing/issues) with your OS, app version and steps to reproduce. Remove keys and private data. For a code change, include a test and run `npm test` and `npm run typecheck` before opening a pull request.

[Agent source guide](src/README.md) · [Architecture](docs/architecture/index.md) · [Documentation guide](docs/CONTRIBUTING.md) · [Release workflow](deploy/desktop/README.md#github-release)

## License

[MIT](LICENSE) · Copyright © 2026 Harry Liu.
