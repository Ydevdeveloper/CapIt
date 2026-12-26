using System.Net.Http;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;

namespace CapItWidget;

public partial class App : Application
{
    private Mutex? _singleInstanceMutex;

    internal static string DaemonUrl { get; } = "http://127.0.0.1:" + ReadPort();

    private static int ReadPort() =>
        ushort.TryParse(Environment.GetEnvironmentVariable("CAPIT_PORT"), out var port) && port > 0
            ? port : 47821;

    internal static HttpClient LocalClient(TimeSpan timeout) =>
        new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false }) { Timeout = timeout };

    protected override void OnStartup(StartupEventArgs e)
    {
        // Software rendering for a tiny 352x146 widget avoids ~80MB of DXGI/D3D working-set overhead
        // while keeping ClearType typography razor-sharp and animations 60fps smooth.
        RenderOptions.ProcessRenderMode = RenderMode.SoftwareOnly;
        base.OnStartup(e);

        bool createdNew;
        // One meter per daemon: a test on another port must not signal or block the real one.
        var name = "Local\\CapItWidgetSingleInstance_v1" + (ReadPort() == 47821 ? "" : "_" + ReadPort());
        _singleInstanceMutex = new Mutex(true, name, out createdNew);

        string? initialHarness = null;
        string? initialMode = null;
        for (int i = 0; i < e.Args.Length; i++)
        {
            if (e.Args[i] == "--harness" && i + 1 < e.Args.Length) initialHarness = e.Args[++i];
            else if (e.Args[i] == "--mode" && i + 1 < e.Args.Length) initialMode = e.Args[++i];
        }

        if (!createdNew)
        {
            // Another widget instance is already alive — ask daemon to signal it to appear
            try
            {
                using var http = LocalClient(TimeSpan.FromMilliseconds(900));
                var payload = $"{{\"harness\":{(initialHarness is null ? "null" : $"\"{initialHarness}\"")},\"mode\":{(initialMode is null ? "null" : $"\"{initialMode}\"")}}}";
                http.PostAsync($"{DaemonUrl}/api/widget/show",
                    new StringContent(payload, Encoding.UTF8, "application/json")).GetAwaiter().GetResult();
            }
            catch
            {
                // Ignore if daemon unreachable
            }
            Shutdown(0);
            return;
        }

        var win = new MainWindow(initialHarness, initialMode);
        MainWindow = win;
        win.Show();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        try { _singleInstanceMutex?.ReleaseMutex(); } catch { }
        _singleInstanceMutex?.Dispose();
        base.OnExit(e);
    }
}
