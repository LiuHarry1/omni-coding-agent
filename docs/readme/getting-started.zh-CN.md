# BrickWing 快速上手

[English](getting-started.md) · 简体中文 · [最新正式版](https://github.com/LiuHarry1/BrickWing/releases/latest)

先准备一个支持工具调用的 AI 模型，以及服务商提供的模型 ID、API 基础地址和密钥。聊天会员不一定包含 API 额度。使用桌面安装包不需要 Git、Node.js 或浏览器插件。

[安装 BrickWing 并连接模型 · 38 秒，MP4，英文字幕](./assets/brickwing-setup.mp4) — 教程使用社区版配置向导和本地测试服务。

<a id="install"></a>

## 下载安装

1. 打开[最新正式版](https://github.com/LiuHarry1/BrickWing/releases/latest)，展开 **Assets**，不要选 **Source code** 源码压缩包。
   - **Mac**：点左上角苹果菜单 →「关于本机」。M 系列芯片选择 `mac-arm64.dmg`，Intel 处理器选择 `mac-x64.dmg`。
   - **Windows**：在「设置 → 系统 → 系统信息」查看系统类型。基于 x64 的电脑选择 `win-x64.exe`。
2. 下载同一版本中的 `SHA256SUMS.txt`。在下载目录打开终端，按系统选择一条命令，把文件名改成实际下载的文件名。

   **macOS 终端**

   ```bash
   shasum -a 256 BrickWing-1.1.1-mac-arm64.dmg
   ```

   **Windows PowerShell**

   ```powershell
   Get-FileHash .\BrickWing-1.1.1-win-x64.exe -Algorithm SHA256
   ```

   将结果与 `SHA256SUMS.txt` 中同名文件对应的校验值比较，忽略字母大小写。如果不一致，请停止安装并重新下载。
3. **Mac**：打开 `.dmg`，把 BrickWing 拖到「应用程序」。**Windows**：打开 `.exe`，按提示安装。Mac 版使用临时签名、未经公证，Windows 版未签名。如果系统警告，请核实来源并遵守设备管理策略，不要关闭系统安全防护。

## 连接 AI 模型

BrickWing v1.1.1 可直接使用[模型配置向导](#model-setup)，无需手动编辑配置文件。

<a id="manual-setup"></a>

<details>
<summary>还在使用旧版 v1.0.0？展开查看手动配置方法</summary>

1. 首次打开 BrickWing，等到聊天窗口出现，然后彻底退出。Mac 上按 **⌘Q**。
2. 找到默认工作区的设置文件：
   - **Mac**：打开访达，按 **⇧⌘G**，输入 `~/.ai-agent/workspace/.ai-agent/`，用纯文本编辑器打开 `settings.json`。
   - **Windows**：在文件资源管理器地址栏粘贴 `%USERPROFILE%\.ai-agent\workspace\.ai-agent`，用记事本打开 `settings.json`。
3. 先备份文件。首次配置时，仅替换 `"models":` 后面那一整组花括号及其内容，保留后面的逗号和其他设置。下面的例子让所有对话任务共用一个模型。如果已有自定义 `vision` 图像配置，请把它保留在与 `large` 同一级的位置。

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

4. 将 `YOUR_MODEL_ID` 和 `YOUR_API_KEY` 换成你的模型 ID 和 API 密钥。使用 Anthropic 时，将 `provider` 改为 `anthropic`，地址改为 `https://api.anthropic.com/v1`。使用兼容 Chat Completions 的服务时，将 `provider` 改为 `openai-compatible`，填写服务商的基础地址，不要加 `/chat/completions`。只有本机运行了对应服务时才能使用 `localhost:4141`。
5. 保存后重新打开 BrickWing。以上配置作用于默认工作区。其他项目可能有自己的 `.ai-agent/settings.json` 或 `.ai-agent/settings.local.json`。手动配置的密钥以明文保存，不要提交到 Git、发到聊天中或放进截图。

</details>

<a id="model-setup"></a>

### 模型配置向导

社区版首次启动时，如果没有自定义模型，会打开「连接你的模型」。也可以点击主界面右上角头像 → **Desktop app → Model setup**。向导右上角可以切换中英文。

**使用公司分发的企业版？** 模型由公司预先配置，不显示向导或个人模型入口。可直接开始对话；如连接失败，请联系管理员。

<img src="./assets/model-setup-zh.png" width="420" alt="BrickWing 中文模型配置窗口，包含服务商、基础地址、模型 ID、API 密钥和测试连接按钮" />

1. 选择 **OpenAI**、**Anthropic** 或**兼容 OpenAI** 的服务。自定义服务使用 HTTPS 地址。本机服务可以使用 `http://127.0.0.1:11434/v1` 这样的地址。
2. 选择或输入服务商支持的模型 ID。确认地址后再填写 API 密钥。兼容 OpenAI 且不需要鉴权的本地服务可以留空。
3. 点击「测试连接」。测试会向服务商发送一条简短请求，不发送文件，可能产生少量费用。连接成功后点击「保存并开始」。如果是在应用内更换模型，先结束正在执行的任务，再点击「保存并重启」。

点击保存会将 API 密钥**以明文写入本机** `~/.ai-agent/.desktop-model.json`。同一账号运行的程序可以读取，请勿分享或提交此文件。向导不访问钥匙串，也不读取旧版加密配置；如果之前只用向导配置过模型，升级后需要重新填写一次。

向导不会回显原密钥。已有的自定义模型设置和管理员策略优先。选择「稍后设置」可先浏览界面，不保存新配置。

## 试试第一个任务

在 **Work Assistant（工作助手）** 输入「请只回复『连接成功』，不要访问文件或执行命令」。收到回复后，选择一个可信的测试文件夹，试试「阅读 README，用三句话介绍这个项目。请勿修改文件」。

桌面工作区默认采用 `bypassPermissions`，工具可能不经逐次确认就执行操作。提示词里的「只读」不等于系统权限限制。只打开可信的工作区，相关文本和文件内容可能会发给模型服务商。

想试网页操作？选择 **Browser Automation**，输入「打开 https://example.com 并告诉我标题」，预期返回 **Example Domain**。桌面版的 `attach` 模式会请求连接正在使用的 Chrome 或 Edge。仅在愿意共享该浏览器时授权。[浏览器模式说明](browser.md)

## 常见问题

- **没有配置窗口**：已有模型配置时，从 **Desktop app → Model setup** 打开向导。旧版 v1.0.0 用户可升级到[最新正式版](https://github.com/LiuHarry1/BrickWing/releases/latest)，或使用[手动配置](#manual-setup)。
- **401 / 403**：检查 API 密钥、模型权限和服务商。**429**：检查额度或稍后重试。
- **404 或不回复**：检查接口类型、基础地址、模型 ID 和当前项目配置。如果使用本地模型，请先启动对应服务。
- **无法保存**：检查磁盘空间和目录权限。请勿用 **Restore initial state** 更换模型，它会删除应用数据、聊天记录和默认工作区。

继续了解：[本地开发](development.md) · [VS Code / Cursor](integrations/vscode-acp.md) · [IntelliJ IDEA](integrations/intellij-acp.md) · [全部文档](../index.md)
