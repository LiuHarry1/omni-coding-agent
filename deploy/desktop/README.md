# `deploy/desktop/` — Desktop 发布 seed

桌面版（Electron）安装包自带的工作区模板。首次打开一个还没有 seed 标记的目录时，会把这里的内容拷进该工作区（**不覆盖已有文件**）。

与 Docker SSO 的 [`../workspace-seed/`](../workspace-seed/) 职责相同、内容不同：Docker seed 面向全功能 coding；本目录默认是 **Browser-only** 产品形态。

## 目录

| 路径                                           | 说明                                                                                                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace-seed/.ai-agent/settings.json`       | `agents.picker` / `agents.default` + browser 默认 + `permissions.defaultMode: bypassPermissions`（文件工具访问工作区外路径不弹确认；`deny` 规则仍生效；无密钥） |
| `workspace-seed/.ai-agent/agents/browser.md`   | Browser Automation primary                                                                                                                                      |
| `workspace-seed/.ai-agent/agents/assistant.md` | Work Assistant primary（文件 / 应用 / 系统 / 网页 / 原生桌面应用操作 / 提醒 / 跨会话记忆）                                                                      |
| `workspace-seed/.ai-agent/skills/desktop-gui/` | Work Assistant 首次操作原生桌面应用前加载的控件技巧与平台注意事项                                                                                               |

## 桌面模型配置

- **社区版**（默认，GitHub Release 固定使用）：不打包企业配置。首次启动没有自定义模型时显示向导，之后可从右上角头像 → **Model setup** 打开。
- **企业版**：在仓库根目录单独提供 `enterprise/settings/workspace-seed/.ai-agent/settings.json`（社区源码不含此文件），只写入 `models`，然后重新打包。`large` 必填，`medium`、`small` 和图像服务 `vision` 可选。普通版和带电脑操作的企业包共用这份配置，不显示向导或个人模型入口。已有工作区不需要重置，个人模型和密钥不会合入公司配置，其他工作区设置仍生效。已有系统级托管策略仍优先。

企业版打包时将 `models` 合入所选模板，运行时仍从安装包内的 `workspace-seed/.ai-agent/settings.json` 读取模型，初始化用户工作区时仅复制其他设置。社区版不读取企业模型文件。不要把模型写入 `deploy/` 下的通用模板。

模型地址中的 `localhost` 指用户自己的电脑；如使用网关，请换成实际服务地址。安装包内容可被读取，请勿提交内部凭据或写入 `apiKey`、认证请求头。企业版打包时会检查这些字段。

```bash
# macOS，Intel 将 arm64 换成 x64
BRICKWING_EDITION=community npm run desktop:pack:mac:arm64
BRICKWING_EDITION=enterprise npm run desktop:pack:mac:arm64
```

```powershell
# Windows
$env:BRICKWING_EDITION = 'enterprise'
try { npm run desktop:pack:win } finally { Remove-Item Env:BRICKWING_EDITION }
```

版本在打包时确定，不需要员工设置环境变量。社区版输出到 `dist-desktop/community/`，企业版输出到 `dist-desktop/enterprise/`。请依次构建，两版共用中间产物。SSO 仍由 `BAIZE_DESKTOP_SSO=1` 单独开启；启用后先完成登录。

## `agents.picker` / `agents.default`

| 字段                                 | 语义                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| `picker.modes`                       | 页面上显示的权限模式 allowlist。省略 = `agent/ask/plan` 全显；`[]` = 不显示模式行     |
| `picker.primaries`                   | 页面上显示的 primary allowlist。省略 = 全部 `mode: primary`；`[]` = Specialist 区为空 |
| `default.mode` / `default.agentType` | 新 session 初始态                                                                     |

本 seed 默认：

```json
{
  "agents": {
    "picker": { "modes": ["agent"], "primaries": ["assistant", "browser"] },
    "default": { "mode": "agent", "agentType": "assistant" }
  }
}
```

页面上出现 Work Assistant 和 Browser Automation，新会话默认 Work Assistant；后端是 `permissionMode=agent` + `agentType=assistant|browser`。Work Assistant 的 `browser_*` 依赖 `browser.enabled: true`，`cua-driver_*` 依赖 `mcpServers.cua-driver`，且只在带电脑操作的安装包里可用（见下文“电脑操作（cua-driver）”）。

### 改成全功能 coding

在工作区（或改本 seed 后重新打包）的 `.ai-agent/settings.json`：

```json
{
  "agents": {
    "picker": {
      "modes": ["agent", "ask", "plan"],
      "primaries": ["browser"]
    },
    "default": {
      "mode": "agent",
      "agentType": null
    }
  }
}
```

去掉整个 `agents` 段则回到开发默认：三模式 + 磁盘上全部 primary。

可按需把更多 skills / agents 放进 `workspace-seed/.ai-agent/`。

## 打包

[`electron-builder.config.cjs`](../../desktop/electron-builder.config.cjs) 通过 `extraResources` 把 `workspace-seed` 打进安装目录的 `resources/workspace-seed`。

Packaged Electron 默认 `WORKSPACE=~/.ai-agent/workspace`（启动时 `mkdir`；可用 `AI_AGENT_DIR` 改 basename）。开发态不设 `WORKSPACE`，沿用仓库根。UI 选目录后由请求覆盖。

Electron 在 packaged / 开发态会设置 `WORKSPACE_SEED_DIR`；agent 首次发现该工作区（`loadWorkspaceContributions`）时落盘，与 SSO 共用同一套 seed 逻辑。

## 恢复初始状态

Desktop 的 **Restore initial state** 由 Electron 主进程执行。确认后会先停止
agent，清空 Electron Web Storage，并删除整个 `~/.ai-agent`（或
`AI_AGENT_DIR` 对应目录），其中包括 API Key、默认工作区、聊天、记忆、
计划任务和浏览器 profile；随后应用重启并从本目录的 seed 重新初始化。

用户通过目录选择器打开的外部项目不属于重置边界，项目文件及项目内的
`.ai-agent` 均会保留。Desktop 会将 `AI_AGENT_DATA_DIR` 固定到上述应用
数据目录，以确保计划任务可被完整清理。

```bash
npm run desktop:pack        # 当前平台
npm run desktop:pack:win    # Windows x64
npm run desktop:pack:mac:x64
npm run desktop:pack:mac:arm64
```

### GitHub Release

普通分支推送不会发版。[发布工作流](../../.github/workflows/release.yml) 只接受 `LiuHarry1/BrickWing` 公开仓库的新版本标签。请在该仓库的独立克隆中确认 `origin` 和待发布的公开提交，不要从内部开发仓库推送分支或标签。以下标签仅为示例，务必使用尚未发布的版本号：

```bash
git remote get-url --push origin
git fetch origin master
git log -1 --oneline origin/master
git tag -a v1.1.0-beta.1 origin/master -m "BrickWing 1.1.0-beta.1"
git push origin refs/tags/v1.1.0-beta.1
```

正式版使用 `v1.0.0` 这样的标签；`-alpha.1`、`-beta.1`、`-rc.1` 等后缀会标记为预发布。版本号只在构建环境中写入 `package.json`，不用另提交版本改动。

在 **Actions → Desktop release** 查看进度。CI 通过后，标准 GitHub 托管运行器并行打包 macOS Apple Silicon、macOS Intel 和 Windows x64。开源版不启用企业 SSO，不内置 Cua Driver，Analytics 默认关闭。工作流使用仓库自带的 `GITHUB_TOKEN`，只有创建草稿的任务需要 `contents: write`。

三个安装包都通过检查后，工作流生成发布说明并创建 **Release 草稿**。在 **Releases** 打开草稿，确认两个 `.dmg`、一个 `.exe` 和 `SHA256SUMS.txt` 齐全。在同一目录下载这四个文件后，可用 `shasum -a 256 -c SHA256SUMS.txt`（macOS）核对。macOS 使用临时签名、未公证，Windows 未签名，系统可能提示安全警告。试装确认后，手动点击 **Publish release** 才会公开。

工作流不会覆盖同标签的草稿或正式发布。如果上传中断，先检查并删除不完整的草稿，再从 Actions 重跑工作流；已发布的版本请使用新标签。

### Microsoft SSO（可选，与 Computer Use 独立）

上面的所有命令默认生成无 SSO 版，不需要认证服务或密钥。只有构建时
`BAIZE_DESKTOP_SSO=1` 才会包含登录页和桌面认证模块，产物带 `-sso`。
认证模式和服务地址写入安装包，不由安装后的环境变量或用户设置决定。
`BAIZE_COMPUTER_USE=1` 仍可独立使用，也可以和 SSO 同时启用。

先部署支持在线验证的 auth-service，确保 `/sso/desktop/*` 已代理、
桌面会话表已创建。服务端复用已有的
Entra 配置和 `JWT_SECRET`（HS256），无需新增密钥。打包机和客户端不需要
`JWT_SECRET`，也不应收到它。桌面 JWT 只用于桌面会话，不能代替 Cloud API Token。
构建时将 `BAIZE_DESKTOP_SSO_ORIGIN` 设为实际认证服务的 HTTPS 源（无路径、无末尾 `/`），替换下方示例地址。

```powershell
# Windows PowerShell，仅在本次打包期间启用
$env:BAIZE_DESKTOP_SSO = '1'
$env:BAIZE_DESKTOP_SSO_ORIGIN = 'https://auth.example.com'
try { npm run desktop:pack:win } finally {
  Remove-Item Env:BAIZE_DESKTOP_SSO, Env:BAIZE_DESKTOP_SSO_ORIGIN
}
```

```bash
# macOS，仅对本次命令生效；Intel 改用 desktop:pack:mac:x64
BAIZE_DESKTOP_SSO=1 BAIZE_DESKTOP_SSO_ORIGIN=https://auth.example.com npm run desktop:pack:mac:arm64
```

只有启用 SSO 的安装包使用系统加密保存登录令牌，重启时联网验证通过即可直接进入。非 SSO 包（包括 GitHub Community 版）不包含登录模块，模型向导以本地明文 JSON 保存配置。

SSO 版首次联网登录成功后，自动将本机未绑定的数据（包括已有聊天、设置和 API Key）
绑定到该账号，不再弹窗确认。每次启动、休眠唤醒及运行中每 5 分钟
向 auth-service 在线验证并轮换桌面 JWT。验证失败时停止 Agent 和 Computer Use，
返回登录页；网络暂时不可用时保留加密凭证供下次联网启动重试，不提供离线访问。
会话最长 30 天，无法安全保存凭证时仅在当前进程有效。旧版离线凭证会被清除，
原账号绑定保留。退出只清除桌面登录状态，不退出 Cloud 或解绑；换号必须先确认
恢复初始状态。账号绑定只约束 SSO 版，不加密已有工作区，也不阻止同一 OS 用户
通过文件系统或普通版访问数据。需要强制执行时应配合企业软件分发及系统权限。

#### Desktop 使用统计（普通版和 SSO 版）

两个版本均默认关闭统计和提问预览，不内置上报地址，也不继承云端的 `ANALYTICS_URL`。
开发模式始终关闭。旧配置若没有指定地址，升级后也不会上报。

如需启用，请先配置 [Analytics](../../analytics/README.md#desktop) 并取得用户授权。桌面端不携带共享密钥，使用 Compose 时由受信网关验证并转发上报请求。
在数据目录（默认 `~/.ai-agent/`）中，普通版使用 `telemetry-anonymous.json`，
SSO 版使用 `telemetry-sso.json`，分别配置，重启后生效。

- `{"enabled":true,"url":"https://analytics.example"}`：仅上报版本、用量和事件指标。将示例地址替换为可信的 HTTPS 源，不含路径、查询参数或凭据。
- 另加 `"previews":true` 才会上报通过本地筛查的提问预览（最多 200 字符）。筛查不能排除所有敏感信息。
- `{"enabled":false}` 或删除对应文件即可关闭。配置缺失、无法读取或地址无效时也保持关闭。

#### SSO 验收

```bash
node --test desktop/packaging.test.mjs desktop/auth/client.test.mjs
npm test -- src/desktop-sso.test.ts src/desktop-pack.test.ts src/desktop-reset.test.ts src/server/routes/capabilities.test.ts
npm run build:web
node src/tests/test-factory-reset-desktop-ui.mjs
node src/tests/test-factory-reset-desktop-ui.mjs --sso
```

后两条仅在独立临时目录中测试 Electron；`--sso` 使用测试入口、模拟的
Microsoft 身份和在线认证响应，不会打开真实登录站点。正式分发前：

1. 测试环境先确认 MySQL 表、`/sso/` 代理、同源 Entra 回调以及 Cloud 登录/退出。
2. 在 Windows 和 macOS 各打一次 SSO 版、再打一次普通版。打包后会检查产物中的
   配置和登录文件。普通版断网仍应直接进入；SSO 版首登应打开系统浏览器。
3. 在专用 OS 测试账户确认首登无弹窗自动绑定、重新打开、断网拒绝启动、休眠唤醒、登出后原账号
   可重登而另一账号被拒绝。用可丢弃的数据验收重置，勿使用真实工作目录。
4. 验证流式聊天、重连、预览、目录选择、浏览器自动化，以及开启 Computer Use 时
   的系统授权与退出。确认登出后后台任务停止，Cloud 仍在线。

### 内置 Ripgrep

打包脚本会先运行 `scripts/stage-ripgrep.cjs`，下载清单固定的
Ripgrep 版本，校验归档 SHA-256，并且只把目标平台的 `rg` / `rg.exe`
放进 `resources/ripgrep`。安装和首次启动都不访问网络。

默认从 GitHub Release 下载；构建网络无法访问 GitHub 时，可以将
`RIPGREP_BASE_URL` 指向包含相同归档文件的镜像。镜像不能覆盖清单中的
SHA-256。归档缓存和暂存结果位于被 git 忽略的 `dist/`，可用以下命令检查：

```bash
npm run check:ripgrep -- --target darwin-arm64
```

发行资源同时包含上游的 `LICENSE-MIT` 和 `UNLICENSE`。

### 电脑操作（cua-driver）

是否带电脑操作在打包时决定。`scripts/stage-cua-driver.cjs` 只有在设置了
`BAIZE_COMPUTER_USE=1` 时才把 cua-driver 放进 `resources/cua-driver`；
否则清空该目录。安装包里没有 cua-driver 时，桌面版不会启动 daemon，
macOS 上也不会请求辅助功能和屏幕录制权限，并且不会使用用户自己安装的
Cua（`%LOCALAPPDATA%\Programs\Cua` 或 `~/.local/bin`）。浏览器自动化不依赖
cua-driver，两种安装包都能用。

```powershell
npm run desktop:pack:win                              # 默认：不带 cua-driver
$env:BAIZE_COMPUTER_USE=1; npm run desktop:pack:win   # 带 cua-driver
```

```bash
BAIZE_COMPUTER_USE=1 npm run desktop:pack:mac:arm64
```

设置了 `BAIZE_COMPUTER_USE=1` 但找不到 cua-driver 二进制时打包会失败；
可用 `CUA_DRIVER_BIN` 指定来源。开发态（`npm run desktop:start`）不受影响，
仍会使用本机安装的 cua-driver。

两种安装包使用不同的 seed：带电脑操作时打包
[`../desktop-computer-use/workspace-seed`](../desktop-computer-use/workspace-seed)，
默认打包本目录的 `workspace-seed`。开发态同样按 `BAIZE_COMPUTER_USE` 选择。

本目录的 seed 需手动去掉电脑操作相关内容（`workspace-seed/.ai-agent/`）：

1. 删掉 `settings.local.json` 里的 `mcpServers.cua-driver`。
2. 删掉 `agents/assistant.md` 和 `skills/desktop-gui/`。
3. 在 `settings.json` 和 `settings.local.json` 里把 `agents.default.agentType`
   改为 `browser`，并从 `agents.picker.primaries` 去掉 `assistant`。
4. `settings.json` 里 `disabledTools` 中的 `cua-driver_*` 条目无害，可留可删。

seed 只拷进新工作区；已经初始化过的工作区仍保留旧的 `assistant.md` 和
MCP 配置。安装包不带 cua-driver 时，该 MCP 启动失败，agent 照常运行，只是没有
`cua-driver_*` 工具。

## 验收清单

1. 干净目录打开桌面版：出现 `browser.md`、`assistant.md` 和 `skills/desktop-gui/`，ModePicker 只见 Work Assistant 和 Browser Automation。
2. 新会话为 `agent` + `assistant`。
3. 临时改 settings 为三模式 + `primaries: ["browser"]`：三模式 + 仅 Browser。
4. 去掉 `agents` 段：三模式 + 全部 primary。
5. API 强切不在 allowlist 的 mode/agentType → 400。
