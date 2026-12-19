using System.Globalization;
using Sentry;

namespace ClassShout.Core.Remote;

/// <summary>
/// 客户端的 Sentry 遥测入口。
///
/// 遥测默认关闭，只有用户在首次配置引导或设置里明确打开时才会初始化 SDK。
/// DSN 是公开的客户端标识；部署方仍可用 SENTRY_DSN 覆盖成自己的项目。
/// </summary>
public static class Telemetry
{
    /// <summary>ClassShout 的 Sentry 项目 DSN（公开客户端标识，不是密钥）。</summary>
    public const string DefaultDsn =
        "https://2c2b2b8d81919a2bdcfcebc46a1630ad@o4510754887565312.ingest.de.sentry.io/4512629004501072";

    private static readonly object Gate = new();
    private static IDisposable? _session;

    /// <summary>优先使用部署方通过环境变量覆盖的 DSN，否则使用内置项目 DSN。</summary>
    public static string ResolveDsn()
    {
        var overridden = Environment.GetEnvironmentVariable("SENTRY_DSN");
        return string.IsNullOrWhiteSpace(overridden) ? DefaultDsn : overridden.Trim();
    }

    /// <summary>
    /// 打开或关闭遥测。重复调用是幂等的；关闭时释放 SDK 并把已排队事件冲刷掉。
    /// </summary>
    /// <param name="enabled">用户是否同意发送遥测。</param>
    /// <param name="component">组件标签，例如 classroom / teacher。</param>
    public static bool Apply(bool enabled, string component)
    {
        lock (Gate)
        {
            if (!enabled)
            {
                DisableLocked();
                return false;
            }

            var dsn = ResolveDsn();
            if (string.IsNullOrWhiteSpace(dsn))
            {
                DisableLocked();
                return false;
            }

            if (_session is not null)
            {
                return true;
            }

            _session = SentrySdk.Init(options =>
            {
                options.Dsn = dsn;
                options.Environment = ResolveEnvironment();
                options.Release = ResolveRelease(component);
                options.SendDefaultPii = false;
                options.AutoSessionTracking = false;
                options.SendClientReports = false;
                options.TracesSampleRate = ResolveSampleRate();
                options.DefaultTags["component"] = component;
                options.SetBeforeSend((@event, _) =>
                {
                    // 客户端不主动设置用户身份；即便将来被别的代码写入，也不外发。
                    @event.User = null!;
                    return @event;
                });
            });

            return _session is not null;
        }
    }

    public static void Disable()
    {
        lock (Gate)
        {
            DisableLocked();
        }
    }

    private static void DisableLocked()
    {
        _session?.Dispose();
        _session = null;
    }

    public static bool IsEnabled => SentrySdk.IsEnabled;

    private static string ResolveEnvironment()
    {
        var overridden = Environment.GetEnvironmentVariable("SENTRY_ENVIRONMENT");
        if (!string.IsNullOrWhiteSpace(overridden))
        {
            return overridden.Trim();
        }

        return BuildIsDebug() ? "development" : "production";
    }

    private static string ResolveRelease(string component)
    {
        var overridden = Environment.GetEnvironmentVariable("SENTRY_RELEASE");
        if (!string.IsNullOrWhiteSpace(overridden))
        {
            return overridden.Trim();
        }

        var version = typeof(Telemetry).Assembly.GetName().Version?.ToString() ?? "unknown";
        return $"{component}@{version}";
    }

    private static double ResolveSampleRate()
    {
        var configured = Environment.GetEnvironmentVariable("SENTRY_TRACES_SAMPLE_RATE");
        if (double.TryParse(configured, NumberStyles.Float, CultureInfo.InvariantCulture, out var rate)
            && rate is >= 0 and <= 1)
        {
            return rate;
        }

        return BuildIsDebug() ? 1.0 : 0.1;
    }

    private static bool BuildIsDebug()
    {
#if DEBUG
        return true;
#else
        return false;
#endif
    }
}
