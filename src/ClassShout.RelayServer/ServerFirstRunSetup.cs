namespace ClassShout.RelayServer;

/// <summary>
/// 中继服务器的首次配置引导。只在配置尚不存在、且当前是交互式终端时运行；
/// 被 systemd、脚本或重定向输出启动时保持原来的自动生成行为。
/// </summary>
internal static class ServerFirstRunSetup
{
    public static bool TryRun(string configPath)
    {
        if (File.Exists(configPath)
            || Console.IsInputRedirected
            || Console.IsOutputRedirected
            || string.Equals(Environment.GetEnvironmentVariable("CLASSSHOUT_SKIP_SETUP"), "1", StringComparison.Ordinal))
        {
            return false;
        }

        Console.WriteLine();
        Console.WriteLine("ClassShout 中继服务器 · 首次配置");
        Console.WriteLine("------------------------------------------");
        Console.WriteLine("请先确认下面几项；管理员口令会在启动时自动生成并打印一次。");
        Console.WriteLine();

        var admin = Ask("管理员账号", "admin");
        var telemetry = AskYesNo("是否启用 Sentry 遥测（错误与性能监控，可稍后在控制台关闭）", false);

        if (!ServerConfig.TryCreateSetupFile(configPath, admin, telemetry, out var error))
        {
            Console.WriteLine($"写入配置失败：{error}");
            return false;
        }

        Console.WriteLine($"配置已保存：{configPath}");
        Console.WriteLine(telemetry ? "Sentry 遥测：已启用" : "Sentry 遥测：已关闭");
        Console.WriteLine();
        return true;
    }

    private static string Ask(string prompt, string fallback)
    {
        Console.Write($"{prompt} [{fallback}]：");
        var value = Console.ReadLine()?.Trim();
        return string.IsNullOrWhiteSpace(value) ? fallback : value;
    }

    private static bool AskYesNo(string prompt, bool fallback)
    {
        Console.Write($"{prompt} (y/N)：");
        var value = Console.ReadLine()?.Trim();
        if (string.IsNullOrEmpty(value))
        {
            return fallback;
        }

        return value.StartsWith("y", StringComparison.OrdinalIgnoreCase)
               || value.Equals("是", StringComparison.Ordinal)
               || value.Equals("1", StringComparison.Ordinal);
    }
}
