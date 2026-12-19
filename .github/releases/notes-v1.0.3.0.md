# ClassShout 1.0.3.0

- 教师端补齐 Linux 发布，覆盖 x64 与 ARM64：提供自包含 tar.gz、更新包、AppImage、deb 与 rpm，支持首次配置引导、应用内更新和系统通知。
- 教师端 Linux 使用 `arecord` 采集麦克风、`notify-send` 发送提醒、`aplay`/`paplay` 播放语音回复；Windows 包继续使用 NAudio 与托盘气泡。修正此前教师端桌面发布可能误编译到 Linux 命令分支的问题。
- 教室端继续提供 Linux x64/ARM64 的五个格式；中继服务器继续提供 Windows x64/ARM64 zip 与 Linux x64/ARM64 tar.gz。发布流水线在合并前逐项校验教师端、教室端和服务器端的架构附件，缺一即中止。
- 教师端 Linux 包建议安装 `alsa-utils`（语音采集与播放）和 `libnotify-bin`（通知）；没有这些工具时应用仍可启动，只有对应功能不可用。
- Linux 包验收脚本扩展到教师端：在 CI 中可解包启动 tar/deb/rpm/AppImage、实际应用 update.zip、保留教师端配置并验证更新后重启；完整验收可通过手动工作流的 `run_tests` 启用。
- 文档补充教师端 Linux 运行依赖、打包命令与发布范围。
- Android versionCode 升至 24，versionName 1.0.3.0；本版未新增 Android 真机功能验收。

## 验证与限制

- 本地 Linux 解决方案编译通过；Windows 目标发布编译通过，并确认教师端 Windows 产物使用 NAudio/托盘分支。
- 各架构正式产物由 GitHub Actions 在 Windows 与 Linux 原生节点构建；附件清单会强制检查 x64/ARM64 的教师端、教室端和服务器端文件。
- Linux 教师端的完整启动、更新与重启验收包含在 CI 的 Linux 包验收步骤中；ARM64 未做真机人工验收。
- 已知限制：SkiaSharp 2.88.9 的 Android 16 KB 页面兼容警告仍在；Linux 教师端依赖系统音频/通知命令。

Linux 教师端打包与验收说明见 `docs/desktop-update-package.md`。
