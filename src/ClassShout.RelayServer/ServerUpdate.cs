using System.Security.Cryptography;
using System.Text.RegularExpressions;
using ClassShout.Core.Remote;

namespace ClassShout.RelayServer;

/// <summary>一次服务器更新检查的结果；字段名会直接成为控制台接口的 JSON 字段。</summary>
public sealed record ServerUpdateInfo(
    string CurrentVersion,
    string Runtime,
    bool Ok,
    string? Error,
    string? LatestVersion,
    bool HasUpdate,
    string? Notes,
    string? PageUrl,
    string? MirrorLabel,
    string? AssetName,
    bool CanApply,
    string? ApplyHint);

/// <summary>开始应用更新后的结果。成功后服务器会自行退出，由更新进程替换文件并重启。</summary>
public sealed record ServerUpdateLaunch(bool Ok, string Message, string? Version = null);

/// <summary>
/// 中继服务器的内置更新。
///
/// 复用教室端/教师端的发行版检查、镜像下载和更新包校验；与桌面端不同的是，
/// 服务器没有图形窗口，成功后由控制台接口触发进程退出，更新进程再拉起新版本。
/// 检查会同时询问内置镜像，选一个能给出对应平台更新包的源；这样管理员不必先
/// 手动选择“哪个 GitHub 代理今天还能用”。
/// </summary>
public static class ServerUpdate
{
    private const long MaxChecksumBytes = 128 * 1024;
    private const long MaxUpdateBytes = 512L * 1024 * 1024;

    private static int _busy;

    private sealed record CheckOutcome(UpdateChecker Checker, UpdateCheckResult Result);

    public static async Task<ServerUpdateInfo> CheckAsync(string currentVersion, CancellationToken cancellationToken)
    {
        var (info, _) = await CheckCoreAsync(currentVersion, cancellationToken).ConfigureAwait(false);
        return info;
    }

    private static async Task<(ServerUpdateInfo Info, CheckOutcome? Outcome)> CheckCoreAsync(
        string currentVersion,
        CancellationToken cancellationToken)
    {
        var settings = new UpdateSettings().Normalized();
        var checker = new UpdateChecker(settings);
        var assetName = DesktopUpdate.AssetName("server");

        var results = await Task.WhenAll(settings.Mirrors.Select(async mirror =>
            await checker.CheckViaAsync(mirror, currentVersion, cancellationToken).ConfigureAwait(false)))
            .ConfigureAwait(false);

        var successes = results.Where(result => result.Ok).ToList();

        if (successes.Count == 0)
        {
            var errors = results
                .Where(result => !string.IsNullOrWhiteSpace(result.Error))
                .Select(result => $"{result.MirrorLabel}：{result.Error}")
                .Distinct()
                .ToList();
            var error = errors.Count == 0
                ? "所有内置更新镜像都没有响应。"
                : "所有更新镜像都没有连上：" + string.Join("；", errors);

            return (
                new ServerUpdateInfo(
                    currentVersion,
                    DesktopUpdate.Runtime,
                    false,
                    error,
                    null,
                    false,
                    null,
                    null,
                    null,
                    assetName,
                    false,
                    null),
                null);
        }

        // 优先有更新、且确实带本平台更新包和校验清单的结果；多个镜像同时可用时取延迟最低的。
        var selected = successes
            .OrderByDescending(result => result.HasUpdate)
            .ThenByDescending(result => result.FindAsset(assetName) is not null
                                        && result.FindAsset("SHA256SUMS.txt") is not null)
            .ThenBy(result => result.LatencyMs)
            .First();

        var hint = DesktopUpdate.InstallationHint(AppContext.BaseDirectory);
        var canApply = selected.HasUpdate
                       && hint is null
                       && selected.FindAsset(assetName) is not null
                       && selected.FindAsset("SHA256SUMS.txt") is not null;

        string? applyHint = null;
        if (selected.HasUpdate)
        {
            if (hint is not null)
            {
                applyHint = hint;
            }
            else if (!canApply)
            {
                applyHint = "发行版缺少服务器更新包或校验清单，请到发布页手动下载。";
            }
        }

        var info = new ServerUpdateInfo(
            currentVersion,
            DesktopUpdate.Runtime,
            true,
            null,
            selected.LatestVersion,
            selected.HasUpdate,
            selected.Notes,
            selected.PageUrl,
            selected.MirrorLabel,
            assetName,
            canApply,
            applyHint);

        return (info, new CheckOutcome(checker, selected));
    }

    /// <summary>下载、校验并启动更新进程。调用方收到成功结果后应尽快停止当前服务器。</summary>
    public static async Task<ServerUpdateLaunch> DownloadAndLaunchAsync(
        string currentVersion,
        CancellationToken cancellationToken)
    {
        if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0)
        {
            return new ServerUpdateLaunch(false, "已有更新正在进行，请稍候。");
        }

        string? state = null;
        var launched = false;

        try
        {
            var (info, outcome) = await CheckCoreAsync(currentVersion, cancellationToken).ConfigureAwait(false);

            if (!info.Ok)
            {
                return new ServerUpdateLaunch(false, info.Error ?? "检查更新失败。");
            }

            if (!info.HasUpdate)
            {
                return new ServerUpdateLaunch(false, "当前已经是最新版本。");
            }

            if (!info.CanApply || outcome is null || string.IsNullOrWhiteSpace(info.LatestVersion))
            {
                return new ServerUpdateLaunch(false, info.ApplyHint ?? "当前安装方式不支持自动更新。");
            }

            var assetName = DesktopUpdate.AssetName("server");
            var asset = outcome.Result.FindAsset(assetName)
                        ?? throw new InvalidDataException("发行版缺少服务器更新包。");
            var checksum = outcome.Result.FindAsset("SHA256SUMS.txt")
                           ?? throw new InvalidDataException("发行版缺少校验清单。");
            var latest = info.LatestVersion!;

            state = Path.Combine(Path.GetTempPath(), "classshout-update-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(state);

            var checksumPath = Path.Combine(state, "SHA256SUMS.txt");
            await outcome.Checker.DownloadAsync(checksum.Url, checksumPath, MaxChecksumBytes, cancellationToken)
                .ConfigureAwait(false);
            var expected = ReadExpectedHash(checksumPath, asset.Name)
                           ?? throw new InvalidDataException("校验清单里没有唯一的服务器更新包记录。");

            var archive = Path.Combine(state, "update.zip");
            await outcome.Checker.DownloadAsync(asset.Url, archive, MaxUpdateBytes, cancellationToken)
                .ConfigureAwait(false);
            if (!string.Equals(HashFile(archive), expected, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("更新包 SHA-256 不匹配，已取消更新。");
            }

            var payload = Path.Combine(state, "payload");
            await Task.Run(() => DesktopUpdate.Extract(archive, payload, "server", latest), cancellationToken)
                .ConfigureAwait(false);

            if (DesktopUpdate.InstallationHint(AppContext.BaseDirectory) is { } hint)
            {
                throw new IOException(hint);
            }

            await Task.Run(() => DesktopUpdate.Launch(payload, AppContext.BaseDirectory, "server", latest), cancellationToken)
                .ConfigureAwait(false);
            launched = true;

            return new ServerUpdateLaunch(true, $"更新包 v{latest} 已校验，服务器即将重启。", latest);
        }
        catch (Exception ex)
        {
            return new ServerUpdateLaunch(false, "更新失败：" + ex.Message);
        }
        finally
        {
            if (!launched)
            {
                Interlocked.Exchange(ref _busy, 0);

                if (state is not null)
                {
                    try
                    {
                        Directory.Delete(state, true);
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        // 临时目录清不掉不影响后续更新；系统清理时会带走。
                    }
                }
            }
        }
    }

    private static string? ReadExpectedHash(string checksumPath, string assetName)
    {
        var records = File.ReadAllLines(checksumPath)
            .Select(line => line.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            .Where(parts => parts.Length == 2 && parts[1] == assetName)
            .ToList();

        return records.Count == 1 && Regex.IsMatch(records[0][0], "^[a-fA-F0-9]{64}$")
            ? records[0][0]
            : null;
    }

    private static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream));
    }
}
