param(
  [int]$ParentPid = 0,
  [string]$MutexName = "",
  [int]$SlotIndex = 0,
  [string]$WindowLabel = ""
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
    private readonly string _mutexName;
    private int _slotIndex;
    private string _windowLabel;
    private string _overlayMode = "single";
    private int _activeWindowCount = 1;
    private Mutex _instanceMutex = null;
    private bool _ownsMutex = false;
    private readonly object _stdoutLock = new object();
    private readonly Queue<Dictionary<string, object>> _stdoutQueue = new Queue<Dictionary<string, object>>();
    private readonly AutoResetEvent _stdoutSignal = new AutoResetEvent(false);
    private volatile bool _shuttingDown = false;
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

    private readonly object _bitmapCacheLock = new object();
    private readonly Dictionary<string, BitmapImage> _bitmapCache = new Dictionary<string, BitmapImage>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _framePaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _soundPaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    private MediaPlayer _pressPlayer;
    private MediaPlayer _releasePlayer;
    private MediaPlayer _alertPlayer;
    private string _pressLoadedPath = "";
    private string _releaseLoadedPath = "";
    private string _alertLoadedPath = "";
    private string _lastAudioPreloadKey = "";

    private static readonly SolidColorBrush BrushBubbleBorderNormal = MakeFrozenBrush(167, 139, 250);
    private static readonly SolidColorBrush BrushBubbleBgAlert = MakeFrozenBrush(255, 251, 235);
    private static readonly SolidColorBrush BrushBubbleBorderAlert = MakeFrozenBrush(217, 119, 6);
    private static readonly SolidColorBrush BrushTrackBg = MakeFrozenBrush(65, 148, 163, 184);
    private static readonly SolidColorBrush BrushCacheFill = MakeFrozenBrush(139, 92, 246);
    private static readonly SolidColorBrush BrushPctRed = MakeFrozenBrush(239, 68, 68);
    private static readonly SolidColorBrush BrushPctOrange = MakeFrozenBrush(249, 115, 22);
    private static readonly SolidColorBrush BrushPctYellow = MakeFrozenBrush(234, 179, 8);
    private static readonly SolidColorBrush BrushPctGreen = MakeFrozenBrush(16, 185, 129);
    private static readonly SolidColorBrush BrushTextAlertTitle = MakeFrozenBrush(180, 83, 9);
    private static readonly SolidColorBrush BrushTextAlertSub = MakeFrozenBrush(120, 53, 15);
    private static readonly SolidColorBrush BrushTextTurnTitle = MakeFrozenBrush(59, 75, 140);
    private static readonly SolidColorBrush BrushTextHero = MakeFrozenBrush(15, 23, 42);
    private static readonly SolidColorBrush BrushTextSub = MakeFrozenBrush(71, 85, 105);
    private static readonly SolidColorBrush BrushTextHint = MakeFrozenBrush(148, 163, 184);
    private static readonly SolidColorBrush BrushTextDialogue = MakeFrozenBrush(49, 46, 129);

    private static SolidColorBrush MakeFrozenBrush(byte r, byte g, byte b)
    {
        var br = new SolidColorBrush(Color.FromRgb(r, g, b));
        br.Freeze();
        return br;
    }

    private static SolidColorBrush MakeFrozenBrush(byte a, byte r, byte g, byte b)
    {
        var br = new SolidColorBrush(Color.FromArgb(a, r, g, b));
        br.Freeze();
        return br;
    }

    // Prefs & telemetry state
    private string _skin = "heterochromia";
    private double _size = 136;
    private double _opacity = 1.0;
    private double _bubbleScale = 1.0;
    private double _bubbleFontScale = 1.0;
    private int _bubbleAutoHideSec = 8;
    private bool _soundEnabled = true;
    private string _soundSet = "nya";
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
    private Dictionary<string, object> _backgroundThinking = null;

    // Runtime interaction & high-FPS spring animation state
    private bool _isPressed = false;
    private bool _isDragging = false;
    private Point _downLocal;
    private bool _flippedLeft = false;

    private readonly Stopwatch _animClock = Stopwatch.StartNew();
    private double _pokeUntilSec = -1.0;
    private double _pokeStartSec = -10.0;
    private double _celebrateUntilSec = -1.0;
    private double _lastPokeSec = -10.0;
    private int _pokeCombo = 0;
    private double _pokeDir = 1.0;

    // Continuous spring-damper channels (framerate-independent)
    private double _curSx = 1.0, _velSx = 0.0;
    private double _curSy = 1.0, _velSy = 0.0;
    private double _curRot = 0.0, _velRot = 0.0;
    private double _curTy = 0.0, _velTy = 0.0;
    private double _lastStepSec = 0.0;
    private double _highFpsUntilSec = 1.0;
    private bool _highFpsActive = false;
    private TimeSpan _lastRenderingTime = TimeSpan.MinValue;

    private int _bubbleStage = 0; // 0=closed, 1=stats, 2=dialogue, 3=turn-end, 4=review-alert
    private int _bubbleOpSeq = 0;
    private bool _bubbleHovered = false;
    private string _lastDialogueText = "";
    private string _currentDialogue = "";
    private string _lastTurnKey = "";
    private string _lastAlertKey = "";
    private bool _isFirstSync = true;

    private DispatcherTimer _idleTimer;
    private DispatcherTimer _bubbleHideTimer;
    private DispatcherTimer _watchdogTimer;

    public NekoOverlayHost(int parentPid) : this(parentPid, "", 0, "")
    {
    }

    public NekoOverlayHost(int parentPid, string mutexName, int slotIndex, string windowLabel)
    {
        _parentPid = parentPid;
        _mutexName = mutexName ?? "";
        _slotIndex = slotIndex < 0 ? 0 : slotIndex;
        _windowLabel = windowLabel ?? "";
    }

    public void Run()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        if (!string.IsNullOrEmpty(_mutexName))
        {
            try
            {
                bool createdNew;
                _instanceMutex = new Mutex(true, _mutexName, out createdNew);
                if (!createdNew)
                {
                    bool acquired = false;
                    try
                    {
                        acquired = _instanceMutex.WaitOne(1200);
                    }
                    catch (AbandonedMutexException)
                    {
                        acquired = true;
                    }
                    if (!acquired)
                    {
                        try { _instanceMutex.Close(); } catch { }
                        _instanceMutex = null;
                        Console.Out.WriteLine("{\"event\":\"already_running\"}");
                        Console.Out.Flush();
                        return;
                    }
                }
                _ownsMutex = true;
            }
            catch
            {
                // Ignore mutex creation errors on restricted environments and continue normally
            }
        }

        _app = new Application();
        _app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

        _pressPlayer = new MediaPlayer();
        _releasePlayer = new MediaPlayer();
        _alertPlayer = new MediaPlayer();

        BuildPetWindow();
        BuildBubbleWindow();
        StartTimers();
        StartStdoutWriter();
        StartStdinReader();

        _petWin.Show();
        EnterHighFpsMode(1.0);
        EmitEvent(new Dictionary<string, object>
        {
            { "event", "ready" },
            { "slotIndex", _slotIndex },
            { "x", Math.Round(_petWin.Left) },
            { "y", Math.Round(_petWin.Top) },
            { "flippedLeft", _flippedLeft }
        });

        _app.Run();
    }

    private static double GetPadX(double size) { return Math.Ceiling(size * 0.12 + 10.0); }
    private static double GetPadTop(double size) { return Math.Ceiling(size * 0.14 + 14.0); }
    private static double GetPadBottom() { return 14.0; }

    private Point GetDefaultCornerPosition(int slotIndex, double size)
    {
        var wa = SystemParameters.WorkArea;
        double rightX = wa.Right - size - 16;
        double leftX = wa.Left + 16;
        double bottomY = wa.Bottom - size - 8;
        double padX = GetPadX(size);
        double padTop = GetPadTop(size);

        double visX, visY;
        if (slotIndex <= 0)
        {
            visX = rightX;
            visY = bottomY;
        }
        else if (slotIndex == 1)
        {
            visX = leftX;
            visY = bottomY;
        }
        else if (slotIndex == 2)
        {
            visX = Math.Max(leftX, rightX - size - 20);
            visY = bottomY;
        }
        else if (slotIndex == 3)
        {
            visX = Math.Min(rightX, leftX + size + 20);
            visY = bottomY;
        }
        else
        {
            int tier = (slotIndex - 2) / 2;
            bool isLeft = (slotIndex % 2) == 1;
            visX = isLeft ? leftX : rightX;
            visY = Math.Max(wa.Top + 16, bottomY - tier * (size + 16));
        }
        return new Point(visX - padX, visY - padTop);
    }

    private void BuildPetWindow()
    {
        double padX = GetPadX(_size);
        double padTop = GetPadTop(_size);
        double padBottom = GetPadBottom();

        _petWin = new Window
        {
            Title = "Antigravity Neko Overlay",
            WindowStyle = WindowStyle.None,
            AllowsTransparency = true,
            Background = Brushes.Transparent,
            Topmost = true,
            ShowInTaskbar = false,
            ResizeMode = ResizeMode.NoResize,
            Width = _size + padX * 2.0,
            Height = _size + padTop + padBottom
        };

        var defPos = GetDefaultCornerPosition(_slotIndex, _size);
        _petWin.Left = defPos.X;
        _petWin.Top = defPos.Y;
        ClampPetPosition();
        UpdateFlipState();

        _scaleTransform = new ScaleTransform(1.0, 1.0);
        _rotateTransform = new RotateTransform(0.0);
        _translateTransform = new TranslateTransform(0.0, 0.0);
        var tg = new TransformGroup();
        tg.Children.Add(_scaleTransform);
        tg.Children.Add(_rotateTransform);
        tg.Children.Add(_translateTransform);

        var petShadow = new DropShadowEffect
        {
            Color = Color.FromRgb(15, 13, 38),
            BlurRadius = 12,
            ShadowDepth = 3,
            Opacity = 0.30,
            RenderingBias = RenderingBias.Performance
        };
        petShadow.Freeze();

        _petImage = new Image
        {
            Width = _size,
            Height = _size,
            Margin = new Thickness(padX, padTop, padX, padBottom),
            Stretch = Stretch.Uniform,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Bottom,
            RenderTransformOrigin = new Point(0.5, 1.0),
            RenderTransform = tg,
            Cursor = Cursors.Hand,
            Effect = petShadow
        };
        RenderOptions.SetBitmapScalingMode(_petImage, BitmapScalingMode.HighQuality);

        var rootGrid = new Grid { Background = null };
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
        _petWin.LostMouseCapture += (s, e) =>
        {
            if (_isPressed && !_isDragging)
            {
                _isPressed = false;
                EnterHighFpsMode(0.8);
            }
        };
    }

    private ContextMenu BuildContextMenu()
    {
        var menu = new ContextMenu();

        menu.Items.Add(MakeMenuItem("🔍 打开上下文观察窗口", () => EmitCommand("openObserver")));
        menu.Items.Add(MakeMenuItem("📅 打开 18 周每日热力图", () => EmitCommand("openHeatmap")));
        menu.Items.Add(MakeMenuItem("⚙️ 打开侧边栏设置与详情", () => EmitCommand("focusPet")));
        menu.Items.Add(new Separator());

        var skinMenu = new MenuItem { Header = "🎨 切换皮肤" };
        skinMenu.Items.Add(MakeMenuItem("💗💛 粉金异瞳", () => EmitSavePrefs(new Dictionary<string, object> { { "skin", "heterochromia" } })));
        skinMenu.Items.Add(MakeMenuItem("💜 经典紫瞳", () => EmitSavePrefs(new Dictionary<string, object> { { "skin", "purple" } })));
        menu.Items.Add(skinMenu);

        var sizeMenu = new MenuItem { Header = "📏 调整挂件大小" };
        sizeMenu.Items.Add(MakeMenuItem("小 (96px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 96 } })));
        sizeMenu.Items.Add(MakeMenuItem("默认 (136px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 136 } })));
        sizeMenu.Items.Add(MakeMenuItem("大 (172px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 172 } })));
        sizeMenu.Items.Add(MakeMenuItem("超大 (208px)", () => EmitSavePrefs(new Dictionary<string, object> { { "size", 208 } })));
        menu.Items.Add(sizeMenu);

        menu.Items.Add(MakeMenuItem("🔊 开关猫娘音效", () => EmitCommand("toggleSound")));
        menu.Items.Add(MakeMenuItem("📍 归位默认角落", ResetToBottomRight));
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

        var bubbleShadow = new DropShadowEffect
        {
            Color = Color.FromRgb(15, 23, 42),
            BlurRadius = 14,
            ShadowDepth = 4,
            Opacity = 0.25,
            RenderingBias = RenderingBias.Performance
        };
        bubbleShadow.Freeze();

        _bubbleCard = new Border
        {
            Background = Brushes.White,
            BorderBrush = BrushBubbleBorderNormal,
            BorderThickness = new Thickness(2.2),
            CornerRadius = new CornerRadius(24),
            Padding = new Thickness(14, 10, 14, 10),
            Margin = new Thickness(8),
            MinWidth = 190,
            MaxWidth = 260,
            Cursor = Cursors.Hand,
            Child = _bubbleBody,
            Effect = bubbleShadow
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
        // Calm idle fallback timer; switches immediately to vsync CompositionTarget.Rendering on any click/active pose
        _idleTimer = new DispatcherTimer(DispatcherPriority.Render) { Interval = TimeSpan.FromMilliseconds(33) };
        _idleTimer.Tick += (s, e) =>
        {
            double nowSec = _animClock.Elapsed.TotalSeconds;
            string pose = GetEffectivePose(nowSec);
            if (_isPressed || _isDragging || pose != "idle" || nowSec < _highFpsUntilSec || !IsSpringSettled(nowSec, pose))
            {
                EnterHighFpsMode(0.6);
            }
            StepAnimation(nowSec);
        };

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

    private void EnterHighFpsMode(double holdSec)
    {
        double nowSec = _animClock.Elapsed.TotalSeconds;
        double targetUntil = nowSec + holdSec;
        if (targetUntil > _highFpsUntilSec) _highFpsUntilSec = targetUntil;
        if (!_highFpsActive && !_shuttingDown)
        {
            _highFpsActive = true;
            _lastStepSec = nowSec;
            _lastRenderingTime = TimeSpan.MinValue;
            if (_idleTimer != null) _idleTimer.Stop();
            CompositionTarget.Rendering += OnCompositionRendering;
        }
    }

    private void LeaveHighFpsMode()
    {
        if (_highFpsActive)
        {
            _highFpsActive = false;
            CompositionTarget.Rendering -= OnCompositionRendering;
            if (!_shuttingDown && _idleTimer != null) _idleTimer.Start();
        }
    }

    private void OnCompositionRendering(object sender, EventArgs e)
    {
        var re = e as RenderingEventArgs;
        if (re != null)
        {
            if (re.RenderingTime == _lastRenderingTime) return;
            _lastRenderingTime = re.RenderingTime;
        }
        double nowSec = _animClock.Elapsed.TotalSeconds;
        string pose = StepAnimation(nowSec);

        if (!_isPressed && !_isDragging && pose == "idle" && nowSec >= _highFpsUntilSec && IsSpringSettled(nowSec, pose))
        {
            LeaveHighFpsMode();
        }
    }

    private void StartStdoutWriter()
    {
        var t = new Thread(() =>
        {
            var writerJson = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
            while (!_shuttingDown)
            {
                _stdoutSignal.WaitOne(250);
                while (true)
                {
                    Dictionary<string, object> item = null;
                    lock (_stdoutLock)
                    {
                        if (_stdoutQueue.Count > 0) item = _stdoutQueue.Dequeue();
                    }
                    if (item == null) break;
                    try
                    {
                        Console.Out.WriteLine(writerJson.Serialize(item));
                        Console.Out.Flush();
                    }
                    catch { }
                }
            }
        })
        { IsBackground = true };
        t.Start();
    }

    private void StartStdinReader()
    {
        var t = new Thread(() =>
        {
            var readerJson = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    Dictionary<string, object> parsed = null;
                    try { parsed = readerJson.Deserialize<Dictionary<string, object>>(line); }
                    catch { continue; }
                    if (parsed == null) continue;
                    var captured = parsed;
                    _app.Dispatcher.BeginInvoke(DispatcherPriority.Normal, new Action(() => HandleIncomingMessage(captured)));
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
        _shuttingDown = true;
        try { _stdoutSignal.Set(); } catch { }
        try { LeaveHighFpsMode(); } catch { }
        try { if (_idleTimer != null) _idleTimer.Stop(); } catch { }
        try { if (_bubbleHideTimer != null) _bubbleHideTimer.Stop(); } catch { }
        try { if (_watchdogTimer != null) _watchdogTimer.Stop(); } catch { }
        try { if (_bubbleWin != null) _bubbleWin.Close(); } catch { }
        try { if (_petWin != null) _petWin.Close(); } catch { }
        try
        {
            if (_instanceMutex != null)
            {
                if (_ownsMutex)
                {
                    try { _instanceMutex.ReleaseMutex(); } catch { }
                    _ownsMutex = false;
                }
                _instanceMutex.Close();
                _instanceMutex = null;
            }
        }
        catch { }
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
        EnterHighFpsMode(1.2);
        PlayPokeSound("press");
        StepAnimation(_animClock.Elapsed.TotalSeconds);
        e.Handled = true;
    }

    private void OnPetMouseMove(object sender, MouseEventArgs e)
    {
        if (!_isPressed || _isDragging) return;
        if (e.LeftButton != MouseButtonState.Pressed)
        {
            _isPressed = false;
            try { _petWin.ReleaseMouseCapture(); } catch { }
            EnterHighFpsMode(0.8);
            return;
        }
        var p = e.GetPosition(_petWin);
        if (Math.Abs(p.X - _downLocal.X) >= 5.0 || Math.Abs(p.Y - _downLocal.Y) >= 5.0)
        {
            _isDragging = true;
            _isPressed = false;
            try { _petWin.ReleaseMouseCapture(); } catch { }
            EnterHighFpsMode(0.8);
            StepAnimation(_animClock.Elapsed.TotalSeconds);

            bool wasBubbleOpen = _bubbleStage > 0;
            if (wasBubbleOpen) _bubbleWin.Hide();

            try { _petWin.DragMove(); } catch { }

            _isDragging = false;
            ClampPetPosition();
            UpdateFlipState();
            EnterHighFpsMode(0.8);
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
        double padX = GetPadX(_size);
        double padTop = GetPadTop(_size);
        double minX = SystemParameters.VirtualScreenLeft - padX;
        double minY = SystemParameters.VirtualScreenTop;
        double maxX = SystemParameters.VirtualScreenLeft + SystemParameters.VirtualScreenWidth - _size - padX;
        double maxY = SystemParameters.VirtualScreenTop + SystemParameters.VirtualScreenHeight - _size - padTop;
        if (_petWin.Left < minX) _petWin.Left = minX;
        if (_petWin.Top < minY) _petWin.Top = minY;
        if (_petWin.Left > maxX) _petWin.Left = maxX;
        if (_petWin.Top > maxY) _petWin.Top = maxY;
    }

    private void UpdateFlipState()
    {
        var wa = SystemParameters.WorkArea;
        _flippedLeft = (_petWin.Left + GetPadX(_size)) < (wa.Left + wa.Width * 0.22);
    }

    private void ResetToBottomRight()
    {
        var defPos = GetDefaultCornerPosition(_slotIndex, _size);
        _petWin.Left = defPos.X;
        _petWin.Top = defPos.Y;
        ClampPetPosition();
        UpdateFlipState();
        EnterHighFpsMode(0.6);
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
        double nowSec = _animClock.Elapsed.TotalSeconds;
        if ((nowSec - _lastPokeSec) < 1.1) _pokeCombo++;
        else _pokeCombo = 1;
        _lastPokeSec = nowSec;

        _patCount++;
        EmitEvent(new Dictionary<string, object> { { "event", "pat" }, { "patCount", _patCount } });

        // Alternate wobble direction and inject elastic spring rebound impulse immediately
        _pokeDir = -_pokeDir;
        _pokeStartSec = nowSec;

        bool isCombo = _pokeCombo >= 3;
        if (isCombo)
        {
            _pokeCombo = 0;
            _pokeUntilSec = -1.0;
            _celebrateUntilSec = nowSec + 2.6;
            _velSx -= 1.65;
            _velSy += 2.35;
            _velRot += 55.0 * _pokeDir;
            _velTy -= 72.0;
            PlaySoundKey("combo_chime");
            EnterHighFpsMode(3.2);
        }
        else
        {
            _pokeUntilSec = nowSec + 1.15;
            _velSx -= 1.35;
            _velSy += 1.95;
            _velRot += 44.0 * _pokeDir;
            _velTy -= 56.0;
            EnterHighFpsMode(1.8);
        }

        // Advance visual frame & spring immediately BEFORE bubble layout work
        StepAnimation(nowSec);

        // Defer bubble layout/show to Background priority so the click rebound renders at full vsync FPS with zero hitch
        int nextStage;
        int nextHideMs = _bubbleAutoHideSec * 1000;
        if (_bubbleStage == 1)
        {
            _currentDialogue = PickNextDialogue();
            nextStage = 2;
        }
        else if (_bubbleStage == 2)
        {
            nextStage = 0;
            nextHideMs = 0;
        }
        else
        {
            nextStage = 1;
        }

        _bubbleStage = nextStage;
        int seq = ++_bubbleOpSeq;
        _app.Dispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() =>
        {
            if (seq != _bubbleOpSeq || _shuttingDown) return;
            if (nextStage == 0) CloseBubble();
            else ShowBubble(nextStage, nextHideMs);
        }));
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

    // ---- Pose & High-FPS Spring Animation ----
    private string GetEffectivePose(double nowSec)
    {
        if (_pokeUntilSec > nowSec) return "xd";
        if (_celebrateUntilSec > nowSec) return "grin";
        return string.IsNullOrEmpty(_basePose) ? "idle" : _basePose;
    }

    private void ComputePoseTargets(double nowSec, string pose, out double targetSx, out double targetSy, out double targetRot, out double targetTy)
    {
        if (_isPressed)
        {
            targetSx = 1.08;
            targetSy = 0.85;
            targetRot = 0.0;
            targetTy = 0.8;
            return;
        }

        targetSx = 1.0;
        targetSy = 1.0;
        targetRot = 0.0;
        targetTy = 0.0;

        if (pose == "eat")
        {
            double s = Math.Sin(nowSec * (2.0 * Math.PI / 0.66));
            targetTy = -1.6 * s;
            targetSx = 1.0 + 0.018 * (-s);
            targetSy = 1.0 + 0.018 * s;
        }
        else if (pose == "wait")
        {
            double s = Math.Sin(nowSec * (2.0 * Math.PI / 0.86));
            targetTy = -3.0 * Math.Abs(s);
            targetRot = 1.7 * s;
        }
        else if (pose == "grin")
        {
            double s = Math.Sin(nowSec * (2.0 * Math.PI / 0.52));
            double absS = Math.Abs(s);
            targetTy = -2.8 * absS;
            targetSx = 1.0 - 0.016 * absS;
            targetSy = 1.0 + 0.020 * absS;
            targetRot = 1.6 * s;
        }
        else if (pose == "xd")
        {
            double pt = Math.Max(0.0, nowSec - _pokeStartSec);
            double env = Math.Exp(-pt * 2.2);
            double s = Math.Sin(pt * (2.0 * Math.PI / 0.34)) * _pokeDir;
            targetSx = 1.0 + 0.028 * s * env;
            targetSy = 1.0 - 0.028 * s * env;
            targetRot = 2.4 * s * env;
            targetTy = -1.6 * Math.Abs(s) * env;
        }
        else
        {
            double s = Math.Sin(nowSec * (2.0 * Math.PI / 4.4));
            targetTy = -2.2 * (0.5 + 0.5 * s);
            targetSx = 1.0 + 0.004 * (-s);
            targetSy = 1.0 + 0.004 * s;
        }
    }

    private bool IsSpringSettled(double nowSec, string pose)
    {
        double tsx, tsy, trot, tty;
        ComputePoseTargets(nowSec, pose, out tsx, out tsy, out trot, out tty);
        return Math.Abs(_curSx - tsx) < 0.0008 && Math.Abs(_velSx) < 0.004
            && Math.Abs(_curSy - tsy) < 0.0008 && Math.Abs(_velSy) < 0.004
            && Math.Abs(_curRot - trot) < 0.04 && Math.Abs(_velRot) < 0.08
            && Math.Abs(_curTy - tty) < 0.04 && Math.Abs(_velTy) < 0.08;
    }

    private static void StepSpring(ref double x, ref double v, double target, double stiffness, double damping, double dt)
    {
        const double maxSub = 1.0 / 240.0;
        double rem = dt;
        while (rem > 1e-6)
        {
            double h = rem > maxSub ? maxSub : rem;
            double a = (target - x) * stiffness - v * damping;
            v += a * h;
            x += v * h;
            rem -= h;
        }
    }

    private string StepAnimation(double nowSec)
    {
        double dt = nowSec - _lastStepSec;
        if (dt < 0.0) dt = 0.0;
        if (dt > 0.05) dt = 0.05;
        _lastStepSec = nowSec;

        string pose = GetEffectivePose(nowSec);
        UpdateDisplayedFrame(pose);

        double tsx, tsy, trot, tty;
        ComputePoseTargets(nowSec, pose, out tsx, out tsy, out trot, out tty);

        if (dt > 1e-6)
        {
            double kScale = _isPressed ? 540.0 : 290.0;
            double cScale = _isPressed ? 39.0 : 16.5;
            double kRot = _isPressed ? 420.0 : 250.0;
            double cRot = _isPressed ? 34.0 : 14.5;
            double kTy = _isPressed ? 440.0 : 270.0;
            double cTy = _isPressed ? 35.0 : 17.5;

            StepSpring(ref _curSx, ref _velSx, tsx, kScale, cScale, dt);
            StepSpring(ref _curSy, ref _velSy, tsy, kScale, cScale, dt);
            StepSpring(ref _curRot, ref _velRot, trot, kRot, cRot, dt);
            StepSpring(ref _curTy, ref _velTy, tty, kTy, cTy, dt);
        }

        double flip = _flippedLeft ? -1.0 : 1.0;
        double appliedSx = Math.Max(0.86, Math.Min(1.09, _curSx));
        double appliedSy = Math.Max(0.83, Math.Min(1.06, _curSy));
        double appliedRot = Math.Max(-5.5, Math.Min(5.5, _curRot));
        double appliedTy = Math.Max(-5.0, Math.Min(2.0, _curTy));

        _scaleTransform.ScaleX = appliedSx * flip;
        _scaleTransform.ScaleY = appliedSy;
        _rotateTransform.Angle = appliedRot;
        _translateTransform.Y = appliedTy;
        return pose;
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
        if (string.IsNullOrEmpty(fp)) return null;
        BitmapImage cached;
        lock (_bitmapCacheLock)
        {
            if (_bitmapCache.TryGetValue(fp, out cached)) return cached;
        }
        if (!File.Exists(fp)) return null;
        try
        {
            var bmp = new BitmapImage();
            bmp.BeginInit();
            bmp.UriSource = new Uri(fp, UriKind.Absolute);
            bmp.CacheOption = BitmapCacheOption.OnLoad;
            bmp.EndInit();
            bmp.Freeze();
            lock (_bitmapCacheLock)
            {
                _bitmapCache[fp] = bmp;
            }
            return bmp;
        }
        catch
        {
            return null;
        }
    }

    private void PreloadFramesAsync(List<string> paths)
    {
        if (paths == null || paths.Count == 0) return;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            foreach (var fp in paths)
            {
                if (_shuttingDown) return;
                LoadBitmap(fp);
            }
        });
    }

    // ---- Bubble Rendering ----
    private void CloseBubble()
    {
        _bubbleStage = 0;
        _bubbleHideTimer.Stop();
        if (_bubbleWin.IsVisible) _bubbleWin.Hide();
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
        bool wasVisible = _bubbleWin.IsVisible;
        if (!wasVisible)
        {
            _bubbleWin.Show();
        }
        _bubbleWin.UpdateLayout();

        double bw = _bubbleWin.ActualWidth > 10 ? _bubbleWin.ActualWidth : 230;
        double bh = _bubbleWin.ActualHeight > 10 ? _bubbleWin.ActualHeight : 100;

        double visLeft = _petWin.Left + GetPadX(_size);
        double visTop = _petWin.Top + GetPadTop(_size);
        double visBottom = visTop + _size;

        double left = visLeft + (_size - bw) / 2.0;
        double top = visTop - bh - Math.Ceiling(_size * 0.06);

        double minX = SystemParameters.VirtualScreenLeft + 6;
        double maxX = SystemParameters.VirtualScreenLeft + SystemParameters.VirtualScreenWidth - bw - 6;
        double minY = SystemParameters.VirtualScreenTop + 6;

        if (top < minY)
        {
            top = visBottom - 2;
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
            _bubbleCard.Background = BrushBubbleBgAlert;
            _bubbleCard.BorderBrush = BrushBubbleBorderAlert;
            _bubbleCard.Cursor = Cursors.Arrow;
            string proj = GetStr(_activeWait, "projectName", "Antigravity");
            string lbl = GetStr(_activeWait, "label", "请求主人确认");
            _bubbleBody.Children.Add(MakeText("⚠️ 需要主人处理", 11 * fs, true, BrushTextAlertTitle));
            _bubbleBody.Children.Add(MakeText("【" + proj + "】请求确认啦！", 13 * fs, true, BrushTextAlertTitle));
            _bubbleBody.Children.Add(MakeText(lbl, 10.5 * fs, false, BrushTextAlertSub));
            return;
        }

        _bubbleCard.Background = Brushes.White;
        _bubbleCard.BorderBrush = BrushBubbleBorderNormal;
        _bubbleCard.Cursor = Cursors.Hand;

        if (_bubbleStage == 3 && _activeTurnSummary != null)
        {
            string delta = FmtTokens(GetDbl(_activeTurnSummary, "deltaTokens", 0));
            double ctxPct = GetDbl(_activeData, "contextPct", 0);
            double cachePct = GetDbl(_activeTurnSummary, "cacheHitPct", 0);
            double dur = GetDbl(_activeTurnSummary, "durationSec", 0);
            _bubbleBody.Children.Add(MakeText("✨ 本轮对话完成", 11 * fs, true, BrushTextTurnTitle));
            _bubbleBody.Children.Add(MakeText("+" + delta, 19 * fs, true, BrushTextHero));
            _bubbleBody.Children.Add(MakeText("上下文 " + ctxPct + "% · 缓存 " + cachePct + "% · " + dur + "s", 10 * fs, false, BrushTextSub));
            _bubbleBody.Children.Add(MakeText("点击关闭 · 10秒自动收起", 9 * fs, false, BrushTextHint));
            return;
        }

        if (_bubbleStage == 2)
        {
            string line = string.IsNullOrEmpty(_currentDialogue) ? PickNextDialogue() : _currentDialogue;
            var tb = MakeText(line, 12.5 * fs, true, BrushTextDialogue);
            tb.TextWrapping = TextWrapping.Wrap;
            tb.MaxWidth = 220 * _bubbleScale;
            _bubbleBody.Children.Add(tb);
            _bubbleBody.Children.Add(MakeText("再点一次收起气泡", 9 * fs, false, BrushTextHint));
            return;
        }

        // Stage 1: Stats bars
        string activeProj = GetStr(_activeData, "projectName", "");
        if (string.IsNullOrEmpty(activeProj)) activeProj = _windowLabel;
        if (!string.IsNullOrEmpty(activeProj) && (_activeWindowCount > 1 || _overlayMode == "multi" || !string.IsNullOrEmpty(_windowLabel)))
        {
            var projTb = MakeText("📁 " + activeProj, 9.5 * fs, true, BrushTextTurnTitle);
            projTb.TextTrimming = TextTrimming.CharacterEllipsis;
            projTb.MaxWidth = 200 * _bubbleScale;
            _bubbleBody.Children.Add(projTb);
        }

        double cPct = GetDbl(_activeData, "contextPct", 0);
        string cUsed = FmtTokens(GetDbl(_activeData, "currentTokens", 0));
        string cMax = FmtTokens(GetDbl(_activeData, "contextCeiling", 1000000));
        double hPct = GetDbl(_activeData, "cacheHitPct", 0);
        string tot = FmtTokens(GetDbl(_activeData, "totalTokens", 0));
        string t5h = FmtTokens(GetDbl(_rollingData, "tokens5h", 0));
        string tToday = FmtTokens(GetDbl(_rollingData, "tokensToday", 0));

        _bubbleBody.Children.Add(MakeBarRow("上下文", cPct + "% (" + cUsed + "/" + cMax + ")", cPct, PctBrush(cPct), fs));
        _bubbleBody.Children.Add(MakeBarRow("缓存命中", hPct + "% · " + tot, hPct, BrushCacheFill, fs));
        _bubbleBody.Children.Add(MakeText("5h " + t5h + " · 今日 " + tToday, 10 * fs, false, BrushTextSub));

        if (_backgroundThinking != null)
        {
            string bgProj = GetStr(_backgroundThinking, "projectName", "后台窗口");
            int bgCount = (int)GetDbl(_backgroundThinking, "count", 1);
            string bgHint = bgCount > 1
                ? ("🍚 后台 " + bgCount + " 个窗口思考中（" + bgProj + " 等）")
                : ("🍚 后台 [" + bgProj + "] 思考中");
            _bubbleBody.Children.Add(MakeText(bgHint, 9 * fs, true, BrushTextAlertTitle));
        }

        _bubbleBody.Children.Add(MakeText("再摸头看台词 →", 9 * fs, false, BrushTextHint));
    }

    private TextBlock MakeText(string text, double fontSize, bool bold, Brush foreground)
    {
        return new TextBlock
        {
            Text = text,
            FontSize = fontSize,
            FontWeight = bold ? FontWeights.Bold : FontWeights.SemiBold,
            Foreground = foreground,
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
            Background = BrushTrackBg,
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
        if (pct >= 90) return BrushPctRed;
        if (pct >= 78) return BrushPctOrange;
        if (pct >= 62) return BrushPctYellow;
        return BrushPctGreen;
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

    // ---- Audio (Pre-opened MediaPlayer reuse for 0ms click latency) ----
    private void PreloadActiveSounds()
    {
        try
        {
            string alertFp;
            if (_soundPaths.TryGetValue("review_alert", out alertFp) && File.Exists(alertFp))
            {
                EnsureMediaLoaded(_alertPlayer, ref _alertLoadedPath, alertFp);
            }
            if (_soundSet == "custom" && !string.IsNullOrEmpty(_customAudioPath) && File.Exists(_customAudioPath))
            {
                EnsureMediaLoaded(_releasePlayer, ref _releaseLoadedPath, _customAudioPath);
                return;
            }
            string activeSet = (_soundSet == "boing" || _soundSet == "duck") ? _soundSet : "nya";
            string pressFp, releaseFp;
            if (_soundPaths.TryGetValue(activeSet + "_press", out pressFp) && File.Exists(pressFp))
            {
                EnsureMediaLoaded(_pressPlayer, ref _pressLoadedPath, pressFp);
            }
            if (_soundPaths.TryGetValue(activeSet + "_release", out releaseFp) && File.Exists(releaseFp))
            {
                EnsureMediaLoaded(_releasePlayer, ref _releaseLoadedPath, releaseFp);
            }
        }
        catch { }
    }

    private void EnsureMediaLoaded(MediaPlayer player, ref string loadedPath, string fp)
    {
        if (player == null || string.IsNullOrEmpty(fp)) return;
        if (string.Equals(loadedPath, fp, StringComparison.OrdinalIgnoreCase)) return;
        player.Stop();
        player.Open(new Uri(fp, UriKind.Absolute));
        loadedPath = fp;
    }

    private void PlayPokeSound(string phase)
    {
        if (!_soundEnabled || _volume <= 0.001) return;
        if (_soundSet == "custom" && !string.IsNullOrEmpty(_customAudioPath) && File.Exists(_customAudioPath))
        {
            if (phase == "release") PlayFile(_releasePlayer, ref _releaseLoadedPath, _customAudioPath);
            return;
        }
        string activeSet = (_soundSet == "boing" || _soundSet == "duck") ? _soundSet : "nya";
        string key = activeSet + "_" + phase;
        string fp;
        if (_soundPaths.TryGetValue(key, out fp) && File.Exists(fp))
        {
            if (phase == "press") PlayFile(_pressPlayer, ref _pressLoadedPath, fp);
            else PlayFile(_releasePlayer, ref _releaseLoadedPath, fp);
        }
    }

    private void PlaySoundKey(string key)
    {
        if (!_soundEnabled || _volume <= 0.001) return;
        string fp;
        if (_soundPaths.TryGetValue(key, out fp) && File.Exists(fp))
        {
            PlayFile(_alertPlayer, ref _alertLoadedPath, fp);
        }
    }

    private void PlayFile(MediaPlayer player, ref string loadedPath, string fp)
    {
        try
        {
            if (player == null || string.IsNullOrEmpty(fp)) return;
            double vol = Math.Max(0.0, Math.Min(1.0, _volume));
            if (!string.Equals(loadedPath, fp, StringComparison.OrdinalIgnoreCase))
            {
                player.Stop();
                player.Open(new Uri(fp, UriKind.Absolute));
                loadedPath = fp;
            }
            else
            {
                player.Stop();
                player.Position = TimeSpan.Zero;
            }
            player.Volume = vol;
            player.Play();
        }
        catch
        {
            loadedPath = "";
        }
    }

    // ---- Incoming JSON Sync ----
    private void HandleIncomingMessage(Dictionary<string, object> msg)
    {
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

        var overlayMeta = GetDict(msg, "overlayMeta");
        if (overlayMeta != null)
        {
            _overlayMode = GetStr(overlayMeta, "mode", _overlayMode);
            _slotIndex = Math.Max(0, (int)GetDbl(overlayMeta, "slotIndex", _slotIndex));
            string wl = GetStr(overlayMeta, "windowLabel", "");
            if (!string.IsNullOrEmpty(wl)) _windowLabel = wl;
            _activeWindowCount = Math.Max(1, (int)GetDbl(overlayMeta, "activeWindowCount", _activeWindowCount));
        }

        var frames = GetDict(msg, "frames");
        if (frames != null)
        {
            var preloadList = new List<string>();
            bool framesChanged = frames.Count != _framePaths.Count;
            foreach (var kv in frames)
            {
                string nextPath = kv.Value != null ? kv.Value.ToString() : "";
                string oldPath;
                if (!_framePaths.TryGetValue(kv.Key, out oldPath) || !string.Equals(oldPath, nextPath, StringComparison.OrdinalIgnoreCase))
                {
                    framesChanged = true;
                }
            }
            if (framesChanged)
            {
                _framePaths.Clear();
                foreach (var kv in frames)
                {
                    if (kv.Value != null)
                    {
                        string p = kv.Value.ToString();
                        _framePaths[kv.Key] = p;
                        if (!string.IsNullOrEmpty(p)) preloadList.Add(p);
                    }
                }
                PreloadFramesAsync(preloadList);
            }
        }

        var sounds = GetDict(msg, "sounds");
        if (sounds != null)
        {
            bool soundsChanged = sounds.Count != _soundPaths.Count;
            if (!soundsChanged)
            {
                foreach (var kv in sounds)
                {
                    string nextPath = kv.Value != null ? kv.Value.ToString() : "";
                    string oldPath;
                    if (!_soundPaths.TryGetValue(kv.Key, out oldPath) || !string.Equals(oldPath, nextPath, StringComparison.OrdinalIgnoreCase))
                    {
                        soundsChanged = true;
                        break;
                    }
                }
            }
            if (soundsChanged)
            {
                _soundPaths.Clear();
                foreach (var kv in sounds)
                {
                    if (kv.Value != null) _soundPaths[kv.Key] = kv.Value.ToString();
                }
                _lastAudioPreloadKey = "";
            }
        }

        var prefs = GetDict(msg, "prefs");
        if (prefs != null)
        {
            _skin = GetStr(prefs, "skin", _skin);
            double nextSize = Math.Max(72, Math.Min(220, GetDbl(prefs, "size", _size)));
            if (Math.Abs(nextSize - _size) > 0.5)
            {
                double oldPadX = GetPadX(_size);
                double oldPadTop = GetPadTop(_size);
                double oldVisLeft = _petWin.Left + oldPadX;
                double oldVisBottom = _petWin.Top + oldPadTop + _size;

                double newPadX = GetPadX(nextSize);
                double newPadTop = GetPadTop(nextSize);
                double padBottom = GetPadBottom();
                double newVisLeft = _flippedLeft ? oldVisLeft : (oldVisLeft + _size - nextSize);
                double newVisTop = oldVisBottom - nextSize;

                _size = nextSize;
                _petImage.Width = _size;
                _petImage.Height = _size;
                _petImage.Margin = new Thickness(newPadX, newPadTop, newPadX, padBottom);
                _petWin.Width = _size + newPadX * 2.0;
                _petWin.Height = _size + newPadTop + padBottom;
                _petWin.Left = newVisLeft - newPadX;
                _petWin.Top = newVisTop - newPadTop;
                ClampPetPosition();
                if (_bubbleStage > 0) PositionAndShowBubble();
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

        string audioKey = _soundSet + "|" + _customAudioPath + "|" + _soundPaths.Count;
        if (audioKey != _lastAudioPreloadKey)
        {
            _lastAudioPreloadKey = audioKey;
            _app.Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(PreloadActiveSounds));
        }

        var snap = GetDict(msg, "snapshot");
        if (snap != null)
        {
            string prevBasePose = _basePose;
            _basePose = GetStr(snap, "pose", "idle");
            _activeData = GetDict(snap, "active");
            _rollingData = GetDict(snap, "rolling");
            _activeWait = GetDict(snap, "activeWait");
            _backgroundThinking = GetDict(snap, "backgroundThinking");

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
                    if (_completionEasterEgg)
                    {
                        _celebrateUntilSec = _animClock.Elapsed.TotalSeconds + 2.6;
                        EnterHighFpsMode(3.0);
                    }
                    if (_completionSound) PlaySoundKey("combo_chime");
                    if (_turnCostBubble) ShowBubble(3, 10000);
                }
            }

            if (_basePose != "idle" || _basePose != prevBasePose)
            {
                EnterHighFpsMode(0.8);
            }

            if (_bubbleStage == 1)
            {
                RenderBubbleContent();
            }
            _isFirstSync = false;
        }

        StepAnimation(_animClock.Elapsed.TotalSeconds);
    }

    // ---- Stdout Emitter (Async queue so UI thread never blocks on pipe I/O) ----
    private void EmitEvent(Dictionary<string, object> payload)
    {
        if (_shuttingDown || payload == null) return;
        lock (_stdoutLock)
        {
            _stdoutQueue.Enqueue(payload);
        }
        _stdoutSignal.Set();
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

$hostObj = New-Object NekoOverlayHost($ParentPid, $MutexName, $SlotIndex, $WindowLabel)
$hostObj.Run()
