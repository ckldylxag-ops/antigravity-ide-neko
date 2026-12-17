param(
  [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Web.Extensions, System.Xaml

$csharpCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

public class NekoOverlayHost
{
    private const int GWL_EXSTYLE = -20;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_NOACTIVATE = 0x08000000;

    [DllImport("user32.dll")]
    private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    private static readonly string[] BuiltinDialogues = new string[]
    {
        "好猫猫... ♥",
        "好模型... ↓",
        "token 自由喵～",
        "今天也要一起写厉害的代码喵！",
        "上下文才占 {ctx_pct}%，本喵还很有精神喵！",
        "本对话已用 {tokens} token 啦，缓存命中 {cache_pct}% 喵～",
        "最近 5 小时消耗了 {tokens_5h}，今日已用 {tokens_today} 喵！",
        "吃饱大米就继续干活喵！",
        "当前是 {model}，速度 {speed} tok/s 喵～",
        "主人已经摸了本喵 {pat_count} 次头啦 ♥",
        "别戳太用力啦……会变笨的喵 ><"
    };

    private readonly int _parentPid;
    private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    private readonly object _stdoutLock = new object();
    private readonly Random _rng = new Random();

    private Application _app;
    private Window _petWin;
    private Image _petImage;
    private ScaleTransform _scaleTransform;
    private RotateTransform _rotateTransform;
    private TranslateTransform _translateTransform;

    private Window _bubbleWin;
    private Border _bubbleCard;
    private StackPanel _bubbleBody;

    private readonly Dictionary<string, BitmapImage> _bitmapCache = new Dictionary<string, BitmapImage>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _framePaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _soundPaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    private MediaPlayer _pressPlayer;
    private MediaPlayer _releasePlayer;
    private MediaPlayer _alertPlayer;

    // Prefs & telemetry state
    private string _skin = "purple";
    private double _size = 136;
    private double _opacity = 1.0;
    private double _bubbleScale = 1.0;
    private double _bubbleFontScale = 1.0;
    private int _bubbleAutoHideSec = 8;
    private bool _soundEnabled = true;
    private string _soundSet = "boing";
    private double _volume = 0.78;
    private string _customAudioPath = "";
    private bool _turnCostBubble = true;
    private bool _completionEasterEgg = true;
    private bool _completionSound = false;
    private bool _reviewAlertEnabled = true;
    private bool _reviewAlertSound = true;
    private int _patCount = 0;
    private List<string> _customDialogues = new List<string>();
    private bool _hasSavedPos = false;

    private string _basePose = "idle";
    private string _curDisplayedFramePath = "";
    private Dictionary<string, object> _activeData = null;
    private Dictionary<string, object> _rollingData = null;
    private Dictionary<string, object> _activeWait = null;
    private Dictionary<string, object> _activeTurnSummary = null;

    // Runtime interaction & animation state
    private bool _isPressed = false;
    private bool _isDragging = false;
    private Point _downLocal;
    private bool _flippedLeft = false;

    private DateTime _pokeUntilUtc = DateTime.MinValue;
    private DateTime _celebrateUntilUtc = DateTime.MinValue;
    private DateTime _lastPokeUtc = DateTime.MinValue;
    private int _pokeCombo = 0;
    private DateTime _animStartUtc = DateTime.UtcNow;

    private int _bubbleStage = 0; // 0=closed, 1=stats, 2=dialogue, 3=turn-end, 4=review-alert
    private bool _bubbleHovered = false;
    private string _lastDialogueText = "";
    private string _currentDialogue = "";
    private string _lastTurnKey = "";
    private string _lastAlertKey = "";
    private bool _isFirstSync = true;

    private DispatcherTimer _animTimer;
    private DispatcherTimer _bubbleHideTimer;
    private DispatcherTimer _watchdogTimer;

    public NekoOverlayHost(int parentPid)
    {
        _parentPid = parentPid;
    }

    public void Run()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        _app = new Application();
        _app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

        _pressPlayer = new MediaPlayer();
        _releasePlayer = new MediaPlayer();
        _alertPlayer = new MediaPlayer();

        BuildPetWindow();
        BuildBubbleWindow();
        StartTimers();
        StartStdinReader();

        _petWin.Show();
        EmitEvent(new Dictionary<string, object> { { "event", "ready" } });

        _app.Run();
    }

    private void BuildPetWindow()
    {
        _petWin = new Window
        {
            Title = "Antigravity Neko Overlay",
            WindowStyle = WindowStyle.None,
            AllowsTransparency = true,
            Background = Brushes.Transparent,
            Topmost = true,
            ShowInTaskbar = false,
            ResizeMode = ResizeMode.NoResize,
            Width = _size,
            Height = _size
        };

        var wa = SystemParameters.WorkArea;
        _petWin.Left = wa.Right - _size - 16;
        _petWin.Top = wa.Bottom - _size - 8;

        _scaleTransform = new ScaleTransform(1.0, 1.0);
        _rotateTransform = new RotateTransform(0.0);
        _translateTransform = new TranslateTransform(0.0, 0.0);
        var tg = new TransformGroup();
        tg.Children.Add(_scaleTransform);
        tg.Children.Add(_rotateTransform);
        tg.Children.Add(_translateTransform);

        _petImage = new Image
        {
            Stretch = Stretch.Uniform,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Bottom,
            RenderTransformOrigin = new Point(0.5, 1.0),
            RenderTransform = tg,
            Cursor = Cursors.Hand,
            Effect = new DropShadowEffect
            {
                Color = Color.FromRgb(15, 13, 38),
                BlurRadius = 12,
                ShadowDepth = 3,
                Opacity = 0.30
            }
        };
        RenderOptions.SetBitmapScalingMode(_petImage, BitmapScalingMode.HighQuality);

        var rootGrid = new Grid { Background = Brushes.Transparent };
        rootGrid.Children.Add(_petImage);
        _petWin.Content = rootGrid;
        _petWin.ContextMenu = BuildContextMenu();

        _petWin.SourceInitialized += (s, e) =>
        {
            var hwnd = new WindowInteropHelper(_petWin).Handle;
            int ex = GetWindowLong(hwnd, GWL_EXSTYLE);
            SetWindowLong(hwnd, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW);
        };

        _petWin.MouseLeftButtonDown += OnPetMouseDown;
        _petWin.MouseMove += OnPetMouseMove;
        _petWin.MouseLeftButtonUp += OnPetMouseUp;
    }

    private ContextMenu BuildContextMenu()
    {
        var menu = new ContextMenu();

        menu.Items.Add(MakeMenuItem("🔍 打开上下文观察窗口", () => EmitCommand("openObserver")));
        menu.Items.Add(MakeMenuItem("📅 打开 18 周每日热力图", () => EmitCommand("openHeatmap")));
        menu.Items.Add(MakeMenuItem("⚙️ 打开侧边栏设置与详情", () => EmitCommand("focusPet")));
        menu.Items.Add(new Separator());

        var skinMenu = new MenuItem { Header = "🎨 切换皮肤" };
        skinMenu.Items.Add(MakeMenuItem("💜 经典紫瞳", () => EmitSavePrefs(new Dictionary<string, object> { { "skin", "purple" } })));
        skinMenu.Items.Add(MakeMenuItem("💗💛 粉金异瞳", () => EmitSavePrefs(new Dictionary<string, object> { { "skin", "heterochromia" } })));
        menu.Items.Add(skinMenu);

        var sizeMenu = new MenuItem { Header = "📏 调整挂件大小" };
        sizeMenu.Items.Add(MakeMenuItem("小 (96px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 96 } })));
        sizeMenu.Items.Add(MakeMenuItem("默认 (136px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 136 } })));
        sizeMenu.Items.Add(MakeMenuItem("大 (172px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 172 } })));
        sizeMenu.Items.Add(MakeMenuItem("超大 (208px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 208 } })));
        menu.Items.Add(sizeMenu);

        menu.Items.Add(MakeMenuItem("🔊 开关猫娘音效", () => EmitCommand("toggleSound")));
        menu.Items.Add(MakeMenuItem("📍 归位到右下角", ResetToBottomRight));
        menu.Items.Add(new Separator());
        menu.Items.Add(MakeMenuItem("🙈 隐藏桌面浮窗", () => EmitCommand("hideOverlay")));

        return menu;
    }

    private MenuItem MakeMenuItem(string header, Action action)
    {
        var item = new MenuItem { Header = header };
        item.Click += (s, e) => action();
        return item;
    }

    private void BuildBubbleWindow()
    {
        _bubbleWin = new Window
        {
            Title = "Antigravity Neko Bubble",
            WindowStyle = WindowStyle.None,
            AllowsTransparency = true,
            Background = Brushes.Transparent,
            Topmost = true,
            ShowInTaskbar = false,
            ShowActivated = false,
            SizeToContent = SizeToContent.WidthAndHeight,
            ResizeMode = ResizeMode.NoResize
        };

        _bubbleBody = new StackPanel
        {
            Orientation = Orientation.Vertical,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };

        _bubbleCard = new Border
        {
            Background = Brushes.White,
            BorderBrush = new SolidColorBrush(Color.FromRgb(167, 139, 250)),
            BorderThickness = new Thickness(2.2),
            CornerRadius = new CornerRadius(24),
            Padding = new Thickness(14, 10, 14, 10),
            Margin = new Thickness(8),
            MinWidth = 190,
            MaxWidth = 260,
            Cursor = Cursors.Hand,
            Child = _bubbleBody,
            Effect = new DropShadowEffect
            {
                Color = Color.FromRgb(15, 23, 42),
                BlurRadius = 14,
                ShadowDepth = 4,
                Opacity = 0.25
            }
        };

        _bubbleWin.Content = _bubbleCard;

        _bubbleWin.SourceInitialized += (s, e) => ApplyBubbleExStyle(_bubbleStage == 4);

        _bubbleCard.MouseEnter += (s, e) => { _bubbleHovered = true; };
        _bubbleCard.MouseLeave += (s, e) => { _bubbleHovered = false; };
        _bubbleCard.MouseLeftButtonUp += (s, e) => OnBubbleClick();
    }

    private void ApplyBubbleExStyle(bool clickThrough)
    {
        try
        {
            var hwnd = new WindowInteropHelper(_bubbleWin).Handle;
            if (hwnd == IntPtr.Zero) return;
            int ex = GetWindowLong(hwnd, GWL_EXSTYLE);
            ex |= WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            if (clickThrough) ex |= WS_EX_TRANSPARENT;
            else ex &= ~WS_EX_TRANSPARENT;
            SetWindowLong(hwnd, GWL_EXSTYLE, ex);
        }
        catch { }
    }

    private void StartTimers()
    {
        _animTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(33) };
        _animTimer.Tick += (s, e) => StepAnimation();
        _animTimer.Start();

        _bubbleHideTimer = new DispatcherTimer();
        _bubbleHideTimer.Tick += (s, e) =>
        {
            _bubbleHideTimer.Stop();
            if (_bubbleHovered && (_bubbleStage == 1 || _bubbleStage == 2))
            {
                _bubbleHideTimer.Interval = TimeSpan.FromSeconds(2);
                _bubbleHideTimer.Start();
                return;
            }
            CloseBubble();
        };

        _watchdogTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
        _watchdogTimer.Tick += (s, e) =>
        {
            if (_parentPid > 0)
            {
                try
                {
                    var p = Process.GetProcessById(_parentPid);
                    if (p.HasExited) ShutdownSafe();
                }
                catch
                {
                    ShutdownSafe();
                }
            }
        };
        _watchdogTimer.Start();
    }

    private void StartStdinReader()
    {
        var t = new Thread(() =>
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    string captured = line;
                    _app.Dispatcher.BeginInvoke(new Action(() => HandleIncomingJson(captured)));
                }
            }
            catch { }
            finally
            {
                try { _app.Dispatcher.BeginInvoke(new Action(ShutdownSafe)); } catch { }
            }
        })
        { IsBackground = true };
        t.Start();
    }

    private void ShutdownSafe()
    {
        try { if (_animTimer != null) _animTimer.Stop(); } catch { }
        try { if (_bubbleHideTimer != null) _bubbleHideTimer.Stop(); } catch { }
        try { if (_watchdogTimer != null) _watchdogTimer.Stop(); } catch { }
        try { if (_bubbleWin != null) _bubbleWin.Close(); } catch { }
        try { if (_petWin != null) _petWin.Close(); } catch { }
        try { if (_app != null) _app.Shutdown(); } catch { }
    }

    // ---- Drag & Pat Handling ----
    private void OnPetMouseDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ChangedButton != MouseButton.Left) return;
        _downLocal = e.GetPosition(_petWin);
        _isPressed = true;
        _isDragging = false;
        _petWin.CaptureMouse();
        PlayPokeSound("press");
        StepAnimation();
        e.Handled = true;
    }

    private void OnPetMouseMove(object sender, MouseEventArgs e)
    {
        if (!_isPressed || _isDragging) return;
        if (e.LeftButton != MouseButtonState.Pressed)
        {
            _isPressed = false;
            try { _petWin.ReleaseMouseCapture(); } catch { }
            return;
        }
        var p = e.GetPosition(_petWin);
        if (Math.Abs(p.X - _downLocal.X) >= 5.0 || Math.Abs(p.Y - _downLocal.Y) >= 5.0)
        {
            _isDragging = true;
            _isPressed = false;
            try { _petWin.ReleaseMouseCapture(); } catch { }
            StepAnimation();

            bool wasBubbleOpen = _bubbleStage > 0;
            if (wasBubbleOpen) _bubbleWin.Hide();

            try { _petWin.DragMove(); } catch { }

            _isDragging = false;
            ClampPetPosition();
            UpdateFlipState();
            EmitEvent(new Dictionary<string, object>
            {
                { "event", "moved" },
                { "x", Math.Round(_petWin.Left) },
                { "y", Math.Round(_petWin.Top) }
            });

            if (wasBubbleOpen && _bubbleStage > 0)
            {
                PositionAndShowBubble();
            }
        }
    }

    private void OnPetMouseUp(object sender, MouseButtonEventArgs e)
    {
        if (e.ChangedButton != MouseButton.Left) return;
        if (!_isPressed || _isDragging) return;
        _isPressed = false;
        try { _petWin.ReleaseMouseCapture(); } catch { }
        PlayPokeSound("release");
        OnPatClick();
        e.Handled = true;
    }

    private void ClampPetPosition()
    {
        double minX = SystemParameters.VirtualScreenLeft;
        double minY = SystemParameters.VirtualScreenTop;
        double maxX = minX + SystemParameters.VirtualScreenWidth - _petWin.Width;
        double maxY = minY + SystemParameters.VirtualScreenHeight - _petWin.Height;
        if (_petWin.Left < minX) _petWin.Left = minX;
        if (_petWin.Top < minY) _petWin.Top = minY;
        if (_petWin.Left > maxX) _petWin.Left = maxX;
        if (_petWin.Top > maxY) _petWin.Top = maxY;
    }

    private void UpdateFlipState()
    {
        var wa = SystemParameters.WorkArea;
        _flippedLeft = _petWin.Left < (wa.Left + wa.Width * 0.22);
    }

    private void ResetToBottomRight()
    {
        var wa = SystemParameters.WorkArea;
        _petWin.Left = wa.Right - _petWin.Width - 16;
        _petWin.Top = wa.Bottom - _petWin.Height - 8;
        UpdateFlipState();
        if (_bubbleStage > 0) PositionAndShowBubble();
        EmitEvent(new Dictionary<string, object>
        {
            { "event", "moved" },
            { "x", Math.Round(_petWin.Left) },
            { "y", Math.Round(_petWin.Top) }
        });
    }

    private void OnPatClick()
    {
        var now = DateTime.UtcNow;
        if ((now - _lastPokeUtc).TotalMilliseconds < 1100) _pokeCombo++;
        else _pokeCombo = 1;
        _lastPokeUtc = now;

        _patCount++;
        EmitEvent(new Dictionary<string, object> { { "event", "pat" }, { "patCount", _patCount } });

        if (_pokeCombo >= 3)
        {
            _pokeCombo = 0;
            _pokeUntilUtc = DateTime.MinValue;
            _celebrateUntilUtc = now.AddMilliseconds(2600);
            PlaySoundKey("combo_chime");
        }
        else
        {
            _pokeUntilUtc = now.AddMilliseconds(1150);
        }

        if (_bubbleStage == 1)
        {
            _currentDialogue = PickNextDialogue();
            ShowBubble(2, _bubbleAutoHideSec * 1000);
        }
        else if (_bubbleStage == 2)
        {
            CloseBubble();
        }
        else
        {
            ShowBubble(1, _bubbleAutoHideSec * 1000);
        }

        StepAnimation();
    }

    private void OnBubbleClick()
    {
        if (_bubbleStage == 1)
        {
            _currentDialogue = PickNextDialogue();
            ShowBubble(2, _bubbleAutoHideSec * 1000);
        }
        else if (_bubbleStage == 2 || _bubbleStage == 3)
        {
            CloseBubble();
        }
    }

    // ---- Pose & Animation ----
    private string GetEffectivePose()
    {
        var now = DateTime.UtcNow;
        if (_pokeUntilUtc > now) return "xd";
        if (_celebrateUntilUtc > now) return "grin";
        return string.IsNullOrEmpty(_basePose) ? "idle" : _basePose;
    }

    private void StepAnimation()
    {
        string pose = GetEffectivePose();
        UpdateDisplayedFrame(pose);

        double flip = _flippedLeft ? -1.0 : 1.0;
        if (_isPressed)
        {
            _scaleTransform.ScaleX = 1.07 * flip;
            _scaleTransform.ScaleY = 0.86;
            _rotateTransform.Angle = 0;
            _translateTransform.Y = 0;
            return;
        }

        double t = (DateTime.UtcNow - _animStartUtc).TotalSeconds;
        double sx = 1.0, sy = 1.0, rot = 0.0, ty = 0.0;

        if (pose == "eat")
        {
            double s = Math.Sin(t * (2.0 * Math.PI / 0.68));
            ty = -1.5 * s;
            sx = 1.0 + 0.015 * (-s);
            sy = 1.0 + 0.015 * s;
        }
        else if (pose == "wait")
        {
            double s = Math.Sin(t * (2.0 * Math.PI / 0.9));
            ty = -3.0 * Math.Abs(s);
            rot = 1.6 * s;
        }
        else if (pose == "grin")
        {
            double s = Math.Sin(t * (2.0 * Math.PI / 0.55));
            ty = -2.5 * Math.Abs(s);
            rot = 1.4 * s;
        }
        else if (pose == "xd")
        {
            double s = Math.Sin(t * (2.0 * Math.PI / 0.36));
            sx = 1.0 + 0.03 * s;
            sy = 1.0 - 0.03 * s;
            rot = 2.0 * s;
        }
        else
        {
            double s = Math.Sin(t * (2.0 * Math.PI / 4.4));
            ty = -2.2 * (0.5 + 0.5 * s);
        }

        _scaleTransform.ScaleX = sx * flip;
        _scaleTransform.ScaleY = sy;
        _rotateTransform.Angle = rot;
        _translateTransform.Y = ty;
    }

    private void UpdateDisplayedFrame(string pose)
    {
        string fp;
        if (!_framePaths.TryGetValue(pose, out fp) || string.IsNullOrEmpty(fp))
        {
            _framePaths.TryGetValue("idle", out fp);
        }
        if (string.IsNullOrEmpty(fp) || string.Equals(fp, _curDisplayedFramePath, StringComparison.OrdinalIgnoreCase))
            return;

        var bmp = LoadBitmap(fp);
        if (bmp != null)
        {
            _petImage.Source = bmp;
            _curDisplayedFramePath = fp;
        }
    }

    private BitmapImage LoadBitmap(string fp)
    {
        if (string.IsNullOrEmpty(fp) || !File.Exists(fp)) return null;
        BitmapImage cached;
        if (_bitmapCache.TryGetValue(fp, out cached)) return cached;
        try
        {
            var bmp = new BitmapImage();
            bmp.BeginInit();
            bmp.UriSource = new Uri(fp, UriKind.Absolute);
            bmp.CacheOption = BitmapCacheOption.OnLoad;
            bmp.EndInit();
            bmp.Freeze();
            _bitmapCache[fp] = bmp;
            return bmp;
        }
        catch
        {
            return null;
        }
    }

    // ---- Bubble Rendering ----
    private void CloseBubble()
    {
        _bubbleStage = 0;
        _bubbleHideTimer.Stop();
        _bubbleWin.Hide();
    }

    private void ShowBubble(int stage, int autoHideMs)
    {
        _bubbleStage = stage;
        RenderBubbleContent();
        PositionAndShowBubble();
        ApplyBubbleExStyle(stage == 4);

        _bubbleHideTimer.Stop();
        if (autoHideMs > 0)
        {
            _bubbleHideTimer.Interval = TimeSpan.FromMilliseconds(autoHideMs);
            _bubbleHideTimer.Start();
        }
    }

    private void PositionAndShowBubble()
    {
        _bubbleWin.UpdateLayout();
        if (!_bubbleWin.IsVisible) _bubbleWin.Show();
        _bubbleWin.UpdateLayout();

        double bw = _bubbleWin.ActualWidth > 10 ? _bubbleWin.ActualWidth : 230;
        double bh = _bubbleWin.ActualHeight > 10 ? _bubbleWin.ActualHeight : 100;

        double left = _petWin.Left + (_petWin.Width - bw) / 2.0;
        double top = _petWin.Top - bh + 2;

        double minX = SystemParameters.VirtualScreenLeft + 6;
        double maxX = SystemParameters.VirtualScreenLeft + SystemParameters.VirtualScreenWidth - bw - 6;
        double minY = SystemParameters.VirtualScreenTop + 6;

        if (top < minY)
        {
            top = _petWin.Top + _petWin.Height - 2;
        }
        if (left < minX) left = minX;
        if (left > maxX) left = maxX;

        _bubbleWin.Left = left;
        _bubbleWin.Top = top;
    }

    private void RenderBubbleContent()
    {
        _bubbleBody.Children.Clear();
        double fs = Math.Max(0.75, Math.Min(1.5, _bubbleScale * _bubbleFontScale));

        if (_bubbleStage == 4 && _activeWait != null)
        {
            _bubbleCard.Background = new SolidColorBrush(Color.FromRgb(255, 251, 235));
            _bubbleCard.BorderBrush = new SolidColorBrush(Color.FromRgb(217, 119, 6));
            _bubbleCard.Cursor = Cursors.Arrow;
            string proj = GetStr(_activeWait, "projectName", "Antigravity");
            string lbl = GetStr(_activeWait, "label", "请求主人确认");
            _bubbleBody.Children.Add(MakeText("⚠️ 需要主人处理", 11 * fs, true, Color.FromRgb(180, 83, 9)));
            _bubbleBody.Children.Add(MakeText("【" + proj + "】请求确认啦！", 13 * fs, true, Color.FromRgb(180, 83, 9)));
            _bubbleBody.Children.Add(MakeText(lbl, 10.5 * fs, false, Color.FromRgb(120, 53, 15)));
            return;
        }

        _bubbleCard.Background = Brushes.White;
        _bubbleCard.BorderBrush = new SolidColorBrush(Color.FromRgb(167, 139, 250));
        _bubbleCard.Cursor = Cursors.Hand;

        if (_bubbleStage == 3 && _activeTurnSummary != null)
        {
            string delta = FmtTokens(GetDbl(_activeTurnSummary, "deltaTokens", 0));
            double ctxPct = GetDbl(_activeData, "contextPct", 0);
            double cachePct = GetDbl(_activeTurnSummary, "cacheHitPct", 0);
            double dur = GetDbl(_activeTurnSummary, "durationSec", 0);
            _bubbleBody.Children.Add(MakeText("✨ 本轮对话完成", 11 * fs, true, Color.FromRgb(59, 75, 140)));
            _bubbleBody.Children.Add(MakeText("+" + delta, 19 * fs, true, Color.FromRgb(15, 23, 42)));
            _bubbleBody.Children.Add(MakeText("上下文 " + ctxPct + "% · 缓存 " + cachePct + "% · " + dur + "s", 10 * fs, false, Color.FromRgb(71, 85, 105)));
            _bubbleBody.Children.Add(MakeText("点击关闭 · 10秒自动收起", 9 * fs, false, Color.FromRgb(148, 163, 184)));
            return;
        }

        if (_bubbleStage == 2)
        {
            string line = string.IsNullOrEmpty(_currentDialogue) ? PickNextDialogue() : _currentDialogue;
            var tb = MakeText(line, 12.5 * fs, true, Color.FromRgb(49, 46, 129));
            tb.TextWrapping = TextWrapping.Wrap;
            tb.MaxWidth = 220 * _bubbleScale;
            _bubbleBody.Children.Add(tb);
            _bubbleBody.Children.Add(MakeText("再点一次收起气泡", 9 * fs, false, Color.FromRgb(148, 163, 184)));
            return;
        }

        // Stage 1: Stats bars
        double cPct = GetDbl(_activeData, "contextPct", 0);
        string cUsed = FmtTokens(GetDbl(_activeData, "currentTokens", 0));
        string cMax = FmtTokens(GetDbl(_activeData, "contextCeiling", 1000000));
        double hPct = GetDbl(_activeData, "cacheHitPct", 0);
        string tot = FmtTokens(GetDbl(_activeData, "totalTokens", 0));
        string t5h = FmtTokens(GetDbl(_rollingData, "tokens5h", 0));
        string tToday = FmtTokens(GetDbl(_rollingData, "tokensToday", 0));

        _bubbleBody.Children.Add(MakeBarRow("上下文", cPct + "% (" + cUsed + "/" + cMax + ")", cPct, PctBrush(cPct), fs));
        _bubbleBody.Children.Add(MakeBarRow("缓存命中", hPct + "% · " + tot, hPct, new SolidColorBrush(Color.FromRgb(139, 92, 246)), fs));
        _bubbleBody.Children.Add(MakeText("5h " + t5h + " · 今日 " + tToday, 10 * fs, false, Color.FromRgb(71, 85, 105)));
        _bubbleBody.Children.Add(MakeText("再摸头看台词 →", 9 * fs, false, Color.FromRgb(148, 163, 184)));
    }

    private TextBlock MakeText(string text, double fontSize, bool bold, Color color)
    {
        return new TextBlock
        {
            Text = text,
            FontSize = fontSize,
            FontWeight = bold ? FontWeights.Bold : FontWeights.SemiBold,
            Foreground = new SolidColorBrush(color),
            TextAlignment = TextAlignment.Center,
            HorizontalAlignment = HorizontalAlignment.Center,
            Margin = new Thickness(0, 1, 0, 1)
        };
    }

    private FrameworkElement MakeBarRow(string label, string rightText, double pct, Brush fill, double fs)
    {
        double barW = Math.Round(190 * _bubbleScale);
        var panel = new StackPanel { Width = barW, Margin = new Thickness(0, 2, 0, 2) };
        var row = new DockPanel();
        var l = new TextBlock { Text = label, FontSize = 10 * fs, FontWeight = FontWeights.Bold, Foreground = Brushes.Black };
        var r = new TextBlock { Text = rightText, FontSize = 10 * fs, FontWeight = FontWeights.Bold, Foreground = Brushes.Black, HorizontalAlignment = HorizontalAlignment.Right };
        DockPanel.SetDock(l, Dock.Left);
        DockPanel.SetDock(r, Dock.Right);
        row.Children.Add(l);
        row.Children.Add(r);
        panel.Children.Add(row);

        var track = new Border
        {
            Height = 6 * _bubbleScale,
            CornerRadius = new CornerRadius(3),
            Background = new SolidColorBrush(Color.FromArgb(65, 148, 163, 184)),
            Margin = new Thickness(0, 2, 0, 0),
            ClipToBounds = true
        };
        double clamped = Math.Max(0, Math.Min(100, pct));
        track.Child = new Border
        {
            HorizontalAlignment = HorizontalAlignment.Left,
            Width = barW * (clamped / 100.0),
            CornerRadius = new CornerRadius(3),
            Background = fill
        };
        panel.Children.Add(track);
        return panel;
    }

    private Brush PctBrush(double pct)
    {
        if (pct >= 90) return new SolidColorBrush(Color.FromRgb(239, 68, 68));
        if (pct >= 78) return new SolidColorBrush(Color.FromRgb(249, 115, 22));
        if (pct >= 62) return new SolidColorBrush(Color.FromRgb(234, 179, 8));
        return new SolidColorBrush(Color.FromRgb(16, 185, 129));
    }

    private string PickNextDialogue()
    {
        var pool = new List<string>(BuiltinDialogues);
        if (_customDialogues != null) pool.AddRange(_customDialogues);
        if (pool.Count == 0) return "喵～";
        string chosen = pool[_rng.Next(pool.Count)];
        if (pool.Count > 1 && chosen == _lastDialogueText)
        {
            chosen = pool[(pool.IndexOf(chosen) + 1) % pool.Count];
        }
        _lastDialogueText = chosen;
        return RenderDialogueTemplate(chosen);
    }

    private string RenderDialogueTemplate(string tpl)
    {
        var vars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "ctx_pct", GetDbl(_activeData, "contextPct", 0).ToString() },
            { "ctx_used", FmtTokens(GetDbl(_activeData, "currentTokens", 0)) },
            { "ctx_max", FmtTokens(GetDbl(_activeData, "contextCeiling", 1000000)) },
            { "tokens", FmtTokens(GetDbl(_activeData, "totalTokens", 0)) },
            { "tokens_5h", FmtTokens(GetDbl(_rollingData, "tokens5h", 0)) },
            { "tokens_7d", FmtTokens(GetDbl(_rollingData, "tokens7d", 0)) },
            { "tokens_today", FmtTokens(GetDbl(_rollingData, "tokensToday", 0)) },
            { "cache_pct", GetDbl(_activeData, "cacheHitPct", 0).ToString() },
            { "speed", GetDbl(_activeData, "speedTokPerSec", 0) > 0 ? GetDbl(_activeData, "speedTokPerSec", 0).ToString() : "--" },
            { "model", GetStr(_activeData, "modelLabel", "Gemini") },
            { "pat_count", _patCount.ToString() }
        };
        return Regex.Replace(tpl ?? "", @"\{([a-z0-9_]+)\}", m =>
        {
            string val;
            return vars.TryGetValue(m.Groups[1].Value, out val) ? val : m.Value;
        }, RegexOptions.IgnoreCase);
    }

    // ---- Audio ----
    private void PlayPokeSound(string phase)
    {
        if (!_soundEnabled || _volume <= 0.001) return;
        if (_soundSet == "custom" && !string.IsNullOrEmpty(_customAudioPath) && File.Exists(_customAudioPath))
        {
            if (phase == "release") PlayFile(_releasePlayer, _customAudioPath);
            return;
        }
        string activeSet = (_soundSet == "nya" || _soundSet == "duck") ? _soundSet : "boing";
        string key = activeSet + "_" + phase;
        string fp;
        if (_soundPaths.TryGetValue(key, out fp) && File.Exists(fp))
        {
            PlayFile(phase == "press" ? _pressPlayer : _releasePlayer, fp);
        }
    }

    private void PlaySoundKey(string key)
    {
        if (!_soundEnabled || _volume <= 0.001) return;
        string fp;
        if (_soundPaths.TryGetValue(key, out fp) && File.Exists(fp))
        {
            PlayFile(_alertPlayer, fp);
        }
    }

    private void PlayFile(MediaPlayer player, string fp)
    {
        try
        {
            player.Stop();
            player.Open(new Uri(fp, UriKind.Absolute));
            player.Volume = Math.Max(0.0, Math.Min(1.0, _volume));
            player.Play();
        }
        catch { }
    }

    // ---- Incoming JSON Sync ----
    private void HandleIncomingJson(string line)
    {
        Dictionary<string, object> msg;
        try { msg = _json.Deserialize<Dictionary<string, object>>(line); }
        catch { return; }
        if (msg == null) return;

        string type = GetStr(msg, "type", "");
        if (type == "quit")
        {
            ShutdownSafe();
            return;
        }
        if (type == "resetPos")
        {
            ResetToBottomRight();
            return;
        }
        if (type != "sync") return;

        var frames = GetDict(msg, "frames");
        if (frames != null)
        {
            _framePaths.Clear();
            foreach (var kv in frames)
            {
                if (kv.Value != null) _framePaths[kv.Key] = kv.Value.ToString();
            }
        }

        var sounds = GetDict(msg, "sounds");
        if (sounds != null)
        {
            _soundPaths.Clear();
            foreach (var kv in sounds)
            {
                if (kv.Value != null) _soundPaths[kv.Key] = kv.Value.ToString();
            }
        }

        var prefs = GetDict(msg, "prefs");
        if (prefs != null)
        {
            _skin = GetStr(prefs, "skin", _skin);
            double nextSize = Math.Max(72, Math.Min(220, GetDbl(prefs, "size", _size)));
            if (Math.Abs(nextSize - _size) > 0.5)
            {
                double dx = _size - nextSize;
                double dy = _size - nextSize;
                _size = nextSize;
                _petWin.Width = _size;
                _petWin.Height = _size;
                _petWin.Left += dx;
                _petWin.Top += dy;
                ClampPetPosition();
            }
            _opacity = Math.Max(0.35, Math.Min(1.0, GetDbl(prefs, "opacity", _opacity)));
            _petWin.Opacity = _opacity;
            _bubbleScale = Math.Max(0.65, Math.Min(1.5, GetDbl(prefs, "bubbleScale", _bubbleScale)));
            _bubbleFontScale = Math.Max(0.75, Math.Min(1.5, GetDbl(prefs, "bubbleFontScale", _bubbleFontScale)));
            _bubbleAutoHideSec = (int)GetDbl(prefs, "bubbleAutoHideSec", _bubbleAutoHideSec);
            _soundEnabled = GetBool(prefs, "soundEnabled", _soundEnabled);
            _soundSet = GetStr(prefs, "soundSet", _soundSet);
            _volume = GetDbl(prefs, "volume", _volume);
            _customAudioPath = GetStr(prefs, "customAudioPath", _customAudioPath);
            _turnCostBubble = GetBool(prefs, "turnCostBubble", _turnCostBubble);
            _completionEasterEgg = GetBool(prefs, "completionEasterEgg", _completionEasterEgg);
            _completionSound = GetBool(prefs, "completionSound", _completionSound);
            _reviewAlertEnabled = GetBool(prefs, "reviewAlertEnabled", _reviewAlertEnabled);
            _reviewAlertSound = GetBool(prefs, "reviewAlertSound", _reviewAlertSound);
            int serverPats = (int)GetDbl(prefs, "patCount", _patCount);
            if (serverPats > _patCount) _patCount = serverPats;

            _customDialogues = new List<string>();
            object dlgObj;
            if (prefs.TryGetValue("customDialogues", out dlgObj) && dlgObj is object[])
            {
                foreach (var o in (object[])dlgObj)
                {
                    if (o != null && !string.IsNullOrWhiteSpace(o.ToString())) _customDialogues.Add(o.ToString());
                }
            }

            if (!_hasSavedPos)
            {
                object ox, oy;
                if (prefs.TryGetValue("overlayX", out ox) && prefs.TryGetValue("overlayY", out oy) && ox != null && oy != null)
                {
                    double xVal, yVal;
                    if (double.TryParse(ox.ToString(), out xVal) && double.TryParse(oy.ToString(), out yVal))
                    {
                        _petWin.Left = xVal;
                        _petWin.Top = yVal;
                        ClampPetPosition();
                        UpdateFlipState();
                    }
                }
                _hasSavedPos = true;
            }
        }

        var snap = GetDict(msg, "snapshot");
        if (snap != null)
        {
            _basePose = GetStr(snap, "pose", "idle");
            _activeData = GetDict(snap, "active");
            _rollingData = GetDict(snap, "rolling");
            _activeWait = GetDict(snap, "activeWait");

            if (_activeWait != null)
            {
                string alertKey = GetStr(_activeWait, "key", "");
                if (!_isFirstSync && _reviewAlertEnabled && !string.IsNullOrEmpty(alertKey) && alertKey != _lastAlertKey)
                {
                    _lastAlertKey = alertKey;
                    ShowBubble(4, 4000);
                    if (_reviewAlertSound) PlaySoundKey("review_alert");
                }
            }
            else if (_bubbleStage == 4)
            {
                CloseBubble();
            }

            var turn = GetDict(_activeData, "lastCompletedTurn");
            if (turn != null)
            {
                string tk = GetStr(turn, "turnKey", "");
                if (_isFirstSync)
                {
                    _lastTurnKey = tk;
                }
                else if (!string.IsNullOrEmpty(tk) && tk != _lastTurnKey && _activeWait == null)
                {
                    _lastTurnKey = tk;
                    _activeTurnSummary = turn;
                    if (_completionEasterEgg) _celebrateUntilUtc = DateTime.UtcNow.AddMilliseconds(2600);
                    if (_completionSound) PlaySoundKey("combo_chime");
                    if (_turnCostBubble) ShowBubble(3, 10000);
                }
            }

            if (_bubbleStage == 1)
            {
                RenderBubbleContent();
            }
            _isFirstSync = false;
        }

        StepAnimation();
    }

    // ---- Stdout Emitter & JSON Helpers ----
    private void EmitEvent(Dictionary<string, object> payload)
    {
        lock (_stdoutLock)
        {
            try
            {
                Console.Out.WriteLine(_json.Serialize(payload));
                Console.Out.Flush();
            }
            catch { }
        }
    }

    private void EmitCommand(string cmd)
    {
        EmitEvent(new Dictionary<string, object> { { "event", "command" }, { "command", cmd } });
    }

    private void EmitSavePrefs(Dictionary<string, object> patch)
    {
        EmitEvent(new Dictionary<string, object> { { "event", "savePrefs" }, { "patch", patch } });
    }

    private static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
    {
        if (d == null) return null;
        object v;
        return d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
    }

    private static string GetStr(Dictionary<string, object> d, string key, string fallback)
    {
        if (d == null) return fallback;
        object v;
        return (d.TryGetValue(key, out v) && v != null) ? v.ToString() : fallback;
    }

    private static double GetDbl(Dictionary<string, object> d, string key, double fallback)
    {
        if (d == null) return fallback;
        object v;
        if (!d.TryGetValue(key, out v) || v == null) return fallback;
        double res;
        return double.TryParse(v.ToString(), out res) ? res : fallback;
    }

    private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
    {
        if (d == null) return fallback;
        object v;
        if (!d.TryGetValue(key, out v) || v == null) return fallback;
        bool res;
        return bool.TryParse(v.ToString(), out res) ? res : fallback;
    }

    private static string FmtTokens(double v)
    {
        if (v >= 1000000.0) return (v / 1000000.0).ToString("0.00") + "M";
        if (v >= 10000.0) return (v / 1000.0).ToString("0.0") + "K";
        if (v >= 1000.0) return (v / 1000.0).ToString("0.00") + "K";
        return Math.Round(v).ToString();
    }
}
'@

Add-Type -TypeDefinition $csharpCode -ReferencedAssemblies PresentationFramework, PresentationCore, WindowsBase, System.Web.Extensions, System.Xaml

$hostObj = New-Object NekoOverlayHost($ParentPid)
$hostObj.Run()
