using System.ComponentModel;
using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace CapItWidget;

public partial class MainWindow : Window
{
    private readonly HttpClient _http;
    private readonly CancellationTokenSource _cts = new();
    private readonly DispatcherTimer _tickTimer;

    private DaemonSnapshot? _snapshot;
    private long _lastSnapshotLocalMs;
    private string _selectedHarness = "antigravity";
    private bool _userManuallyPickedHarness;
    private string _mode = "current"; // "total" | "current"

    // Bars turn amber here, ahead of the configured point where the agent is told to wrap up
    private const double ApproachFraction = 0.8;

    private readonly UsageBar _tokenBar;
    private readonly UsageBar _timeBar;
    private long _menuClosedAtMs;
    private bool _menuClosedByThisPress;

    private static readonly Brush TextPrimary = Resource("TextPrimary");
    private static readonly Brush TextSecondary = Resource("TextSecondary");
    private static readonly Brush Accent = Resource("Accent");
    private static readonly Brush Warning = Resource("Warning");
    private static readonly Brush Over = Resource("Over");
    private static readonly Brush Live = Resource("Live");
    private static readonly Brush Idle = Resource("Idle");
    private static readonly Brush Selected = Resource("Selected");
    private static readonly Brush Line = Resource("Line");

    private static Brush Resource(string key) => (Brush)Application.Current.Resources[key];

    public MainWindow(string? initialHarness, string? initialMode)
    {
        InitializeComponent();
        _tokenBar = new UsageBar(TokenTrack, TokenFill, TokenWarnMark);
        _timeBar = new UsageBar(TimeTrack, TimeFill, TimeWarnMark);

        _http = App.LocalClient(Timeout.InfiniteTimeSpan);

        if (!string.IsNullOrWhiteSpace(initialHarness))
        {
            _selectedHarness = initialHarness;
            _userManuallyPickedHarness = true;
        }
        if (initialMode == "total" || initialMode == "current")
        {
            _mode = initialMode;
        }

        // Place neatly in bottom-right working area on first open (freely moveable anywhere, zero snapping)
        var workArea = SystemParameters.WorkArea;
        Left = workArea.Right - Width - 18;
        Top = workArea.Bottom - Height - 18;

        // Watches IsOpen because the Closed event only arrives after the fade
        DependencyPropertyDescriptor.FromProperty(Popup.IsOpenProperty, typeof(Popup)).AddValueChanged(HarnessPopup, (_, _) =>
        {
            if (!HarnessPopup.IsOpen) _menuClosedAtMs = Environment.TickCount64;
        });

        ApplyModeVisuals();

        // Smooth 250ms local stopwatch interpolation for near-live elapsed time with negligible CPU
        _tickTimer = new DispatcherTimer(DispatcherPriority.Background)
        {
            Interval = TimeSpan.FromMilliseconds(250)
        };
        _tickTimer.Tick += (_, _) =>
        {
            if (IsVisible && _snapshot != null)
            {
                RenderCurrentSnapshot();
            }
        };
        _tickTimer.Start();

        Loaded += (_, _) =>
        {
            _ = Task.Run(() => RunSseLoopAsync(_cts.Token));
        };

        SizeChanged += (_, _) => RenderCurrentSnapshot();
        TokenTrack.SizeChanged += (_, _) => RenderCurrentSnapshot();
        TimeTrack.SizeChanged += (_, _) => RenderCurrentSnapshot();
    }

    private void CardRoot_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ButtonState != MouseButtonState.Pressed) return;

        // Don't hijack clicks on buttons or view tabs
        var src = e.OriginalSource as DependencyObject;
        while (src != null)
        {
            if (src is ButtonBase)
                return;
            src = VisualTreeHelper.GetParent(src);
        }

        // Completely free movement anywhere on screen — no edge snapping
        try
        {
            DragMove();
        }
        catch
        {
            // Ignore drag release race
        }
    }

    private void ViewTab_Checked(object sender, RoutedEventArgs e)
    {
        string mode = sender == TotalTab ? "total" : "current";
        if (mode == _mode) return;
        _mode = mode;
        ApplyModeVisuals();
        RenderCurrentSnapshot();
    }

    private void ApplyModeVisuals()
    {
        bool isTotal = _mode == "total";
        (isTotal ? TotalTab : CurrentTab).IsChecked = true;
        TotalView.Visibility = isTotal ? Visibility.Visible : Visibility.Collapsed;
        CurrentView.Visibility = isTotal ? Visibility.Collapsed : Visibility.Visible;
    }

    private void CloseButton_Click(object sender, RoutedEventArgs e)
    {
        // Visual only: hide window, keep SSE listener & daemon alive so /capit summons it back immediately
        HarnessPopup.IsOpen = false;
        Hide();
        _ = NotifyDaemonHideAsync();
    }

    private async Task NotifyDaemonHideAsync()
    {
        try
        {
            using var client = App.LocalClient(TimeSpan.FromMilliseconds(600));
            await client.PostAsync($"{App.DaemonUrl}/api/widget/hide", new StringContent("{}"));
        }
        catch { }
    }

    // Pressing anywhere outside the menu closes it before the button sees the press.
    // Remember that, so pressing the provider name again closes the menu instead of reopening it.
    private void SwitchButton_PreviewMouseLeftButtonDown(object sender, MouseButtonEventArgs e) =>
        _menuClosedByThisPress = Environment.TickCount64 - _menuClosedAtMs < 100;

    private void HarnessMenu_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Escape) return;
        e.Handled = true;
        HarnessPopup.IsOpen = false;
        SwitchButton.Focus();
    }

    private void SwitchButton_Click(object sender, RoutedEventArgs e)
    {
        bool closing = HarnessPopup.IsOpen || _menuClosedByThisPress;
        _menuClosedByThisPress = false;
        if (closing)
        {
            HarnessPopup.IsOpen = false;
            return;
        }
        PopulateHarnessMenu();
        HarnessPopup.IsOpen = true;
        HarnessMenuPanel.Children.OfType<Button>().FirstOrDefault()?.Focus();
    }

    private void PopulateHarnessMenu()
    {
        HarnessMenuPanel.Children.Clear();

        if (_snapshot == null || _snapshot.Harnesses.Count == 0)
        {
            HarnessMenuPanel.Children.Add(new TextBlock
            {
                Text = "Connecting…",
                FontSize = 12,
                Foreground = TextSecondary,
                Margin = new Thickness(8, 5, 8, 5)
            });
            return;
        }

        var allInstalled = _snapshot.Harnesses.Values.Where(h => h.Installed).ToList();
        var activeList = allInstalled.Where(h => h.Active).ToList();
        var inactiveList = allInstalled.Where(h => !h.Active).ToList();

        if (activeList.Count > 0)
        {
            AddMenuHeader("Active now");
            foreach (var h in activeList)
            {
                AddHarnessMenuItem(h);
            }
        }
        else
        {
            AddMenuHeader("No active sessions");
        }

        if (inactiveList.Count > 0)
        {
            if (activeList.Count > 0)
            {
                HarnessMenuPanel.Children.Add(new Border
                {
                    Height = 1,
                    Background = Line,
                    Margin = new Thickness(-4, 4, -4, 4)
                });
            }
            AddMenuHeader("Installed");
            foreach (var h in inactiveList)
            {
                AddHarnessMenuItem(h);
            }
        }
    }

    private void AddMenuHeader(string label)
    {
        HarnessMenuPanel.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = 11,
            Foreground = TextSecondary,
            Margin = new Thickness(8, 4, 8, 2)
        });
    }

    private void AddHarnessMenuItem(HarnessState h)
    {
        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var dot = new Ellipse
        {
            Width = 6,
            Height = 6,
            Fill = h.Active ? Live : Idle,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 1, 8, 0)
        };
        Grid.SetColumn(dot, 0);
        row.Children.Add(dot);

        var nameText = new TextBlock
        {
            Text = h.Name,
            FontWeight = h.Id == _selectedHarness ? FontWeights.SemiBold : FontWeights.Normal,
            Foreground = TextPrimary,
            VerticalAlignment = VerticalAlignment.Center
        };
        Grid.SetColumn(nameText, 1);
        row.Children.Add(nameText);

        if (h.Active)
        {
            string liveBadge = "No limit";
            if (h.Current?.HasCap == true)
            {
                if (h.Current.MaxTokens.HasValue) liveBadge = $"{FormatTokensCompact(h.Current.MaxTokens.Value)} tokens";
                else if (h.Current.MaxTimeMs.HasValue) liveBadge = $"{FormatDurationShort(h.Current.MaxTimeMs.Value)}";
            }
            var tag = new TextBlock
            {
                Text = liveBadge,
                FontSize = 12,
                Foreground = TextSecondary,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(10, 0, 0, 0)
            };
            Grid.SetColumn(tag, 2);
            row.Children.Add(tag);
        }

        var btn = new Button
        {
            Style = (Style)FindResource("MenuRow"),
            Background = h.Id == _selectedHarness ? Selected : Brushes.Transparent,
            Content = row
        };
        btn.Click += (_, _) =>
        {
            _selectedHarness = h.Id;
            _userManuallyPickedHarness = true;
            HarnessPopup.IsOpen = false;
            RenderCurrentSnapshot();
        };
        HarnessMenuPanel.Children.Add(btn);
    }

    private async Task RunSseLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var watchdog = CancellationTokenSource.CreateLinkedTokenSource(ct);
                watchdog.CancelAfter(TimeSpan.FromSeconds(6));
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{App.DaemonUrl}/api/events");
                using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, watchdog.Token);
                resp.EnsureSuccessStatusCode();

                using var stream = await resp.Content.ReadAsStreamAsync(watchdog.Token);
                using var reader = new StreamReader(stream);

                string eventName = "message";
                while (!ct.IsCancellationRequested)
                {
                    var line = await reader.ReadLineAsync(watchdog.Token);
                    if (line == null) throw new EndOfStreamException();
                    watchdog.CancelAfter(TimeSpan.FromSeconds(6));
                    if (line.StartsWith("event:"))
                    {
                        eventName = line.Substring(6).Trim();
                    }
                    else if (line.StartsWith("data:"))
                    {
                        var json = line.Substring(5).Trim();
                        HandleSseMessage(eventName, json);
                        eventName = "message";
                    }
                }
            }
            catch
            {
                if (ct.IsCancellationRequested) break;
                _ = Dispatcher.BeginInvoke(() =>
                {
                    _snapshot = null;
                    ProviderNameText.Text = "Offline";
                    EnforcementText.Text = "Limits are off until CapIt reconnects";
                    EnforcementText.Foreground = Over;
                    CategoryText.Visibility = Visibility.Collapsed;
                    ProviderNameText.ToolTip = "Open a coding tool to start CapIt again.";
                    ActiveDot.Fill = Over;
                    CurrentView.Opacity = TotalView.Opacity = IdleView.Opacity = 0.4;
                });
                try { await Task.Delay(1500, ct); } catch { break; }
            }
        }
    }

    private void HandleSseMessage(string eventName, string json)
    {
        if (eventName == "state")
        {
            try
            {
                var snap = JsonSerializer.Deserialize<DaemonSnapshot>(json);
                if (snap == null) return;
                Dispatcher.BeginInvoke(() =>
                {
                    ProviderNameText.ToolTip = null;
                    CurrentView.Opacity = TotalView.Opacity = IdleView.Opacity = 1;
                    _snapshot = snap;
                    _lastSnapshotLocalMs = Environment.TickCount64;

                    // Auto-pick active harness if user hasn't manually pinned one
                    if (!_userManuallyPickedHarness)
                    {
                        if (!string.IsNullOrEmpty(snap.PreferredHarness) && snap.Harnesses.ContainsKey(snap.PreferredHarness))
                        {
                            _selectedHarness = snap.PreferredHarness;
                        }
                        else if (snap.ActiveIds.Count > 0)
                        {
                            _selectedHarness = snap.ActiveIds[0];
                        }
                        else if (snap.InstalledIds.Count > 0 && !snap.Harnesses.ContainsKey(_selectedHarness))
                        {
                            _selectedHarness = snap.InstalledIds[0];
                        }
                    }

                    RenderCurrentSnapshot();
                });
            }
            catch { }
        }
        else if (eventName == "show")
        {
            ShowEventPayload? payload = null;
            try { payload = JsonSerializer.Deserialize<ShowEventPayload>(json); } catch { }
            Dispatcher.BeginInvoke(() =>
            {
                if (!string.IsNullOrEmpty(payload?.Harness))
                {
                    _selectedHarness = payload.Harness;
                }
                if (payload?.Mode == "total" || payload?.Mode == "current")
                {
                    _mode = payload.Mode;
                    ApplyModeVisuals();
                }
                if (!IsVisible)
                {
                    Show();
                }
                Topmost = false;
                Topmost = true;
                RenderCurrentSnapshot();
            });
        }
        else if (eventName == "off")
        {
            // Turned off in every tool. Turning CapIt on again opens a new meter.
            Dispatcher.BeginInvoke(() => Application.Current.Shutdown());
        }
        else if (eventName == "hide")
        {
            Dispatcher.BeginInvoke(() =>
            {
                HarnessPopup.IsOpen = false;
                Hide();
            });
        }
    }

    private void RenderCurrentSnapshot()
    {
        if (_snapshot == null || !_snapshot.Harnesses.TryGetValue(_selectedHarness, out var h))
        {
            return;
        }

        ProviderNameText.Text = h.Name;
        CategoryText.Text = h.Current?.CategorySummary ?? "";
        CategoryText.Visibility = CategoryText.Text == "" ? Visibility.Collapsed : Visibility.Visible;
        CategoryText.ToolTip = "Counts reported by the coding tool. n/a means it has not reported this category.";
        double categoryRatio = h.Current?.CategoryRatio ?? 0;
        CategoryText.Foreground = StateBrush(categoryRatio, TextSecondary);
        ActiveDot.Fill = h.Active ? Live : Idle;

        long deltaMs = h.Active ? Math.Max(0, Math.Min(Environment.TickCount64 - _lastSnapshotLocalMs, 5000)) : 0;

        // TOTAL VIEW
        var total = h.Total;
        if (total != null)
        {
            TotalTokensText.Text = FormatTokensFull(total.Tokens);
            TotalTimeText.Text = FormatDurationHuman(total.ElapsedMs + deltaMs);
            TotalTokensText.ToolTip = BuildBucketsTooltip(total.Buckets, total.Tokens, total.RawTokens, _snapshot.CacheReadWeight);
        }

        // CURRENT VIEW
        var cur = h.Current;
        bool showTotal = _mode == "total";
        bool idle = cur == null || !h.Active;
        CurrentView.Visibility = showTotal || idle ? Visibility.Collapsed : Visibility.Visible;
        IdleView.Visibility = !showTotal && idle ? Visibility.Visible : Visibility.Collapsed;
        if (showTotal || idle)
        {
            int sessions = total?.Sessions ?? 0;
            EnforcementText.Text = showTotal ? $"Across {sessions:N0} recorded session{(sessions == 1 ? "" : "s")}" : "";
            EnforcementText.Foreground = TextSecondary;
        }
        if (cur == null || idle) return;

        long liveElapsedMs = cur.ElapsedMs + deltaMs;
        double tokenRatio = cur.MaxTokens.HasValue && cur.MaxTokens.Value > 0
            ? Math.Clamp((double)cur.UsedTokens / cur.MaxTokens.Value, 0.0, 1.0)
            : 0.0;
        double timeRatio = cur.MaxTimeMs.HasValue && cur.MaxTimeMs.Value > 0
            ? Math.Clamp((double)liveElapsedMs / cur.MaxTimeMs.Value, 0.0, 1.0)
            : 0.0;

        // Each limit is colored on its own so it is clear which one is close
        double approachAt = Math.Min(ApproachFraction, _snapshot.WarnFraction);
        _tokenBar.Update(cur.MaxTokens.HasValue, tokenRatio, _snapshot.WarnFraction, StateBrush(tokenRatio, Accent, approachAt));
        _timeBar.Update(cur.MaxTimeMs.HasValue, timeRatio, _snapshot.WarnFraction, StateBrush(timeRatio, Accent, approachAt));

        CurrentUsedTokensText.Text = FormatTokensCompact(cur.UsedTokens);
        CurrentUsedTokensText.Foreground = StateBrush(tokenRatio, TextPrimary);
        CurrentMaxTokensText.Text = cur.MaxTokens.HasValue ? $" of {FormatTokensCompact(cur.MaxTokens.Value)} tokens" : " tokens used";
        TokenPercentText.Text = cur.MaxTokens.HasValue ? FormatPercent(tokenRatio) : "";
        CurrentUsedTimeText.Text = FormatDurationShort(liveElapsedMs);
        CurrentUsedTimeText.Foreground = StateBrush(timeRatio, TextPrimary);
        CurrentMaxTimeText.Text = cur.MaxTimeMs.HasValue ? $" of {FormatDurationShort(cur.MaxTimeMs.Value)}" : " elapsed";
        TimePercentText.Text = cur.MaxTimeMs.HasValue ? FormatPercent(timeRatio) : "";

        double highest = Math.Max(categoryRatio, Math.Max(tokenRatio, timeRatio));
        if (!showTotal)
        {
            EnforcementText.Text = !cur.HasCap ? "No limit set" :
                highest >= 1 ? "Limit reached" :
                highest >= _snapshot.WarnFraction ? "Almost at the limit, wrapping up" : DescribeEnforcement(h.Enforcement);
            EnforcementText.Foreground = StateBrush(highest, TextSecondary);
        }

        TokensBarArea.ToolTip = BuildBucketsTooltip(cur.Buckets, cur.UsedTokens, cur.RawTokens, _snapshot.CacheReadWeight);
    }

    private Brush StateBrush(double ratio, Brush normal, double? warnAt = null) =>
        ratio >= 1 ? Over : ratio >= (warnAt ?? _snapshot?.WarnFraction ?? 0.95) ? Warning : normal;

    // Rounds down so 100% only shows once the limit is really reached.
    private static string FormatPercent(double ratio) => $"{Math.Floor(ratio * 100 + 1e-9):0}%";

    // A limit's progress bar. It glides to new values unless Windows animations are turned off.
    private sealed class UsageBar
    {
        private static readonly Duration Glide = TimeSpan.FromMilliseconds(320);
        private static readonly IEasingFunction Ease = new CubicEase { EasingMode = EasingMode.EaseOut };

        private readonly Border _track, _fill, _mark;
        private readonly SolidColorBrush _brush = new(((SolidColorBrush)Accent).Color);
        private double _width;
        private Color _color = ((SolidColorBrush)Accent).Color;

        public UsageBar(Border track, Border fill, Border mark)
        {
            (_track, _fill, _mark) = (track, fill, mark);
            _fill.Background = _brush;
        }

        public void Update(bool hasLimit, double ratio, double warnAt, Brush state)
        {
            // Hidden rather than collapsed, so the numbers do not move when a limit is set
            _track.Visibility = hasLimit ? Visibility.Visible : Visibility.Hidden;
            double trackWidth = _track.ActualWidth;
            if (trackWidth <= 0) return;

            _mark.Visibility = hasLimit && warnAt < 1 ? Visibility.Visible : Visibility.Hidden;
            _mark.Margin = new Thickness(Math.Round(trackWidth * warnAt), 0, 0, 0);

            // At least as wide as the rounded ends, so small values stay visible
            double width = ratio <= 0 ? 0 : Math.Min(trackWidth, Math.Max(4, trackWidth * ratio));
            var color = ((SolidColorBrush)state).Color;
            var duration = SystemParameters.ClientAreaAnimation ? Glide : new Duration(TimeSpan.Zero);
            if (Math.Abs(width - _width) >= 0.5 || (width != _width && (width == 0 || width == trackWidth)))
            {
                _width = width;
                _fill.BeginAnimation(WidthProperty, new DoubleAnimation(width, duration) { EasingFunction = Ease });
            }
            if (color != _color)
            {
                _color = color;
                _brush.BeginAnimation(SolidColorBrush.ColorProperty, new ColorAnimation(color, duration));
            }
        }
    }

    // Say what will happen at the limit instead of naming the mechanism.
    private static string DescribeEnforcement(string mode) => mode switch
    {
        "Live interruption" => "Stops work at the limit",
        "Tool blocking" => "Blocks tools at the limit",
        "Next invocation" => "Ends the turn at the limit",
        "Monitoring only" => "Tracking only, will not stop work",
        _ => mode
    };

    private static string? BuildBucketsTooltip(TokenBuckets? b, long effective, long raw, double cacheWeight)
    {
        if (b == null) return null;
        return $"Effective: {FormatTokensFull(effective)}  |  Raw: {FormatTokensFull(raw)}\n" +
               $"Uncached in: {FormatTokensFull(b.UncachedInput)}  •  Cache write: {FormatTokensFull(b.CacheWrite)}\n" +
               $"Cache read: {FormatTokensFull(b.CacheRead)} (counted at {(int)Math.Round(cacheWeight * 100)}%)\n" +
               $"Output: {FormatTokensFull(b.Output)}" +
               (b.Reasoning > 0 ? $"  •  Reasoning: {FormatTokensFull(b.Reasoning)}" : "");
    }

    private static string FormatTokensFull(long n) => Math.Max(0, n).ToString("N0");

    private static string FormatTokensCompact(long n)
    {
        long v = Math.Max(0, n);
        if (v >= 1_000_000_000_000L)
        {
            double t = v / 1_000_000_000_000.0;
            return t >= 100 ? $"{Math.Round(t):0}T" : $"{t:0.##}T";
        }
        if (v >= 1_000_000_000L)
        {
            double b = v / 1_000_000_000.0;
            return b >= 100 ? $"{Math.Round(b):0}B" : $"{b:0.##}B";
        }
        if (v >= 1_000_000L)
        {
            double m = v / 1_000_000.0;
            return m >= 100 ? $"{Math.Round(m):0}M" : $"{m:0.##}M";
        }
        if (v >= 1_000L)
        {
            double k = v / 1_000.0;
            return k >= 100 ? $"{Math.Round(k):0}k" : $"{k:0.#}k";
        }
        return v.ToString();
    }

    // Leaves out empty parts: "15m" instead of "15m 0s".
    private static string FormatDurationShort(long ms)
    {
        long total = Math.Max(0, ms / 1000);
        var parts = new List<string>();
        if (total >= 3600) parts.Add($"{total / 3600}h");
        if (total % 3600 >= 60) parts.Add($"{total % 3600 / 60}m");
        if (total < 3600 && total % 60 > 0 || total == 0) parts.Add($"{total % 60}s");
        return string.Join(" ", parts);
    }

    private static string FormatDurationHuman(long ms)
    {
        long totalSec = Math.Max(0, ms / 1000);
        long hrs = totalSec / 3600;
        long mins = (totalSec % 3600) / 60;
        long secs = totalSec % 60;
        if (hrs > 0) return $"{hrs}h {mins}m {secs}s";
        if (mins > 0) return $"{mins}m {secs}s";
        return $"{secs}s";
    }

    protected override void OnClosed(EventArgs e)
    {
        _tickTimer.Stop();
        _cts.Cancel();
        _http.Dispose();
        base.OnClosed(e);
    }
}
