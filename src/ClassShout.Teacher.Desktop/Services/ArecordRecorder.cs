using System.ComponentModel;
using System.Diagnostics;
using ClassShout.Core.Audio;

namespace ClassShout.Teacher.Desktop.Services;

/// <summary>
/// Linux 桌面头的麦克风采集：由 ALSA 的 arecord 输出原始 PCM，再按 20 毫秒切片回调。
///
/// 与 Android 的 AudioRecord、Windows 的 NAudio 实现同一个 <see cref="IAudioRecorder"/>。
/// 选择 arecord 而不是在 .NET 里直接调 ALSA：Linux 教室里声卡驱动通常自带 alsa-utils，
/// 而额外的原生音频库会让 AppImage/deb/rpm 多一层依赖和架构差异。
/// </summary>
public sealed class ArecordRecorder : IAudioRecorder
{
    /// <summary>20 毫秒 @ 16 kHz / 单声道 / 16 bit，与协议分片粒度一致。</summary>
    private const int ChunkBytes = 640;

    private Process? _process;
    private CancellationTokenSource? _cts;
    private Task? _pump;
    private Action<ReadOnlyMemory<byte>>? _onData;

    public AudioFormat Format => AudioFormat.Default;

    public bool IsRecording => _process is not null;

    public event EventHandler<float>? LevelChanged;

    public event EventHandler<string>? Failed;

    public Task StartAsync(Action<ReadOnlyMemory<byte>> onData, CancellationToken cancellationToken = default)
    {
        if (_process is not null)
        {
            return Task.CompletedTask;
        }

        _onData = onData;

        var start = new ProcessStartInfo("arecord")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };

        start.ArgumentList.Add("-q");
        start.ArgumentList.Add("-f");
        start.ArgumentList.Add("S16_LE");
        start.ArgumentList.Add("-r");
        start.ArgumentList.Add(Format.SampleRate.ToString());
        start.ArgumentList.Add("-c");
        start.ArgumentList.Add(Format.Channels.ToString());
        start.ArgumentList.Add("-t");
        start.ArgumentList.Add("raw");

        Process process;

        try
        {
            process = Process.Start(start)
                      ?? throw new InvalidOperationException("arecord 启动失败。");
        }
        catch (Win32Exception ex)
        {
            throw new InvalidOperationException("找不到 arecord：请先安装 alsa-utils。", ex);
        }

        _process = process;
        _cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        _pump = Task.Run(() => PumpAsync(process, _cts.Token), CancellationToken.None);

        return Task.CompletedTask;
    }

    private async Task PumpAsync(Process process, CancellationToken token)
    {
        var stderr = process.StandardError.ReadToEndAsync();

        try
        {
            var stream = process.StandardOutput.BaseStream;
            var buffer = new byte[ChunkBytes];

            while (!token.IsCancellationRequested)
            {
                var filled = 0;

                while (filled < buffer.Length && !token.IsCancellationRequested)
                {
                    var read = await stream.ReadAsync(buffer.AsMemory(filled), token).ConfigureAwait(false);

                    if (read == 0)
                    {
                        break;
                    }

                    filled += read;
                }

                if (filled > 0)
                {
                    Publish(buffer.AsSpan(0, filled));
                }

                if (filled < buffer.Length)
                {
                    if (!token.IsCancellationRequested)
                    {
                        var message = await ErrorTextAsync(stderr).ConfigureAwait(false);
                        Failed?.Invoke(this, string.IsNullOrWhiteSpace(message)
                            ? "麦克风已停止。"
                            : $"麦克风已停止：{message.Trim()}");
                    }

                    return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // 用户正常停止。
        }
        catch (ObjectDisposedException)
        {
            // 停止流程已释放管道。
        }
        catch (Exception ex)
        {
            if (!token.IsCancellationRequested)
            {
                Failed?.Invoke(this, $"麦克风已停止：{ex.Message}");
            }
        }
        finally
        {
            LevelChanged?.Invoke(this, 0f);
            _ = stderr.ContinueWith(static task => _ = task.Exception, TaskContinuationOptions.OnlyOnFaulted);
        }
    }

    private void Publish(ReadOnlySpan<byte> data)
    {
        // 缓冲区会在下一轮读取时复用，必须拷贝后再交给共享层。
        var chunk = data.ToArray();
        _onData?.Invoke(chunk);
        LevelChanged?.Invoke(this, (float)PcmLevel.Compute(chunk));
    }

    private static async Task<string> ErrorTextAsync(Task<string> task)
    {
        try
        {
            return await task.WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false);
        }
        catch
        {
            return string.Empty;
        }
    }

    public async Task StopAsync()
    {
        var process = _process;
        var cts = _cts;
        var pump = _pump;

        _process = null;
        _cts = null;
        _pump = null;
        _onData = null;

        try
        {
            cts?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // 已经释放。
        }

        if (process is not null)
        {
            try
            {
                if (!process.HasExited)
                {
                    process.Kill(entireProcessTree: true);
                }
            }
            catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or NotSupportedException)
            {
                // 进程已经退出。
            }

            try
            {
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is TimeoutException or InvalidOperationException)
            {
                // 不再等待一个已经失控的采集进程。
            }

            process.Dispose();
        }

        if (pump is not null)
        {
            try
            {
                await pump.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is TimeoutException or OperationCanceledException)
            {
                // 采集循环已经结束或无法再等。
            }
        }

        cts?.Dispose();
        LevelChanged?.Invoke(this, 0f);
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync().ConfigureAwait(false);
        LevelChanged = null;
        Failed = null;
    }
}
