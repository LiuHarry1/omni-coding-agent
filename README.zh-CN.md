<p align="center"><img src="web/public/brickwing.png" width="76" alt="" /></p>
<h1 align="center">BrickWing</h1>
<p align="center"><strong>Give Your Code Wings.</strong></p>
<p align="center">一款开源桌面 AI 助手。连接你自己的模型，读写代码、整理文件、操作浏览器。</p>
<p align="center">
  <a href="README.md">English</a> · 简体中文 ·
  <a href="docs/readme/getting-started.zh-CN.md">安装与配置</a> ·
  <a href="https://github.com/LiuHarry1/BrickWing/releases/latest">最新正式版</a>
</p>

## 下载 BrickWing

**[Mac · 苹果芯片](https://github.com/LiuHarry1/BrickWing/releases/download/v1.0.0/BrickWing-1.0.0-mac-arm64.dmg)** &nbsp; · &nbsp;
**[Mac · Intel 芯片](https://github.com/LiuHarry1/BrickWing/releases/download/v1.0.0/BrickWing-1.0.0-mac-x64.dmg)** &nbsp; · &nbsp;
**[Windows · x64](https://github.com/LiuHarry1/BrickWing/releases/download/v1.0.0/BrickWing-1.0.0-win-x64.exe)**

桌面版 **v1.0.0**，不需要安装 Git 或 Node.js。Mac 用户可在「苹果菜单 → 关于本机」查看芯片，M 系列选「苹果芯片」。[查看安装和校验说明](docs/readme/getting-started.zh-CN.md#install)

<a href="docs/readme/assets/brickwing-demo.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/public/brickwing-desktop.png">
    <img src="docs/readme/assets/brickwing-demo.webp" width="100%" alt="BrickWing 阅读咖啡店项目的 README，用 CSV 生成销售报告，再通过浏览器核对畅销商品的库存。点击打开 30 秒演示。">
  </picture>
</a>

[30 秒演示 · MP4，1080p，英文字幕](docs/readme/assets/brickwing-demo.mp4) — 模型回复由脚本提供，BrickWing 实际读写示例文件并访问本地咖啡店网页。

## 浏览器自动化

> 在 Waveform 上找出价格低于 100 美元的无线耳机，按评分从高到低排序，保存一份对比报告。

<a href="docs/readme/assets/brickwing-browser.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/readme/assets/brickwing-browser-still.webp">
    <img src="docs/readme/assets/brickwing-browser.webp" width="100%" alt="左侧显示 BrickWing 的操作记录，右侧同步显示 Chrome。助手输入搜索词，从 6 款耳机中筛出 3 款，按评分排序并保存 headphones.md。">
  </picture>
</a>

[完整 30 秒视频 · MP4，1080p，英文字幕](docs/readme/assets/brickwing-browser.mp4) — 左侧是 BrickWing，右侧是它控制的 Chrome。模型回复由脚本提供，BrickWing 实际操作本地示例商城并保存报告。

## 桌面自动化：cua-driver

> 用计算器把 TextEdit 里的聚餐账单按四人平分，把总额和每人应付的金额写回原文档。

<a href="docs/readme/assets/brickwing-desktop.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/readme/assets/brickwing-desktop-still.webp">
    <img src="docs/readme/assets/brickwing-desktop.webp" width="100%" alt="左侧是 BrickWing，右侧是 macOS 的 TextEdit 和计算器。助手将 168 美元餐费加上 24 美元小费，除以四，再写回每人 48 美元、合计 192 美元。">
  </picture>
</a>

[完整 30 秒视频 · MP4，1080p，英文字幕](docs/readme/assets/brickwing-desktop.mp4) — 模型回复由脚本提供，工作助手实际操作了两个 macOS 原生应用。演示使用接入 [Cua Driver](docs/readme/desktop-computer-use.md) 的开发版，公开安装包不内置该驱动。

## 开始第一次对话

1. **安装应用。** Mac 打开 `.dmg`，将 BrickWing 拖到「应用程序」；Windows 运行 `.exe`。Mac 版未公证，Windows 版未签名，安装前请先核对文件。
2. **连接模型。** 准备服务商提供的 API 密钥、基础地址和模型 ID。**下载的是 v1.0.0？** 按[配置示例](docs/readme/getting-started.zh-CN.md#manual-setup)设置一次即可。从最新源码运行的用户可以直接用[模型配置向导](docs/readme/getting-started.zh-CN.md#model-setup)。
3. **试试 Work Assistant（工作助手）。** 发送：「请只回复『连接成功』，不要访问文件或运行命令。」收到回复后，选择一个可信的文件夹，试试下面的任务。

> BrickWing 在本机运行。你选择的模型服务商会收到提示词和相关上下文，并可能按用量收费。桌面工作区默认允许工具直接执行操作，不一定每次都询问。建议先用不含敏感数据的测试文件夹。

## 可以让它做什么？

- **理解项目**：「读一下 README，告诉我怎么启动项目。先不要修改文件。」
- **检查代码**：「看看我这次的改动，最值得补测的是哪个边界情况？为什么？」
- **整理文件**：「列出这个文件夹里的 PDF，建议一套命名规则，先不要重命名。」
- **查看网页**：选择 **Browser Automation（浏览器自动化）**，输入「打开 https://example.com，告诉我页面标题。」[了解浏览器权限](docs/readme/browser.md)

## 常见问题

**需要付费吗？** BrickWing 按 MIT 协议开源，不包含模型额度。你可以连接 OpenAI Responses、Anthropic Messages 或兼容 OpenAI Chat Completions 的服务，也可以使用本地模型服务。请选择支持工具调用的模型。

**为什么提示无法连接 `localhost:4141`？** 这是原桌面工作区中的示例服务地址，安装包不包含该服务。请[换成自己的模型配置](docs/readme/getting-started.zh-CN.md#manual-setup)。

**需要浏览器插件吗？** 聊天和处理文件不需要。桌面版默认在你授权后连接 Chrome 或 Edge，也可使用[独立浏览器或扩展模式](docs/readme/browser.md)。操作原生桌面应用需要[单独的 Computer Use 构建](docs/readme/desktop-computer-use.md)，公开安装包不内置 Cua Driver。

## 集成与文档

[VS Code / Cursor](docs/readme/integrations/vscode-acp.md) · [IntelliJ IDEA](docs/readme/integrations/intellij-acp.md) · [TypeScript SDK](sdks/typescript/README.md) · [Docker 部署](deploy/README.md) · [文档首页](docs/index.md)

## 从源码运行

仅开发者需要 Git 和 [Node.js 22 或更高版本](https://nodejs.org/)。在终端中运行：

```bash
git clone https://github.com/LiuHarry1/BrickWing.git
cd BrickWing
npm ci
npm run desktop:dev
```

桌面版会自动启动后端。Web 开发、手动配置和常用命令见[本地开发指南](docs/readme/development.md)。现有 `.ai-agent` 配置和 `BAIZE_*` 环境变量仍可使用。

## 参与贡献

欢迎[反馈问题](https://github.com/LiuHarry1/BrickWing/issues)。请附上系统、应用版本和复现步骤，删除密钥与隐私信息。提交代码前，请补充相关测试并运行 `npm test` 和 `npm run typecheck`。

[Agent 源码指南](src/README.md) · [系统架构](docs/architecture/index.md) · [文档贡献指南](docs/CONTRIBUTING.md) · [发布流程](deploy/desktop/README.md#github-release)

## 许可证

[MIT](LICENSE) · Copyright © 2026 Harry Liu.
