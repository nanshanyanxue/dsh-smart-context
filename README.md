# Smart Context · DSH 智能上下文

**v0.6.0** · DeepSeek Harness Desktop · Node.js 24+ · [MIT 与 Apache-2.0](NOTICE.md)

为 DeepSeek Harness 桌面端提供上下文看板、工具输出优化和请求计量。适合长时间查代码、排日志、跟进后台任务的会话。

**为什么一直在等？** 展开「运行概览」可以分别看发送前准备、请求到首个增量、原生流到首段文本或工具、工具执行到结果提交。再结合推理占比和缓存变化，判断时间主要花在哪一步。

[安装](#安装) · [使用说明](GUIDE.md) · [测试与边界](BENCHMARK.md) · [第三方许可](NOTICE.md)

![运行概览。截图来自隔离实例，数值为合成样例](docs/v06-timing.png)

*截图来自隔离的 DSH 实例，数值仅供界面演示。另见[优化设置](docs/v06-controls.png)、[请求与缓存](docs/v06-wire.png)与[深色窄屏](docs/v06-narrow.png)。*

## 核心功能

| 场景 | 处理方式 |
| --- | --- |
| 长源码读取 | 校验行序、缩进、空行与尾注，每 8 行标一次位置。优先保留完整可见正文，仍然超限时提供可回查节选。 |
| 工具结果过长 | 按类别控制预算，保留失败、超时和转后台等状态。完整脱敏副本保存失败时，交回宿主处理。 |
| 重复检索 | 保留每次真实读取。支持一次提取多个命中、重叠窗口和 UTF-16 精确区间。 |
| 请求和缓存 | 显示输入、命中、推理占比和可归属请求的变化。在途推断与直接归属分开计数。 |
| 压缩后查证 | 沿 DSH 的原生事件定位来源，支持嵌套替换。原生引擎继续决定压缩、重试和恢复。 |
| 快速暂停 | 总开关保留七项偏好。暂停时仍有脱敏、看板和用量统计。 |

## 安装

已验证 Windows x64、DSH Desktop 0.2.2-rc.5、Node.js 24 和 26、PowerShell 7。仓库包含已生成的客户端，运行依赖由 DSH 宿主提供。无需安装独立的 dsh-context 或额外的模型服务。

1. 在 PowerShell 7 中把本仓库克隆到长期保留的本地目录。先运行完整性检查。

~~~powershell
git clone https://github.com/nanshanyanxue/dsh-smart-context.git
Set-Location -LiteralPath .\dsh-smart-context
node scripts/check-inspector.mjs
node scripts/compose-client.mjs --check
~~~

2. 完全退出 DSH。以下脚本适用于已初始化、使用 pnpm v9 锁文件的 Windows 桌面配置。先用 `-WhatIf` 预演。

~~~powershell
.\scripts\Switch-SmartContext.ps1 -WhatIf
~~~

3. 确认目标配置正确后执行切换。脚本会备份原配置并输出备份目录，建立指向当前目录的联接，更新桌面依赖、启动项和锁文件。独立的 `dsh-context`、`billion-context`、`dsh-wire-telemetry` 将退出这份配置的直接加载清单，原目录保留。脚本遇到冲突会拒绝覆盖。

~~~powershell
.\scripts\Switch-SmartContext.ps1
~~~

4. 启动 DSH，打开「插件 → Smart Context · 智能上下文 → 运行概览」。会话中可使用 `/context`，右侧栏可查看「上下文洞察」。

### 暂停与恢复

日常暂停使用「优化设置 → 优化总开关」。如果需要还原安装前的配置，先退出 DSH，在原仓库目录运行以下命令。把示例路径换成切换时输出的备份目录。配置有后续编辑时，脚本会拒绝覆盖。

~~~powershell
$backup = 'C:\example\path-to-switch-backup'
.\scripts\Switch-SmartContext.ps1 -Mode Restore -Backup $backup -WhatIf
.\scripts\Switch-SmartContext.ps1 -Mode Restore -Backup $backup
~~~

## 可选组件

- [Purge Audit](plugins/dsh-purge-audit/README.md) 是独立的单会话防御评测插件。默认关闭，关闭时清空本轮评测。不会随主插件的安装脚本启用。
- [WorkBuddy 接入示例](integrations/workbuddy/README.md) 提供本机转发计量和 Windows 安装发现的源代码。需要连接插件配合。主插件在未接入时仍能使用。

## 数据与隐私

Smart 的数值账本保存在本机 DSH 数据目录的 `telemetry` 下。完整脱敏副本可能包含敏感业务文本，与数值账本分开存放。自动遮盖存在漏判风险，请勿提交私密内容、凭据文件、会话日志或本地回查副本。内置看板沿用上游公开价格表的网络查询与缓存逻辑。正常模型调用及原生摘要仍遵循 DSH 的服务和计费设置。

## 开发

~~~powershell
node --test
node scripts/check-inspector.mjs
node scripts/compose-client.mjs --check
~~~

只运行本地模拟和单元测试时无需模型账号。带宿主的集成测试、可选依赖和样本范围详见 [BENCHMARK.md](BENCHMARK.md)。

原创代码采用 [MIT](LICENSE)。内置 dsh-context 0.87.1 看板及其适配遵循 [Apache-2.0](vendor/dsh-context/LICENSE)，来源和修改说明见 [NOTICE.md](NOTICE.md)。本项目为独立社区插件。
