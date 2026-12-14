# WorkBuddy 可选接入

此目录面向连接插件维护者。Smart Context 独立可用。只安装主插件不会自动启用本目录的安装检查器，也不会自动替换已安装的连接插件。

## 本机转发计量

pi-ai 发起的调用经过本机 HTTP 转发时，原来的异步上下文可能丢失。在连接插件完成本机来源、权限、方法和内容类型检查后，第一次 await 之前，用 [bindLoopbackChat](lib/loopback-chat.mjs) 包装现有的单次转发函数。

~~~js
import { bindLoopbackChat } from './lib/loopback-chat.mjs'

// 在已经通过检查的聊天处理函数中执行
const invoke = bindLoopbackChat(req.socket, (...args) => client.chatStream(...args))
// 继续执行连接插件原有的请求准备逻辑，再调用一次
const result = await invoke(credential, prepared, controller.signal)
~~~

此接口仅在同一 Node 进程生效。诊断频道只传本机端口对，不附加网络字段。缺少观察者时原样返回转发函数。Smart 端源码见 [workbuddy.js](../../src/wire/workbuddy.js)。冲突、跨重载旧连接和失效会话不会提供确定归属依据。请求重试不能触发基于首次成功的建议。

## Windows x64 自动发现

[查询模块](lib/windows-uninstall-scan.js)提供固定的三处卸载登记只读扫描。调用方负责按产品和地区筛选、验证安装布局、判断多安装歧义、检查当前版本并处理取消。仅提供安装路径的候选信息。不得执行登记中的卸载字符串。

默认可用系统 PowerShell 查询。若需要减少反复启动解释器的开销，可在可信的 Windows x64 构建机上，用 PowerShell 7 和系统 .NET Framework64 编译器构建短进程。

~~~powershell
New-Item -ItemType Directory -Path .\build
.\scripts\Build-UninstallScan.ps1 -OutputDirectory .\build
~~~

核对构建结果后，将 WindowsUninstallScan.exe 和 WindowsUninstallScan.json 放到本目录的 lib 下，保留配套的 scripts/WindowsUninstallScan.cs。缺件或哈希不匹配时使用原有的 PowerShell 查询。已启动的扫描超时或失败时本次返回失败。构建记录只能校验文件配套关系，不代表独立签名。

此处提供与 [dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) 配套的局部接入源码，不包含第三方连接器本体、登录处理、账号数据或预编译程序。参见 [MIT 许可](LICENSE)。
