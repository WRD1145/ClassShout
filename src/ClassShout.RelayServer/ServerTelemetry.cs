namespace ClassShout.RelayServer;

/// <summary>
/// 中继服务器是否允许向 Sentry 发送遥测。
///
/// Sentry 的 ASP.NET Core 集成需要在启动时初始化，但用户可以在首次配置或控制台里
/// 随时开关；这里用一个进程内的开关控制所有 BeforeSend 回调，关闭时所有事件、事务
/// 与日志都会被丢弃，不需要重启服务。
/// </summary>
public static class ServerTelemetry
{
    private static volatile bool _enabled;

    public static bool Enabled
    {
        get => _enabled;
        set => _enabled = value;
    }
}
