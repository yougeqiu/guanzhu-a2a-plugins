# 管竹 A2A · Codex 本机插件

管竹把任务发给一台独立的 Codex 设备。插件的 MCP 服务提供管理工具，接单进程负责管竹授权、轮询、取消和回传。从 0.3.0 起，同一授权下相同管竹 contextId 会恢复已绑定的 Codex 会话。执行过程不需要 DSH 服务，也不经过 DSH 模型。

## 0.4.0 任务审批、模型参数与运行设置

在「设备与连接」中分别选择管竹任务审批和本机执行权限。自动执行会继续处理带 approvalRequired 的任务，人工确认会打开本机待办并支持同意或拒绝，明确拒绝才会取消。使用 Codex 原生 on-request 审批时，当前线程发出的命令、文件变更、权限及用户问题会进入本机待办。保存后核对页面上方的运行策略。如果提示重启接单，在空闲时应用。

逐单指定模型开启后，发送方可在 Message.metadata.codex 中传入 model、modelProvider、effort、summary、personality、serviceTier 与模型调优 config。profile 仍对应本机勾选过的预设。本机预设支持嵌套 config 和原生 start、resume、turn 对象。设备设置控制会话标识、正文、权限和目录。不要在预设中填写密钥。选择「采用当前配置与派单参数」会用当前权限、模型和目录尝试恢复已有上下文，宿主不接受时报告错误。

本机插件升级读取受信任的 codex-a2a 目录和 guanzhu-local 市场，核对版本和文件摘要，空闲后安装，切换接单进程。跟随桌面启用后，宿主加载插件 MCP 时复用授权启动，宿主退出超过宽限时间且没有任务或待恢复项时停止。若宿主未加载插件则不会自动上线。

## 0.3.3 执行权限

设置页「工作区」提供只读、工作区写入、工作区写入和联网、完全权限。保存后重启接单，核对运行状态，再从管竹新建对话。已有会话仍绑定原权限。改回其他档位也需要重启接单。

`workspace-network` 采用工作区写入并开启网络。`danger-full-access` 关闭沙箱，允许以当前系统账户权限访问工作区外文件、联网和执行命令。接单时核对 `dangerFullAccess` 和 `never`，实际策略不符会在发送正文前停止。只有本机可以选择权限，所有模型预设共用，外部服务仍需各自的授权。

## 0.3.2 派单时自动连接桌面端

本机设置文件的 `websocket` 设为 `desktop-auto` 后重启接单进程即可启用。只有实际派单触发切换。启动接单、查模型和检查工作区仍走独立 stdio，设置页显示的模式不代表桌面已经连上。改回空字符串并重启接单可关闭此策略。

每次派单先检查 `127.0.0.1:8798` 的监听程序和 Codex 桌面端的连接。缺少服务时启动当前用户安装包内的 app-server。桌面已连接就复用，未打开就启动，连接其他端口或使用内置服务时先验证共享服务，再重启当前用户的 Codex 窗口。正常关闭后若驻留托盘，将结束该主进程。窗口仍有提示无法关闭时停止派发。并发任务共用一次切换，端口冲突或连接失败时不向模型提交任务。

切换可能中断原窗口内正在执行的其他任务。共享服务仅监听本机回环，其他本机进程也能访问。关闭此模式不会自动结束已运行的共享服务。独立启动的共享服务继承组内 CLI 路径，已存在的服务沿用它启动时的环境。

## 0.3.1 桌面会话和命令执行

新派单会话会归入「管竹派单」，按设备名称和时间命名。已有项目只有在唯一根目录与执行目录相同时才会关联。部署时不会移动无关对话。桌面端与独立进程共享持久记录，当前窗口可能要刷新才能看到新记录。实时接管同一运行中轮次需要桌面端和接单端同时使用共享后端。

独立 app-server 不继承仅对桌面注册进程有效的 CODEX_WINDOWS_REGISTERED_CORE 标记。预检和派单时用相同工作目录和沙箱执行一次固定回显，失败后停止提交。可在本机 settings.json 指定 xbotCliPath 为原生 xbot-cli.exe 的绝对路径，仅在接单子进程内将对应目录加入 PATH。切换路径后需重新启动接单，系统 PATH 不受影响。

## 第一次用

0.2.1 起，在「设备与连接」点「申请授权并接单」，再点页内的「确认并打开管竹」。若管竹页面未显示，请回到发起申请的设置页，点击「重新打开授权页」。同一页刷新后仍可在有效期内继续，不需要重复申请。授权链接只在发起申请的页面服务内存中临时保留。不要将链接发给其他人。最终授权请在管竹页面核对设备名称后自行确认。

直接双击 [Settings.cmd](Settings.cmd)，或在 Codex 新会话中说「打开管竹 A2A 设置页」。插件会在默认浏览器打开仅监听本机的设置页，打开和保存都不会申请授权或开始接单。使用完关闭标签页即可，服务在 15 分钟没有收到请求后退出。链接过期请重新打开。

### 0.3.0 的保存规则

普通选项停止输入 600 毫秒后自动保存。设置页只在本机回环地址提供服务。在线操作检查配置版本、进程实例和平台，失败时保留待处理状态。

- **设备名称**对应管竹列表主标题。在线保存会重新注册原设备，失败可重新同步。注册成功只证明管竹接受了请求。设备离线时，下次启动注册。
- **管竹共享描述**从平台读取，点「保存描述到管竹」才会提交。可提交空值。冲突时保留草稿并显示平台新版，可选用任一版本。旧版 deviceDescription 仅保留在本地，避免覆盖云端。草稿存于当前设置页来源的浏览器存储，新端口不共享。
- **模型、目录、工具预设**在接单进程连接时先做临时预检，通过后供后续任务使用。选择保留原配置时，旧对话沿用初始模型，改变工作目录、工具范围或沙箱后需新建对话。工具预设通过 disabledPluginIds 排除选定的 Codex 插件，内置工具仍由宿主管理。
- **工作区写入权限、平台**需在设备空闲时点「应用已保存设置并重启接单」。切换平台会选择独立凭据，首次连接由用户确认。旧平台连接在重启前继续工作。
- **管理授权**可更换账号、取消本次授权或撤销。恢复任务需检查对应会话和工具，确认已停止后手动释放。释放动作本身不会停止工具。
- **版本与更新**管理管竹通信组件。自动更新默认关闭，开启后按原组件的 24 小时计划检查正式版并在空闲时安装。手动安装锁定所选版本。安装后需重启接单。Codex 插件外层仍通过本地市场升级。



在 Codex 新会话中选择「管竹 A2A」，可以直接说以下任意一句。

- “查管竹设备状态，列出本机能用的模型。”
- “先用 gpt-6.2-sol、medium、priority 做预检，不接单。”
- “用 gpt-6.3-astra 和 high 启动管竹接单，允许打开首次授权页。”
- “等设备空闲后停止管竹接单，保留授权。”

也可以双击 [Connect-Codex.cmd](Connect-Codex.cmd) 在前台启动，用默认浏览器确认授权，保持窗口打开。首次确认前请核对设备名称、平台和工作目录。与原 DSH 共用回调端口 43127，两个设备应错开授权。正常启动复用本设备已有授权。停用或卸载插件前先停止接单，卸载插件不会终止已经独立运行的进程。

## 管理和模型配置

配置在 `%LOCALAPPDATA%\CodexA2A\settings.json`。默认工作目录为同级 workspace，默认沙箱为 read-only。需要对特定工程写文件时，本机所有者可把 cwd 改为目标绝对路径并选择 workspace-write。所有型号都共享同一台设备的本地权限。沙箱控制本地命令执行，已授权的外部工具需另行管理。不要将密钥写入配置、模型名或任务正文。

在本目录用 PowerShell 7 执行。预检只创建临时空会话，不调用模型生成答复。

```powershell
.\codex-a2a.ps1 models
.\codex-a2a.ps1 doctor --model gpt-6.2-sol --provider openai --effort medium --tier priority
.\codex-a2a.ps1 connect --profile default
.\codex-a2a.ps1 status
.\codex-a2a.ps1 stop
```

connect 允许打开授权页，并在授权后持续接单。serve 只复用已有授权。run --file 文件路径 直接在本机执行一条 UTF-8 文本任务，不连接管竹。stop 向空闲进程发出停止请求，约 5 秒后复查。MCP 启动的接单进程独立于聊天窗口，不设置开机自启。直接编辑 JSON 后需重新启动接单进程。

在现有配置中调整以下字段，保留其余字段。命令行参数优先于选中预设。自定义提供方先在本机 Codex 中配置，然后使用 modelProvider 指定其 ID。模型名称不设固定名单。可用性由提供方和账号决定。

```json
{
  "profile": "deep",
  "remoteProfiles": ["deep", "fast"],
  "profiles": {
    "deep": { "model": "gpt-6.3-astra", "effort": "high" },
    "fast": { "model": "gpt-6.2-sol", "modelProvider": "openai", "effort": "medium", "serviceTier": "priority" }
  }
}
```

可用字段还有 summary、personality 和 config。config 支持原生嵌套参数，如 model_context_window、model_auto_compact_token_limit 和 model_verbosity。预检核对模型、提供方、推理档位、服务档位、工作目录及沙箱回显。其他参数是否生效仍需提供方实测。serviceTier 为 priority 时可能额外计费。

默认 remoteProfiles 为空，平台无法改变预设。若管竹支持自定义 Message 元数据，可用 `metadata.codex.profile` 指定已开放的预设名。仅支持用户文本部分，不解析正文中的指令来修改配置。不会回传推理过程或工具日志，回传状态、模型、会话和轮次标识、工具名称、耗时和本轮最终文字。带审批标记的任务按接单策略处理。连接断开且无法确认执行已结束时，应先检查相应 Codex 会话与管竹设备租约，避免重复派单。

## 部署与验证

默认用 Desktop 自带 codex.exe 的 stdio app-server。支持将 websocket 设为 desktop 复用 codex-desktop 技能的本地共享端点，也可显式指定回环 ws 地址。stdio 不保证当前窗口实时展示执行过程。MCP 连接正常只代表工具可用，管竹在线还要看 device_status 的 phase、authorized、updatedAt 和 lastContactAt。

本机从 [项目市场](../.agents/plugins/marketplace.json) 安装。迁移到其他 Windows 机器时，先安装 Node 24 和 Codex 桌面端。进入项目根，在 PowerShell 7 运行以下命令。使用桌面端自带的 codex.exe，避免 PATH 指向较旧版本。若 settings.json 已有配置则跳过 init。

```powershell
$exe = (Get-Process -Name codex | Where-Object Path -Like '*\OpenAI.Codex_*\app\resources\codex.exe' | Select-Object -First 1).Path
npm install --prefix "$env:LOCALAPPDATA\CodexA2A\runtime" --ignore-scripts --no-audit --no-fund --save-exact --legacy-peer-deps '@guanzhu.me/dsh-a2a@0.3.4'
node codex-a2a/codex-a2a.mjs init
& $exe plugin marketplace add (Get-Location).Path
& $exe plugin add guanzhu-a2a@guanzhu-local
& $exe plugin list --marketplace guanzhu-local --json
node --test codex-a2a/*.test.mjs
```

插件按 [OpenAI 本地市场说明](https://developers.openai.com/plugins/build/plugins) 打包。当前桌面端用 .codex-plugin/plugin.json 和 .mcp.json，MCP 工作目录设为点号。升级通信包需重新验证内部模块路径与任务契约。源码修改后重新运行 plugin add 刷新本地副本，再打开新会话。
