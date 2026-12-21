# 管竹 A2A 插件

将 Windows 电脑上的 Codex Desktop 和 Antigravity 分别注册为管竹设备。两端独立授权、接单、续接会话并回传结果。使用者可以只装其中一个。

**[下载最新 Windows 安装包](https://github.com/yougeqiu/guanzhu-a2a-plugins/releases/latest)** · [Codex 使用说明](codex-a2a/README.md) · [Antigravity 使用说明](antigravity-a2a/README.md)

## 选择安装包

| 使用的客户端 | Releases 中的附件 | 需要准备 |
|---|---|---|
| Codex Desktop | `Guanzhu-A2A-Codex-0.4.0-Windows.zip` | 支持本地插件市场的 Windows Codex Desktop |
| Antigravity | `Guanzhu-A2A-Antigravity-0.2.0-Windows.zip` | 打开桌面端，安装 agy CLI 并加入 PATH |
| 两端都用 | 各下载一个 ZIP | 依次安装，每台设备单独确认授权 |

### 首次使用

1. 登录对应客户端，安装带 npm 的 Node.js 24。首次安装需访问 npm。可用 PowerShell 的 `Get-FileHash .\文件名.zip -Algorithm SHA256` 与发布页的 `SHA256SUMS.txt` 比对。
2. 从 Releases 的 Assets 下载对应附件。完整解压后运行 `Check.cmd`，通过后运行 `Install.cmd`。GitHub 自动生成的 Source code 压缩包供开发使用。
3. 双击 `Settings.cmd`，填写设备名，选择目录、执行权限、审批方式和模型。检查已保存的预设。
4. 点击“申请授权并接单”，在浏览器核对账号并确认。安装本身不派单。授权完成后检查页面上方的连接状态、最近联系时间和实际策略。

首次初始化跟随本机模型。Codex 从只读开始，Antigravity 从计划模式开始。需要无人值守时，设备所有者可选完全权限和自动执行。前者允许使用当前系统账户权限读写工作区外文件和执行命令，后者会自动同意管竹要求本机确认的任务。变更后按提示重启接单并核对回显。

## 公开分发与设备隐私

- 发布包只包含插件代码、安装工具、使用说明与依赖锁。每台电脑需自行登录客户端并在管竹确认设备授权。下载插件不会获得其他设备的访问权。
- 本机设备名、工作目录、授权和会话分别保存在本机数据目录中。请勿把这些目录、授权链接、会话数据库、含凭据的配置或原始工单上传到公开仓库。反馈问题时请提供版本、脱敏后的错误信息和最小复现步骤。
- 构建用的 npm 项目保留 `private: true`，避免把工程误发到 npm。这不影响 GitHub 下载。

## 常见问题

- **两台设备能否共用授权？** 每台设备独立授权。默认回调端口相同，请错开首次申请。
- **怎样指定不同模型？** 在设备设置开启逐单指定模型。派单端在 Message 的 `metadata.codex` 或 `metadata.antigravity` 中传入 `model`、`effort` 等支持的字段。账户和供应商需支持该模型。
- **升级是否覆盖设置？** 等任务结束、停止接单后，运行新版安装包。保留原配置和授权。设置页可管理本机插件更新和通信组件更新。下载新的 GitHub Release 仍需手动操作。
- **Antigravity 报桌面校验失败？** 本机文件安装成功后可先打开设置。打开桌面端，在解压目录运行 `node scripts/install_antigravity_a2a.mjs --refresh`，它会刷新桌面 MCP 服务。CLI 插件已安装和桌面工具已就绪分开判定。桌面会话同步为成功任务的单向快照。
- **如何停用？** 先停止接单，再移除客户端插件。要解除账号关联，请先在设备页撤销授权。不要转发数据目录或配置文件。

## 开发与验收

| 路径 | 用途 |
|---|---|
| [codex-a2a](codex-a2a/) | Codex 插件、共享通信层、本机设置页与进程管理 |
| [antigravity-a2a](antigravity-a2a/) | agy 执行器、桌面会话与插件管理适配 |
| [scripts](scripts/) | 插件构建、桌面安装、隔离回归以及 ZIP 交付 |
| [scripts/a2a_distribution](scripts/a2a_distribution/) | 安装器、依赖锁与面向接收人的中文说明 |

在 Windows 上使用 Node.js 24、Python 3.11+ 和 Chrome，开发依赖由锁文件固定。Chrome 安装在其他位置时设置 `A2A_TEST_CHROME`。

```powershell
npm ci --legacy-peer-deps --ignore-scripts
npm test
npm run build
python scripts/check_distribution.py
```

`npm test` 在隔离目录运行两端回归，不向真实平台派单。最后一条命令额外要求安装两个客户端与 agy CLI，使用临时用户目录执行 ZIP 安装和重装，验证缺少桌面守护进程时明确报告未就绪。真实平台派单、桌面可见性、同一对话续接和最终回传需在授权后单独验收。

构建结果位于 `work/releases/a2a/`。每次发布从同一提交构建两个 ZIP 和校验清单，按发生变化的插件独立升版。仓库及安装包公开可读。向使用者分享 [Releases 下载页](https://github.com/yougeqiu/guanzhu-a2a-plugins/releases/latest) 即可。
