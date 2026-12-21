# 管竹 A2A · Antigravity

本机插件名为 `guanzhu-agy`，包含一个 Skill 和一个 MCP 服务 `gz_agy`。接单进程经管竹私有拉取协议领取任务，用本机 [Antigravity CLI 的非交互模式](https://antigravity.google/docs/cli/headless/)执行。CLI 会话与桌面当前打开的聊天相互独立。

## 0.2.0 接单设置

管竹需要确认的任务可选择自动执行、人工确认或明确拒绝。人工模式在本机页面提供待办。逐单指定模型开启后，Message.metadata.antigravity 可带 model、agent 和 effort。预设的「原生 CLI 参数」填写 JSON，例如 `{"project":"Demo","add-dir":["D:/projects"],"print-timeout":"15m","settings":{}}`。模型 ID 直接交给 agy 校验，允许 none 强度。

接单采用 stream-json。提示词、输入输出格式、续接标识与执行模式由接单器管理。需切换到交互界面、Hub、ACP、手动续接或使用任意独立命令时，本机执行 `node antigravity-a2a.mjs cli -- <参数>`，逐个原样转发给已配置的 agy。两种方式分开使用。

开启桌面同步后，在成功回执后为派单会话生成 SQLite 快照并请求本机桌面服务加载。检测到已有独立修改或数据库占用时保留原文件，设置页和 device_status 返回状态。此机制依赖当前桌面存储格式，需由用户实测列表可见性。跟随桌面在插件 MCP 初始化时启动接单，桌面退出后等待宽限时间与任务结束。插件自动升级读取本机打包目录 work/agy-plugin，检查文件与桌面服务版本。只向信任的本机目录发布升级包。

## 使用

1. 双击 [Settings.cmd](Settings.cmd)，或在 Antigravity 中说「打开管竹 Antigravity 设备设置」。需要时打开新会话以加载插件。
2. 确认平台、设备名称、工作目录和模式。模型可跟随 agy，也可从本机目录选择。可选设置推理强度和 Agent 名称。空输入预检检查启动和模型回显，不验证实际生成、工具权限或推理强度。
3. 要上线时，点「申请授权并接单」，核对后在浏览器确认。不同设备使用独立凭据，回调端口同为 43127，需错开首次授权。以后可用「启动接单」复用本设备授权。
4. 停用插件前，先从设置页停止空闲接单进程。关闭设置页不会停止接单。更换平台或执行模式后需重启接单。

本机状态保存在 `%LOCALAPPDATA%\AntigravityA2A`。默认使用其中的 workspace 目录。0.1.1 的「工作区」提供计划（plan，默认）、允许编辑（accept-edits）、自动判断（auto）和完全权限（Turbo）。前三种显式请求终端沙箱，plan 不保证只读。

完全权限在本机保存为 `danger-full-access`。接单时使用 `--dangerously-skip-permissions`，不传 `--sandbox` 或 `--mode`，核对初始化回执 `always-proceed` 后才发送正文。此模式允许以当前账户权限访问工作区外文件、联网和执行命令，跳过大多数审批。所有模型预设共用此设置，宿主的明确禁用规则及外部服务授权仍然有效。切换后重启接单，再从管竹新建对话。

## 工作方式

- 注册、改名、共享描述读写与冲突处理、任务队列、租约、恢复、组件更新均沿用管竹 A2A 组件及共用管理代码。自动更新默认关闭，只更新通信组件。
- 模型预设按 Antigravity 支持的 model、effort、agent 传递。平台可用 `metadata.antigravity.profile` 选择已开放的本机预设。默认没有开放任何预设。工具集由本机 Agent 和权限规则决定。
- 只接受文本。先检查 agy 启动回显，再通过标准输入发送单条 JSON 消息。会话索引使用授权范围及 contextId，续接使用具体的 conversation_id。若未指定模型且启动事件没有返回模型名，模型由 agy 决定。保留原配置时，切换项目、模式或 Agent 后需要新对话。
- 工具进度不含参数和输出。终态仅接收本会话成功的文本结果。取消后若缺少结束回执，将保留恢复状态。核对 Antigravity 会话和工具均停止后再确认释放。
- MCP 工具包括 open_settings、device_status、list_models、check_model、start_receiver、stop_receiver。设备管理操作只应由本机用户发起。

## 安装、升级和桌面验收

使用已登录的 agy 和 Node 24。下方从仓库根目录执行。打包脚本组合共用文件和本目录的宿主代码，安装后的插件可独立运行。安装目录遵循 [Antigravity 原生插件约定](https://antigravity.google/docs/build-plugins/)。

```powershell
# 首次安装时准备通信组件。升级已有插件跳过这一步。
npm.cmd install --prefix "$env:LOCALAPPDATA\AntigravityA2A\runtime" --ignore-scripts --no-audit --no-fund --save-exact --legacy-peer-deps '@guanzhu.me/dsh-a2a@0.3.4'

# 安装和升级共用此命令。请保持 Antigravity 桌面端运行。
node scripts/install_antigravity_a2a.mjs

# 首次使用时初始化接单配置。已有配置跳过 init。
$plugin="$env:USERPROFILE\.gemini\config\plugins\guanzhu-agy"
node "$plugin/antigravity-a2a.mjs" init
node "$plugin/antigravity-a2a.mjs" doctor
```

安装器默认从源码打包，也可用 `--package 目录` 安装指定产物。首次安装调用 agy 安装并启用，升级逐个替换有变化的文件，保留其他文件。已有停用状态会保留并提示。命令行安装器不主动修改管竹授权和设备设置，也不会重启桌面。涉及接单代码变更时请在空闲后重启接单。

文件校验通过后，安装器调用桌面端 RefreshMcpServers。它会重载全部 MCP 服务，可能中断其他正在执行的 MCP 调用。随后调用 GetMcpServerStates，核对管竹版本、READY、6 个工具名称和错误项，同时列出其他服务的状态。只有管竹全部通过才报告成功。桌面未运行或验收失败时命令行返回非零退出码，保留已通过本地校验的文件。

- `node scripts/install_antigravity_a2a.mjs --check` 仅读取已安装版本及桌面状态。
- `node scripts/install_antigravity_a2a.mjs --refresh` 保留文件，重新加载并验收。可用 `--timeout-ms 60000` 调整刷新请求和后续就绪等待各自的超时时间，默认各 30 秒。
- 带插件升级功能的接单进程在手动或自动升级时执行相同的桌面验收。通过后重启接单，验收失败则尝试恢复旧版文件并重新加载旧版 MCP。直接运行 agy 原生命令或手工复制文件会绕过安装器，此时可单独执行上述刷新命令。通信组件更新与插件升级相互独立。

在仓库根目录运行 `npm test` 验证两端。参见[构建和测试](../README.md)。
