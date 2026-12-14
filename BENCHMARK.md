# 测试与性能边界

## 先验证什么

对照同一任务的正确性、关键证据完整性、请求数、发送文本、执行耗时和可回查性。工具文本变短可能导致二次读取，推理 token 少的步骤也可能等待很久。比较时需要把这些情况分开。

## 本地验证

主插件版本 0.6.0，在 Windows x64 的 DSH Desktop 0.2.2-rc.5 上使用 Node 24 和 26 验证。常规测试使用合成数据和本机回环服务，无需模型密钥。

~~~powershell
node scripts/check-inspector.mjs
node scripts/compose-client.mjs --check
node --test
~~~

没有 DSH 宿主时，依赖它的集成测试会明确跳过。要覆盖原生工具、会话和 Cordis 生命周期，可将 DSH_RUNTIME_PACKAGE 设置为本机可信的 DSH 运行时 package.json 的绝对路径。具备兼容的 WorkBuddy 连接插件且已实现本库的转发接口时，可再显式设置 DSH_TEST_WORKBUDDY=1。两项都只在当前测试进程环境中设置。

~~~powershell
$env:DSH_RUNTIME_PACKAGE = 'C:\example\DeepSeek Harness\resources\app\dsh\package.json'
node --test
.\test\Verify-Switch.ps1
.\test\Verify-Switch-Edges.ps1
~~~

## 受控对照

使用真实 AgentLoop、原生读取工具、pi-ai 适配器和回环转发，模型上游、文件和账号存储使用测试替身。四组各运行 4 个场景，每场景重复 8 次，交替执行。模型档位固定为 low，无远程缓存。计时从提交到会话空闲。目标行缺失时，固定测试策略会按既知行号补读一次。所有任务均核对首行、目标行与尾行。变更场景同时检查新值和敏感字段遮盖。

| 受控样本 | 正确 | 请求数 | 完整请求 JSON 离线 token | 任务合计耗时 |
| --- | ---: | ---: | ---: | ---: |
| 0.5 暂停，旧连接器 | 32/32 | 72 | 271,968 | 29.17 秒 |
| 0.5 开启，旧连接器 | 32/32 | 80 | 334,700 | 32.40 秒 |
| 0.6 暂停，新连接器 | 32/32 | 72 | 271,968 | 5.93 秒 |
| 0.6 开启，新连接器 | 32/32 | 72 | 214,168 | 6.06 秒 |

- 同用新连接器，开启优化时请求 JSON 离线 token 比暂停少 21.25%。两组请求数相同，未观察到单独开启 Smart 能稳定提速。
- 1,800 行源码第 1,153 行落入旧版省略区，旧版要发 3 次请求，新版只需 2 次。目标在第 1,044 行时，两个版本都是 2 次。5 行短文件的请求文本未缩短。读取后内容变更时，两版都保留了真实重读。
- 两个开启组的 Windows 安装发现中位时间从约 380 ms 降至 65 ms。速度差主要来自可选的安装检查优化。新构建程序首次运行可能较慢，测试中一次接近 9 秒。以上时间无法外推到公网模型、其他硬件或实际账单。
- 分词器为 DeepSeek-V4.1-Flash 的固定版，版本及校验值见 [GUIDE.md](GUIDE.md)。统计对象是序列化 JSON。服务端的聊天模板、缓存价格、积分和模型判断不在测量范围内。

## 可选复测

[scripts/benchmark-loop.mjs](scripts/benchmark-loop.mjs) 是针对配套连接插件的开发工具。它依赖特定版本导出的适配器与转发器，扫描模式还需要对应的 Windows 自动发现模块。主插件日常运行不需要这些开发依赖。仓库未附真实账号存储、旧连接插件安装包、历史对话或分词器。

在已安装并核对兼容连接器的 Windows 环境中，设置好 DSH_RUNTIME_PACKAGE，使用带固定 tokenizers 版本的 Python 和已校验分词文件运行。最后的数字为轮换区块数。默认比较当前开启与暂停，若另提供旧版主插件及旧连接器的绝对目录则比较四组。

~~~powershell
node scripts/benchmark-loop.mjs $python $tokenizer 2
node scripts/benchmark-loop.mjs $python $tokenizer 2 $oldSmart $oldConnector scan
~~~

只使用自己信任的本地代码。模拟测量不改变当前桌面配置。另见 [原生裁剪后回查测试](test/agent-loop.test.mjs)、[转发并发与失败保护](test/workbuddy-link.test.mjs) 和 [源码预算测试](test/read-budget.test.mjs)。
