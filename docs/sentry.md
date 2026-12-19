# Sentry 错误监控与遥测开关

ClassShout 的教室端、教师端与中继服务器都可以选择是否向 Sentry 发送错误与性能遥测。

- **默认关闭**。首次启动教室端/教师端、首次安装中继服务器时，配置引导会询问是否启用；之后可随时在设置里修改。
- 用户明确打开后才初始化 SDK 并发送数据；关闭后不再发送。
- DSN 是公开的客户端标识，不是密钥；部署方仍可用 `SENTRY_DSN` 覆盖成自己的项目。

## 首次配置引导

- **教室端**首次启动（本机还没有任何旧配置）会显示引导，可设置教室名称、中继服务器地址、是否允许自签证书，以及是否启用 Sentry 遥测。
- **教师端**首次启动会显示引导，可设置教师名称、中继服务器地址、是否允许自签证书，以及是否启用 Sentry 遥测。
- **中继服务器**在交互式终端里首次启动、且配置尚不存在时会运行控制台引导，询问管理员账号与是否启用 Sentry 遥测。由 systemd、脚本或重定向输出启动时跳过引导，保持原有自动生成配置的行为。

教室端和教师端之后可在 **设置 → 隐私与错误监控** 里重新开关遥测；教师端还可以在设置里修改本机教师名称。

中继服务器可在管理控制台的 **设置** 页开关 Sentry 遥测，修改立即生效并写入 `relay-config.json` 的 `TelemetryEnabled` 字段。

## 环境变量（可选覆盖）

| 变量 | 说明 |
| :-- | :-- |
| `SENTRY_DSN` | 覆盖客户端内置的 Sentry 项目 DSN。通常不需要设置。 |
| `SENTRY_ENVIRONMENT` | 环境名，例如 `production`、`staging`。 |
| `SENTRY_RELEASE` | 发布版本，例如 `v1.0.1.0`。建议与发布包版本一致。 |
| `SENTRY_TRACES_SAMPLE_RATE` | 追踪采样率，取值 `0`–`1`。不填时服务端按 ASP.NET Core 环境决定（Development 1.0，其余 0.1），客户端 Debug 构建 1.0、Release 构建 0.1。 |
| `ASPNETCORE_ENVIRONMENT` | 中继服务器本地联调可设为 `Development`，此时默认全量采样追踪。 |

中继服务器的 `relay-config.json` 里也有 `TelemetryEnabled` 字段，由首次配置引导或控制台设置维护。

## 数据与隐私

- 客户端不主动设置用户身份，发送前也会清空事件里的用户信息。
- 中继服务器不上报请求体；错误事件与事务中的请求对象会被清空，不携带 `X-Auth-Token`、`X-Relay-Token` 等登录令牌或教室/教师凭据。
- `SendDefaultPii = false`。
- 中继服务器的结构化日志只转发 `Error` 级别及以上；模板、正文或参数中出现口令、密码、secret、token、API key 等字样时直接丢弃。管理员首次启动口令只在 `ServerConfig` 的本地启动横幅里出现，该类别不会转发到 Sentry。
- 遥测关闭时，中继服务器会丢弃所有事件、事务与日志回调；客户端会释放 Sentry SDK。客户端与服务端都关闭了自动会话跟踪和客户端报告，关闭状态下不会主动发送遥测数据。

## 发布包与堆栈可读性

`ClassShout.RelayServer.csproj` 已设置：

```xml
<DebugType>embedded</DebugType>
<EmbedAllSources>true</EmbedAllSources>
```

中继服务器的发布包因此把 PDB 与源码内嵌进程序集，不需要单独分发 `.pdb` 文件，生产堆栈仍能显示文件名、行号和源码片段。`scripts/pack.ps1` 已为中继服务器传入 `DebugType=embedded` 与 `EmbedAllSources=true`；教室端与教师端仍按原样使用 `DebugType=none`。

如果手工发布中继服务器，请保留这两个属性，例如：

```bash
dotnet publish src/ClassShout.RelayServer/ClassShout.RelayServer.csproj \
  -c Release -f net10.0 -r linux-x64 --self-contained=true \
  -p:DebugType=embedded -p:EmbedAllSources=true
```

## 本地验证

在教室端/教师端的配置引导或设置里打开 Sentry 遥测（或在中继服务器控制台“设置”页启用），然后在 `Program.cs` 里临时加一个抛出异常的测试路由，访问它并在 Sentry 的 Issues 页面确认事件到达；验证完请删除临时路由，并记得让它走真实的应用启动流程而不是单独调用 `CaptureException`。
