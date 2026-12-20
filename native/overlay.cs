// Floating realtime-agent status ball for DSH Desktop.
// Build (C# 5 / .NET Framework 4.0):
//   csc.exe /nologo /target:winexe /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /out:bin\win32-x64\realtime-overlay.exe overlay.cs

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class NativeMethods {
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const int WS_EX_LAYERED = 0x00080000;
  public const int WS_EX_NOACTIVATE = 0x08000000;
  public const int ULW_ALPHA = 0x00000002;
  public const byte AC_SRC_OVER = 0x00;
  public const byte AC_SRC_ALPHA = 0x01;

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int x; public int y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct SIZE { public int cx; public int cy; }

  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  public struct BLENDFUNCTION {
    public byte BlendOp;
    public byte BlendFlags;
    public byte SourceConstantAlpha;
    public byte AlphaFormat;
  }

  [DllImport("user32.dll")] public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();

  public const int WH_KEYBOARD_LL = 13;
  public const int LLKHF_INJECTED = 0x00000010;

  [StructLayout(LayoutKind.Sequential)]
  public struct KBDLLHOOKSTRUCT {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)] public static extern IntPtr GetModuleHandle(string lpModuleName);
}

class OverlayInputBox : TextBox {
  public bool Composing = false;
  const int WM_IME_STARTCOMPOSITION = 0x010D;
  const int WM_IME_ENDCOMPOSITION = 0x010E;

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_IME_STARTCOMPOSITION) Composing = true;
    else if (m.Msg == WM_IME_ENDCOMPOSITION) Composing = false;
    base.WndProc(ref m);
  }
}

class LogEntry {
  public string T = "";
  public string Kind = "system";
  public string Text = "";
}

class OverlayState {
  public bool Connected = false;
  public string State = "offline";
  public string Label = "未连接";
  public string Detail = "等待 DSH 启动";
  public bool Active = false;
  public bool Streaming = false;
  public string Goal = "";
  public string VoiceText = "";
  public bool VoiceSpeaking = false;
  public bool VoiceReady = false;
  public bool VoiceEnabled = false;
  public int Turns = 0;
  public int Actions = 0;
  public int Succeeded = 0;
  public int Failed = 0;
  public long UpdatedAt = 0;
  public long HostPid = 0;
  public Color Color {
    get {
      if (!Connected) return Color.FromArgb(163, 181, 205);
      if (State == "paused") return Color.FromArgb(255, 198, 91);
      if (State == "listening" || State == "watching") return Color.FromArgb(79, 225, 184);
      return Ui.Accent;
    }
  }

  public List<LogEntry> Logs = new List<LogEntry>();
}

static class StatusParser {
  static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer();

  public static bool TryParse(string json, out OverlayState state) {
    state = new OverlayState();
    try {
      Dictionary<string, object> d = Serializer.Deserialize<Dictionary<string, object>>(json);
      if (d == null) return false;
      state.Connected = true;
      state.State = GetString(d, "state", "stopped");
      state.Label = GetString(d, "label", "未开启");
      state.Detail = GetString(d, "detail", "");
      state.Active = GetBool(d, "active", false);
      state.Streaming = GetBool(d, "streaming", false);
      state.Goal = GetString(d, "goal", "");
      state.VoiceText = GetString(d, "voiceText", "");
      state.VoiceSpeaking = GetBool(d, "voiceSpeaking", false);
      state.VoiceReady = GetBool(d, "voiceReady", false);
      state.VoiceEnabled = GetBool(d, "voiceEnabled", false);
      state.Turns = GetInt(d, "turns", 0);
      state.Actions = GetInt(d, "actions", 0);
      state.Succeeded = GetInt(d, "succeeded", 0);
      state.Failed = GetInt(d, "failed", 0);
      state.UpdatedAt = GetLong(d, "updatedAt", 0);
      state.HostPid = GetLong(d, "hostPid", 0);
      object logsObj;
      if (d.TryGetValue("logs", out logsObj) && logsObj is IEnumerable && !(logsObj is string)) {
        foreach (object item in (IEnumerable)logsObj) {
          Dictionary<string, object> ld = item as Dictionary<string, object>;
          if (ld == null) continue;
          LogEntry entry = new LogEntry();
          entry.T = GetString(ld, "t", "");
          entry.Kind = GetString(ld, "kind", "system");
          entry.Text = GetString(ld, "text", "");
          state.Logs.Add(entry);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  static string GetString(Dictionary<string, object> d, string key, string fallback) {
    object v;
    if (!d.TryGetValue(key, out v) || v == null) return fallback;
    return v as string ?? fallback;
  }

  static bool GetBool(Dictionary<string, object> d, string key, bool fallback) {
    object v;
    if (!d.TryGetValue(key, out v) || v == null) return fallback;
    if (v is bool) return (bool)v;
    return fallback;
  }

  static long GetLong(Dictionary<string, object> d, string key, long fallback) {
    object v;
    if (!d.TryGetValue(key, out v) || v == null) return fallback;
    try { return Convert.ToInt64(v, CultureInfo.InvariantCulture); } catch { return fallback; }
  }

  static int GetInt(Dictionary<string, object> d, string key, int fallback) {
    object v;
    if (!d.TryGetValue(key, out v) || v == null) return fallback;
    try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch { return fallback; }
  }
}

class LayeredForm : Form {

  public LayeredForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    DoubleBuffered = true;
    SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
  }

  protected override bool ShowWithoutActivation {
    get { return true; }
  }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= NativeMethods.WS_EX_LAYERED | NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE;
      return cp;
    }
  }

  protected void ApplyBitmap(Bitmap bmp, int x, int y) {
    IntPtr screenDc = NativeMethods.GetDC(IntPtr.Zero);
    IntPtr memDc = NativeMethods.CreateCompatibleDC(screenDc);
    IntPtr hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
    IntPtr old = NativeMethods.SelectObject(memDc, hBitmap);
    NativeMethods.SIZE size = new NativeMethods.SIZE();
    size.cx = bmp.Width;
    size.cy = bmp.Height;
    NativeMethods.POINT src = new NativeMethods.POINT();
    src.x = 0;
    src.y = 0;
    NativeMethods.POINT dst = new NativeMethods.POINT();
    dst.x = x;
    dst.y = y;
    NativeMethods.BLENDFUNCTION blend = new NativeMethods.BLENDFUNCTION();
    blend.BlendOp = NativeMethods.AC_SRC_OVER;
    blend.BlendFlags = 0;
    blend.SourceConstantAlpha = 255;
    blend.AlphaFormat = NativeMethods.AC_SRC_ALPHA;
    NativeMethods.UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, NativeMethods.ULW_ALPHA);
    NativeMethods.SelectObject(memDc, old);
    NativeMethods.DeleteObject(hBitmap);
    NativeMethods.DeleteDC(memDc);
    NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
  }
}

static class DrawUtil {
  public static GraphicsPath RoundRect(RectangleF rect, float radius) {
    GraphicsPath path = new GraphicsPath();
    float d = radius * 2f;
    if (d <= 0.1f) {
      path.AddRectangle(rect);
      return path;
    }
    if (d > rect.Width) d = rect.Width;
    if (d > rect.Height) d = rect.Height;
    path.AddArc(rect.X, rect.Y, d, d, 180, 90);
    path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
    path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
    path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }

  public static void FillRounded(Graphics g, Brush brush, RectangleF rect, float radius) {
    using (GraphicsPath path = RoundRect(rect, radius)) {
      g.FillPath(brush, path);
    }
  }

  public static void DrawRounded(Graphics g, Pen pen, RectangleF rect, float radius) {
    using (GraphicsPath path = RoundRect(rect, radius)) {
      g.DrawPath(pen, path);
    }
  }
}

// Use the same logical pixels for the ball, editor and status card.
static class Ui {
  // Defer reading system DPI until Main has enabled DPI awareness.
  public static readonly float Scale;
  static Ui() { Scale = GetScale(); }
  public static readonly Color Surface = Color.FromArgb(19, 28, 46);
  public static readonly Color Text = Color.FromArgb(242, 246, 255);
  public static readonly Color Muted = Color.FromArgb(163, 181, 205);
  public static readonly Color Accent = Color.FromArgb(116, 181, 255);

  static float GetScale() {
    try { return Math.Max(1f, NativeMethods.GetDpiForSystem() / 96f); }
    catch (EntryPointNotFoundException) {
      using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) return Math.Max(1f, g.DpiX / 96f);
    }
  }

  public static int Px(int n) { return (int)Math.Round(n * Scale); }

  public static Font Font(int size, bool bold) {
    return new Font("Microsoft YaHei UI", Px(size), bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
  }

  public static Point Clamp(Rectangle area, Point origin, Size size) {
    return new Point(Math.Max(area.Left, Math.Min(area.Right - size.Width, origin.X)),
      Math.Max(area.Top, Math.Min(area.Bottom - size.Height, origin.Y)));
  }

  public static Rectangle Area(Rectangle ball) {
    return Screen.FromRectangle(ball).WorkingArea;
  }
}

class OverlayButton : Button {
  public string IconGlyph;
  bool hot, down;

  public OverlayButton(string text, string icon) {
    IconGlyph = icon;
    Text = text;
    Cursor = Cursors.Hand;
    Font = Ui.Font(icon == "" ? 12 : 14, false);
    FlatStyle = FlatStyle.Flat;
    FlatAppearance.BorderSize = 0;
    SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
  }

  protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hot = true; Invalidate(); }
  protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hot = down = false; Invalidate(); }
  protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); down = true; Invalidate(); }
  protected override void OnMouseUp(MouseEventArgs e) { down = false; Invalidate(); base.OnMouseUp(e); }

  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    if (Enabled && (hot || down || (Focused && ShowFocusCues))) {
      using (Brush b = new SolidBrush(down ? Color.FromArgb(39, 63, 105) : Color.FromArgb(41, 57, 84)))
        DrawUtil.FillRounded(g, b, ClientRectangle, Ui.Px(8));
    }
    TextFormatFlags flags = TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.SingleLine;
    if (IconGlyph.Length == 0) {
      TextRenderer.DrawText(g, Text, Font, ClientRectangle, Ui.Accent, flags | TextFormatFlags.HorizontalCenter);
      return;
    }
    using (Font glyph = new Font("Segoe MDL2 Assets", Ui.Px(16), GraphicsUnit.Pixel)) {
      TextRenderer.DrawText(g, IconGlyph, glyph, new Rectangle(0, 0, Ui.Px(44), Height), Enabled ? Ui.Accent : Ui.Muted, flags | TextFormatFlags.HorizontalCenter);
    }
    TextRenderer.DrawText(g, Text, Font, new Rectangle(Ui.Px(44), 0, Width - Ui.Px(44), Height), Enabled ? Ui.Text : Ui.Muted, flags);
  }
}

class SurfaceForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }

  protected SurfaceForm() {
    AutoScaleMode = AutoScaleMode.None;
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    BackColor = Ui.Surface;
    DoubleBuffered = true;
  }

  protected override void OnResize(EventArgs e) {
    base.OnResize(e);
    if (Width <= 0 || Height <= 0) return;
    using (GraphicsPath path = DrawUtil.RoundRect(ClientRectangle, Ui.Px(15))) Region = new Region(path);
    Invalidate();
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
    using (Pen pen = new Pen(ContainsFocus ? Ui.Accent : Color.FromArgb(62, 82, 111), Ui.Scale)) {
      DrawUtil.DrawRounded(e.Graphics, pen, new RectangleF(.6f, .6f, Width - 1.2f, Height - 1.2f), Ui.Px(15));
    }
  }
}

// A user-opened menu has its own lifetime. Cursor travel and status refreshes never dismiss it.
class OverlayMenu : SurfaceForm {
  public readonly OverlayButton Toggle = new OverlayButton("启动会话", "\uE768");
  public readonly OverlayButton Editor = new OverlayButton("显示输入框", "\uE765");
  public readonly OverlayButton Docking = new OverlayButton("自动贴边收起", "\uE718");
  public readonly OverlayButton Exit = new OverlayButton("退出悬浮球", "\uE8BB");

  protected override bool ShowWithoutActivation { get { return false; } }

  public OverlayMenu() {
    Text = "悬浮球菜单";
    Size = new Size(Ui.Px(192), Ui.Px(176));
    Control[] items = new Control[] { Toggle, Editor, Docking, Exit };
    for (int i = 0; i < items.Length; i++) {
      items[i].SetBounds(Ui.Px(6), Ui.Px(6 + i * 39 + (i == 3 ? 8 : 0)), Width - Ui.Px(12), Ui.Px(39));
      items[i].TabIndex = i;
      Controls.Add(items[i]);
    }
    Deactivate += delegate {
      if (Control.MouseButtons != MouseButtons.None && !Bounds.Contains(Cursor.Position)) Hide();
    };
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    using (Pen p = new Pen(Color.FromArgb(53, 68, 90)))
      e.Graphics.DrawLine(p, Ui.Px(14), Ui.Px(127), Width - Ui.Px(14), Ui.Px(127));
  }

  protected override bool ProcessCmdKey(ref Message msg, Keys keyData) {
    if (keyData == Keys.Escape || keyData == (Keys.Alt | Keys.F4)) { Hide(); return true; }
    if (keyData == Keys.Down || keyData == Keys.Up) {
      SelectNextControl(ActiveControl, keyData == Keys.Down, true, true, true);
      return true;
    }
    return base.ProcessCmdKey(ref msg, keyData);
  }

  public void Open(Rectangle ball, Rectangle editor) {
    Rectangle area = Ui.Area(ball);
    Rectangle anchor = editor.IsEmpty ? ball : Rectangle.Union(ball, editor);
    int x = ball.Left - area.Left > area.Right - ball.Right ? ball.Right - Width : ball.Left;
    int y = area.Bottom - anchor.Bottom >= Height + Ui.Px(4) ? anchor.Bottom + Ui.Px(4) : anchor.Top - Height - Ui.Px(4);
    Location = Ui.Clamp(area, new Point(x, y), Size);
    Show();
    Activate();
  }
}

class BallForm : LayeredForm {
  readonly string statusPath, commandPath, posPath;
  readonly long hostPid;
  readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
  readonly PanelForm panel;
  readonly InputForm inputForm;
  OverlayState state = new OverlayState();
  double phase;
  long lastStatusCheck, lastHostCheck, lastStatusFileWrite;
  bool pressed, dragging, overBall, tabPressed;
  bool inputShown = true;
  Point dragStartCursor, dragStartLocation;
  long hoverStart, hideAfter, feedbackUntil, commandAt;
  bool autoDock = true, leftEdge, foldRendered;
  long foldAfter, snapStart;
  int snapFrom, snapTo;
  float fold;
  readonly OverlayMenu menu = new OverlayMenu();
  string feedback = "", pending = "";

  public BallForm(string statusPath, string commandPath, string posPath, long hostPid, PanelForm panel, InputForm input) {
    this.statusPath = statusPath;
    this.commandPath = commandPath;
    this.posPath = posPath;
    this.hostPid = hostPid;
    this.panel = panel;
    inputForm = input;
    inputForm.Collapse = delegate {
      inputShown = false;
      inputForm.Hide();
      SavePosition();
      RefreshPanel();
    };
    Size = new Size(Ui.Px(62), Ui.Px(62));
    MaximumSize = Size;
    Cursor = Cursors.Hand;
    LoadPosition();
    SnapToEdge(false);
    panel.Logs.Click += delegate { panel.Expanded = !panel.Expanded; RefreshPanel(); };
    menu.Toggle.Click += delegate { menu.Hide(); ToggleSession(); };
    menu.Editor.Click += delegate {
      menu.Hide();
      if (inputShown) { inputForm.Collapse(); return; }
      inputShown = true;
      ShowEditor();
      inputForm.FocusBox();
      SavePosition();
    };
    menu.Docking.Click += delegate {
      menu.Hide();
      autoDock = !autoDock;
      SnapToEdge(true);
      SavePosition();
    };
    menu.Exit.Click += delegate { menu.Hide(); if (WriteCommand("exit_overlay")) Close(); };
    menu.VisibleChanged += delegate { foldAfter = NowMs() + 1650; };
    timer.Interval = 45;
    timer.Tick += delegate { OnTick(); };
  }

  protected override void OnLoad(EventArgs e) {
    base.OnLoad(e);
    CheckStatus(NowMs());
    foldAfter = NowMs() + 2300;
    ShowEditor();
    RenderBall();
    timer.Start();
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    timer.Dispose();
    menu.Dispose();
    panel.Close();
    inputForm.Close();
    base.OnFormClosed(e);
  }

  void LoadPosition() {
    Rectangle primary = Screen.PrimaryScreen.WorkingArea;
    Location = new Point(primary.Right - Width - Ui.Px(24), primary.Top + Math.Min(Ui.Px(220), primary.Height / 3));
    try {
      if (!File.Exists(posPath)) return;
      string[] parts = File.ReadAllText(posPath).Trim().Split(',');
      int x, y;
      if (parts.Length >= 2 && int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y)) {
        Point origin = new Point(x, y);
        Location = Ui.Clamp(Ui.Area(new Rectangle(origin, Size)), origin, Size);
        inputShown = parts.Length < 3 || parts[2] != "hidden";
        autoDock = parts.Length < 4 || parts[3] != "free";
      }
    } catch (IOException) { /* Use the default position if the preference file is busy. */ }
      catch (UnauthorizedAccessException) { /* Preferences are optional. */ }
  }

  void SavePosition() {
    try {
      File.WriteAllText(posPath, String.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}", Left, Top, inputShown ? "shown" : "hidden", autoDock ? "dock" : "free"));
    } catch (IOException) { /* Keep the new layout for this session. */ }
      catch (UnauthorizedAccessException) { /* Preferences are optional. */ }
  }

  static long NowMs() {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
  }

  void OnTick() {
    long now = NowMs();
    phase += timer.Interval;
    if (now - lastStatusCheck >= 150) {
      lastStatusCheck = now;
      CheckStatus(now);
    }
    if (now - lastHostCheck >= 1500) {
      lastHostCheck = now;
      if (hostPid > 0) {
        try {
          using (Process proc = Process.GetProcessById((int)hostPid)) {
            if (proc.HasExited) { Close(); return; }
          }
        } catch (ArgumentException) { Close(); return; }
      }
      // A monitor may have been disconnected while the overlay was running.
      Rectangle area = Ui.Area(Bounds);
      Point origin = Ui.Clamp(area, Location, Size);
      int edge = leftEdge ? area.Left : area.Right - Width;
      if (!pressed && snapStart == 0 && (Location != origin || (autoDock && Left != edge))) {
        Location = origin;
        SnapToEdge(false);
        inputForm.UpdatePosition(Bounds);
        RefreshPanel();
      }
    }
    if (pending.Length > 0 && now - commandAt > 3500) {
      pending = "";
      Notify("会话状态未更新，请检查 DSH 后重试");
    }
    if (feedback.Length > 0 && now >= feedbackUntil) {
      feedback = "";
      RefreshPanel();
    }
    UpdateHover(now);
    int interval = snapStart > 0 || (fold > 0 && fold < 1) ? 15 : fold >= 1 ? 60 : 40;
    if (timer.Interval != interval) timer.Interval = interval;
    if (fold < 1 || !foldRendered) RenderBall();
  }

  void CheckStatus(long now) {
    try {
      long stamp = File.GetLastWriteTimeUtc(statusPath).Ticks;
      bool stale = state.Connected && state.UpdatedAt > 0 && now - state.UpdatedAt > 8000;
      if (stamp == lastStatusFileWrite && !stale) return;
      OverlayState parsed = new OverlayState();
      if (File.Exists(statusPath)) {
        using (FileStream fs = new FileStream(statusPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader reader = new StreamReader(fs, Encoding.UTF8)) {
          if (!StatusParser.TryParse(reader.ReadToEnd(), out parsed)) return;
        }
        if (parsed.UpdatedAt > 0 && now - parsed.UpdatedAt > 8000) {
          parsed = new OverlayState();
          parsed.Detail = "DSH 状态已过期，请检查桌面端";
        }
      }
      lastStatusFileWrite = stamp;
      if (pending.Length > 0 && (!parsed.Connected || parsed.State == "starting" ||
          (pending == "start" && (parsed.Active || parsed.Detail != state.Detail)) ||
          (pending == "pause" && parsed.State == "paused") ||
          (pending == "resume" && parsed.State != "paused"))) {
        pending = "";
      }
      state = parsed;
      foldRendered = false;
      if (menu.Visible) UpdateMenu();
      RefreshPanel();
    } catch (IOException) { /* Retry after the host replaces the status file. */ }
      catch (UnauthorizedAccessException) { /* Retry at the next poll. */ }
  }

  void SnapToEdge(bool animate) {
    Rectangle area = Ui.Area(Bounds);
    leftEdge = Left - area.Left <= area.Right - Right;
    snapTo = leftEdge ? area.Left : area.Right - Width;
    snapFrom = Left;
    snapStart = 0;
    if (!autoDock) return;
    if (animate && snapTo != Left) {
      snapStart = NowMs();
      inputForm.Hide();
      panel.Hide();
    } else Left = snapTo;
  }

  void ShowEditor() {
    if (!inputShown || inputForm.Visible) return;
    inputForm.UpdatePosition(Bounds);
    inputForm.Show();
    inputForm.UpdatePosition(Bounds);
  }

  void UpdateHover(long now) {
    if (dragging) return;
    if (snapStart > 0) {
      double t = Math.Min(1, (now - snapStart) / 190.0);
      Left = snapTo + (int)Math.Round((snapFrom - snapTo) * Math.Pow(1 - t, 3));
      if (t < 1) return;
      snapStart = 0;
      SavePosition();
    }
    Point cursor = Cursor.Position;
    // A folded ball occupies just the visible edge tab, even between two monitors.
    Rectangle target = Bounds;
    if (fold >= 1) {
      target.Width = Ui.Px(26);
      if (!leftEdge) target.X = Right - target.Width;
      target.Inflate(0, -Ui.Px(6));
    }
    overBall = target.Contains(cursor);
    bool overEditor = inputForm.Visible && inputForm.Bounds.Contains(cursor);
    bool overPanel = panel.Visible && panel.Bounds.Contains(cursor);
    bool usingOverlay = overBall || overEditor || overPanel || pressed || inputForm.ContainsFocus || menu.Visible;
    if (usingOverlay) foldAfter = now + 1650;
    bool tuck = autoDock && now > Math.Max(foldAfter, feedbackUntil);
    if (tuck || fold > 0) {
      fold = Math.Max(0f, Math.Min(1f, fold + (tuck ? .125f : -.2f)));
      if (fold > 0) {
        if (inputForm.Visible) inputForm.Hide();
        if (panel.Visible) HidePanel();
        hoverStart = 0;
        return;
      }
    }
    ShowEditor();
    if (menu.Visible) {
      // Focus can change under automation. Only a deliberate outside press dismisses the menu.
      if (Control.MouseButtons != MouseButtons.None && !menu.Bounds.Contains(cursor)) menu.Hide();
      return;
    }
    if (!overBall) hoverStart = 0;
    else if (hoverStart == 0) hoverStart = now;
    if (!panel.Visible && overBall && !pressed && !inputForm.ContainsFocus && now - hoverStart >= 180) ShowPanel();
    if (!panel.Visible) return;
    if (overBall || overEditor || overPanel || Control.MouseButtons != MouseButtons.None) hideAfter = now + 480;
    if (now >= Math.Max(hideAfter, feedbackUntil)) HidePanel();
  }

  void ShowPanel() {
    if (menu.Visible || dragging || snapStart > 0 || fold > 0) return;
    hideAfter = NowMs() + 480;
    RefreshPanel(true);
    if (!panel.Visible) panel.Show();
  }

  void RefreshPanel(bool opening = false) {
    if (!opening && !panel.Visible) return;
    panel.UpdatePanel(state, Bounds, inputShown ? inputForm.Bounds : Rectangle.Empty, pending.Length > 0 ? ActionLabel() : feedback);
  }

  void HidePanel() {
    panel.Hide();
    panel.Expanded = false;
    hoverStart = 0;
  }

  void ShowContextMenu() {
    HidePanel();
    UpdateMenu();
    menu.Open(Bounds, inputShown ? inputForm.Bounds : Rectangle.Empty);
  }

  void UpdateMenu() {
    menu.Toggle.Text = ActionLabel();
    menu.Toggle.IconGlyph = state.Active && state.State != "paused" ? "\uE769" : "\uE768";
    menu.Toggle.Enabled = CanToggle();
    menu.Editor.Text = inputShown ? "隐藏输入框" : "显示输入框";
    menu.Docking.Text = autoDock ? "取消自动贴边" : "自动贴边收起";
  }

  void Notify(string message) {
    feedback = message;
    feedbackUntil = NowMs() + 3000;
    ShowPanel();
  }

  bool CanToggle() {
    return state.Connected && state.State != "starting" && pending.Length == 0;
  }

  string ActionLabel() {
    if (!state.Connected) return "等待连接";
    if (state.State == "starting" || pending == "start") return "启动中…";
    if (pending == "pause") return "暂停中…";
    if (pending == "resume") return "恢复中…";
    return !state.Active ? "启动会话" : state.State == "paused" ? "继续会话" : "暂停会话";
  }

  void ToggleSession() {
    long now = NowMs();
    if (!CanToggle() || now - commandAt < SystemInformation.DoubleClickTime) { ShowPanel(); return; }
    string action = !state.Active ? "start" : state.State == "paused" ? "resume" : "pause";
    if (!WriteCommand(action)) return;
    commandAt = now;
    pending = action;
    feedback = "";
    feedbackUntil = now + 1300;
    ShowPanel();
  }

  void RenderBall() {
    foldRendered = fold >= 1;
    bool paused = state.State == "paused";
    bool busy = pending.Length > 0 || state.State == "starting";
    bool running = state.Connected && state.Active && !paused;
    bool thinking = state.State == "acting" || state.State == "thinking";
    bool hot = overBall && !dragging;
    Color accent = state.Color;
    Color top = !state.Connected ? Color.FromArgb(100, 116, 139) :
      paused ? Color.FromArgb(78, 83, 116) : Color.FromArgb(53, 185, 255);
    Color bottom = !state.Connected || paused ? Ui.Surface : Color.FromArgb(67, 63, 226);
    using (Bitmap bmp = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.ScaleTransform(Width / 68f, Height / 68f);
        if (fold > 0) {
          // Clip the slide to this window instead of placing a hit target on the adjacent display.
          float inset = fold * 39;
          g.TranslateTransform(leftEdge ? -inset : inset, 0);
        }
        g.TranslateTransform(34, 34);
        float zoom = pressed && !dragging ? .93f : hot && fold == 0 ? 1.04f : 1f;
        g.ScaleTransform(zoom, zoom);
        g.TranslateTransform(-34, -34);
        for (int i = 1; i <= 5; i++) {
          using (Brush shadow = new SolidBrush(Color.FromArgb(14, 15, 35, 72)))
            g.FillEllipse(shadow, 6 - i, 8 - i, 56 + 2 * i, 56 + 2 * i);
        }
        RectangleF body = new RectangleF(6, 6, 56, 56);
        using (Brush fill = new LinearGradientBrush(body, top, bottom, 65f)) g.FillEllipse(fill, body);
        using (Pen rim = new Pen(Color.FromArgb(170, Color.White), 1.6f)) g.DrawEllipse(rim, body);
        if (fold > .5f) {
          float x = leftEdge ? 49 : 19;
          Color grip = running ? Color.FromArgb(145, 255, 219) : paused ? accent : Color.White;
          using (Pen line = new Pen(grip, 3f)) {
            line.StartCap = line.EndCap = LineCap.Round;
            g.DrawLine(line, x, 26, x, 42);
          }
        } else {
          if (busy || (running && thinking)) {
            using (Pen arc = new Pen(Color.White, 2.6f)) {
              arc.StartCap = arc.EndCap = LineCap.Round;
              g.DrawArc(arc, 9, 9, 50, 50, (float)(phase * .32 % 360), 105);
            }
          }
          if (!state.Connected) {
            using (Pen line = new Pen(Ui.Text, 3f)) g.DrawLine(line, 25, 34, 43, 34);
          } else if (busy || (running && thinking && !hot && !state.VoiceSpeaking)) {
            for (int i = 0; i < 3; i++) {
              float y = 31.5f - (float)Math.Sin(phase * .012 - i) * 2;
              g.FillEllipse(Brushes.White, 23.5f + i * 8, y, 5, 5);
            }
          } else if (!running) {
            using (Brush b = new SolidBrush(paused ? accent : Color.White))
              g.FillPolygon(b, new Point[] { new Point(28, 23), new Point(45, 34), new Point(28, 45) });
          } else if (hot) {
            DrawUtil.FillRounded(g, Brushes.White, new RectangleF(25, 23, 6, 22), 3);
            DrawUtil.FillRounded(g, Brushes.White, new RectangleF(37, 23, 6, 22), 3);
          } else {
            for (int i = 0; i < 5; i++) {
              float wave = (float)Math.Sin(phase * (state.VoiceSpeaking ? .021 : .006) + i * 1.2);
              float h = 24 - 8 * Math.Abs(i - 2) + (state.VoiceSpeaking ? 6 : 2) * wave;
              DrawUtil.FillRounded(g, Brushes.White, new RectangleF(20 + i * 6, 34 - h / 2, 4, h), 2);
            }
          }
          if (paused || running) {
            g.FillEllipse(Brushes.White, 45, 45, 17, 17);
            using (Brush dot = new SolidBrush(paused ? accent : Color.FromArgb(23, 197, 146)))
              g.FillEllipse(dot, 47, 47, 13, 13);
          }
        }
      }
      ApplyBitmap(bmp, Left, Top);
    }
  }

  protected override void OnMouseDown(MouseEventArgs e) {
    base.OnMouseDown(e);
    if (menu.Visible) { menu.Hide(); return; }
    if (snapStart > 0) return;
    tabPressed = fold > 0;
    fold = 0;
    foldAfter = NowMs() + 1650;
    ShowEditor();
    if (e.Button != MouseButtons.Left) return;
    pressed = true;
    dragStartCursor = Cursor.Position;
    dragStartLocation = Location;
    Capture = true;
  }

  protected override void OnMouseMove(MouseEventArgs e) {
    base.OnMouseMove(e);
    if (!pressed) return;
    Point cursor = Cursor.Position;
    int dx = cursor.X - dragStartCursor.X;
    int dy = cursor.Y - dragStartCursor.Y;
    if (!dragging) {
      if (Math.Abs(dx) < Ui.Px(5) && Math.Abs(dy) < Ui.Px(5)) return;
      dragging = true;
      Cursor = Cursors.SizeAll;
      HidePanel();
    }
    Location = Ui.Clamp(Screen.FromPoint(cursor).WorkingArea, new Point(dragStartLocation.X + dx, dragStartLocation.Y + dy), Size);
    if (inputShown) inputForm.UpdatePosition(Bounds);
  }

  void EndDrag() {
    pressed = false;
    if (dragging) {
      dragging = false;
      Cursor = Cursors.Hand;
      foldAfter = NowMs() + 1650;
      SnapToEdge(true);
      if (snapStart == 0) SavePosition();
    }
    Capture = false;
  }

  protected override void OnMouseCaptureChanged(EventArgs e) {
    base.OnMouseCaptureChanged(e);
    if (!Capture && pressed) EndDrag();
  }

  protected override void OnMouseUp(MouseEventArgs e) {
    base.OnMouseUp(e);
    if (e.Button == MouseButtons.Right && !pressed && snapStart == 0) { ShowContextMenu(); return; }
    if (e.Button != MouseButtons.Left || !pressed) return;
    bool click = !dragging && ClientRectangle.Contains(e.Location);
    EndDrag();
    if (click && !tabPressed) ToggleSession();
  }

  bool WriteCommand(string action) {
    try {
      string tmp = commandPath + ".tmp";
      string json = "{\"action\":\"" + action + "\",\"t\":" + NowMs().ToString(CultureInfo.InvariantCulture) + "}";
      File.WriteAllText(tmp, json, new UTF8Encoding(false));
      if (File.Exists(commandPath)) File.Delete(commandPath);
      File.Move(tmp, commandPath);
      return true;
    } catch (IOException) { Notify("操作未送达，请稍后重试"); }
      catch (UnauthorizedAccessException) { Notify("无法写入控制文件，请检查权限"); }
    return false;
  }
}

class InputForm : SurfaceForm {
  readonly string inputPath;
  readonly OverlayInputBox box = new OverlayInputBox();
  IntPtr keyboardHook = IntPtr.Zero;
  NativeMethods.LowLevelKeyboardProc keyboardProc;
  long lastInjectedKeyMs = 0;
  long lastChangeMs = 0;
  long pendingSinceMs = 0;
  readonly Label hint = new Label();
  readonly Label keyHint = new Label();
  readonly System.Windows.Forms.Timer debounce = new System.Windows.Forms.Timer();
  long seq = 0;
  bool suppress = false;

  static long NowTickMs() {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    InstallKeyboardHook();
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    debounce.Dispose();
    if (keyboardHook != IntPtr.Zero) {
      try { NativeMethods.UnhookWindowsHookEx(keyboardHook); } catch { }
      keyboardHook = IntPtr.Zero;
    }
    base.OnFormClosed(e);
  }

  void InstallKeyboardHook() {
    if (keyboardHook != IntPtr.Zero) return;
    try {
      keyboardProc = new NativeMethods.LowLevelKeyboardProc(KeyboardHookProc);
      IntPtr hMod = NativeMethods.GetModuleHandle(null);
      keyboardHook = NativeMethods.SetWindowsHookEx(NativeMethods.WH_KEYBOARD_LL, keyboardProc, hMod, 0);
    } catch {
      keyboardHook = IntPtr.Zero;
    }
  }

  // Swallow agent-injected keystrokes aimed at the floating input box so they can never become user input.
  IntPtr KeyboardHookProc(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      try {
        NativeMethods.KBDLLHOOKSTRUCT kb = (NativeMethods.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(NativeMethods.KBDLLHOOKSTRUCT));
        bool injected = (kb.flags & NativeMethods.LLKHF_INJECTED) != 0;
        if (injected && box.Focused && NativeMethods.GetForegroundWindow() == Handle) {
          lastInjectedKeyMs = NowTickMs();
          return (IntPtr)1;
        }
      } catch { }
    }
    return NativeMethods.CallNextHookEx(keyboardHook, nCode, wParam, lParam);
  }

  public Action Collapse;
  protected override bool ProcessCmdKey(ref Message msg, Keys keyData) {
    if (keyData == (Keys.Alt | Keys.F4)) { Collapse(); return true; }
    return base.ProcessCmdKey(ref msg, keyData);
  }

  public InputForm(string inputPath) {
    this.inputPath = inputPath;
    Text = "实时指令";
    Size = new Size(Ui.Px(314), Ui.Px(46));
    box.BorderStyle = BorderStyle.None;
    box.BackColor = BackColor;
    box.ForeColor = Ui.Text;
    box.Font = Ui.Font(15, false);
    box.MaxLength = 1024;
    box.AccessibleName = "指令，回车发送";

    hint.Text = "输入指令，回车发送";
    hint.Font = Ui.Font(14, false);
    hint.ForeColor = Ui.Muted;
    hint.TextAlign = ContentAlignment.MiddleLeft;
    hint.Cursor = Cursors.IBeam;
    keyHint.Text = "\uE765";
    keyHint.Font = new Font("Segoe MDL2 Assets", Ui.Px(16), GraphicsUnit.Pixel);
    keyHint.ForeColor = Ui.Accent;
    keyHint.TextAlign = ContentAlignment.MiddleCenter;
    keyHint.Cursor = Cursors.IBeam;
    Controls.AddRange(new Control[] { box, hint, keyHint });
    hint.BringToFront();
    Click += delegate { box.Focus(); };
    keyHint.Click += delegate { box.Focus(); };
    hint.Click += delegate { box.Focus(); };
    box.TextChanged += delegate {
      if (suppress) return;
      hint.Visible = box.Text.Length == 0 && !box.Focused;
      if (NowTickMs() - lastInjectedKeyMs <= 500) return;
      long now = NowTickMs();
      if (pendingSinceMs == 0) pendingSinceMs = now;
      lastChangeMs = now;
      debounce.Stop();
      debounce.Start();
    };
    box.Enter += delegate { hint.Visible = false; Invalidate(); };
    box.Leave += delegate { hint.Visible = box.Text.Length == 0; Invalidate(); };
    box.KeyDown += delegate(object sender, KeyEventArgs e) {
      if (NowTickMs() - lastInjectedKeyMs <= 500) {
        e.SuppressKeyPress = true;
        return;
      }
      if (e.KeyCode == Keys.Enter) {
        e.SuppressKeyPress = true;
        debounce.Stop();
        pendingSinceMs = 0;
        string text = box.Text;
        if (text.Trim().Length > 0) WriteInput(text, true);
        suppress = true;
        box.Text = "";
        suppress = false;
        hint.Visible = false;
      } else if (e.KeyCode == Keys.Escape) {
        e.SuppressKeyPress = true;
        debounce.Stop();
        pendingSinceMs = 0;
        suppress = true;
        box.Text = "";
        suppress = false;
        hint.Visible = false;
        WriteInput("", false);
      }
    };
    // Bounded typing throttle: emit after 120ms quiet, and never later than 150ms after the first unsent change.
    debounce.Interval = 60;
    debounce.Tick += delegate {
      if (box.Composing) return;
      long now = NowTickMs();
      if (pendingSinceMs == 0) {
        debounce.Stop();
        return;
      }
      if ((now - lastChangeMs) >= 120 || (now - pendingSinceMs) >= 150) {
        debounce.Stop();
        pendingSinceMs = 0;
        WriteInput(box.Text, false);
      }
    };
  }

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    ActiveControl = null;
    hint.Visible = box.TextLength == 0;
  }

  public void FocusBox() {
    Activate();
    box.Focus();
    box.Select(box.TextLength, 0);
  }

  public void UpdatePosition(Rectangle ball) {
    Rectangle area = Ui.Area(ball);
    int gap = Ui.Px(4);
    int left = ball.Left - area.Left, right = area.Right - ball.Right;
    int room = Math.Max(left, right) - gap;
    bool stack = room < Ui.Px(220);
    int width = Math.Min(Ui.Px(314), stack ? area.Width : room);
    int x = left >= right ? ball.Left - width - gap : ball.Right + gap;
    int y = ball.Top + (ball.Height - Height) / 2;
    if (stack) {
      x = ball.Left + (ball.Width - width) / 2;
      y = area.Bottom - ball.Bottom >= ball.Top - area.Top ? ball.Bottom + gap : ball.Top - Height - gap;
    }
    Size size = new Size(width, Ui.Px(46));
    Bounds = new Rectangle(Ui.Clamp(area, new Point(x, y), size), size);
    keyHint.SetBounds(Ui.Px(4), Ui.Px(6), Ui.Px(38), Height - Ui.Px(12));
    box.SetBounds(keyHint.Right, (Height - box.PreferredHeight) / 2, Math.Max(1, width - keyHint.Right - Ui.Px(14)), box.PreferredHeight);
    hint.Bounds = new Rectangle(box.Left, Ui.Px(6), box.Width, Height - Ui.Px(12));
  }

  void WriteInput(string text, bool final) {
    try {
      seq++;
      long t = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
      string json = "{\"v\":1,\"seq\":" + seq.ToString(CultureInfo.InvariantCulture)
        + ",\"t\":" + t.ToString(CultureInfo.InvariantCulture)
        + ",\"text\":\"" + JsonEscape(text) + "\",\"final\":" + (final ? "true" : "false")
        + ",\"composing\":" + (box.Composing ? "true" : "false")
        + ",\"origin\":\"overlay\"}";
      string tmp = inputPath + ".tmp";
      File.WriteAllText(tmp, json, new UTF8Encoding(false));
      if (File.Exists(inputPath)) File.Delete(inputPath);
      File.Move(tmp, inputPath);
    } catch { }
  }

  static string JsonEscape(string s) {
    StringBuilder sb = new StringBuilder();
    foreach (char c in s) {
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 32) sb.Append("\\u" + ((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.ToString();
  }
}

class PanelForm : SurfaceForm {
  public readonly OverlayButton Logs = new OverlayButton("详情  ∨", "");
  public bool Expanded;
  readonly Font titleFont = Ui.Font(15, true);
  readonly Font detailFont = Ui.Font(14, false);
  readonly Font metaFont = Ui.Font(12, false);
  readonly ToolTip tip = new ToolTip();
  OverlayState state = new OverlayState();
  string feedback = "";
  int mainTop, logTop, rows;
  string tooltip = "";

  // The panel handles its own clicks without taking focus from the active desktop app.
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE;
      return cp;
    }
  }

  public PanelForm() {
    Text = "Realtime Agent";
    Controls.Add(Logs);
  }

  protected override void Dispose(bool disposing) {
    if (disposing) {
      titleFont.Dispose();
      detailFont.Dispose();
      metaFont.Dispose();
      tip.Dispose();
    }
    base.Dispose(disposing);
  }

  public void UpdatePanel(OverlayState current, Rectangle ball, Rectangle editor, string message) {
    state = current;
    feedback = message;
    Rectangle area = Ui.Area(ball);
    Rectangle anchor = editor.IsEmpty ? ball : Rectangle.Union(ball, editor);
    int width = editor.IsEmpty ? Math.Min(area.Width, Ui.Px(314)) : editor.Width;
    int gap = Ui.Px(4);
    int above = anchor.Top - area.Top - gap;
    int below = area.Bottom - anchor.Bottom - gap;
    // Grow away from the ball and keep the disclosure button under the pointer.
    bool down = below >= Ui.Px(330) || below >= above;
    int space = down ? below : above;
    int mainHeight = Ui.Px(77);
    int logHeader = Ui.Px(60);
    int row = Ui.Px(24);
    rows = Math.Min(8, Math.Max(0, (space - mainHeight - logHeader) / row));
    if (rows == 0) Expanded = false;
    int logHeight = Expanded ? logHeader + rows * row : 0;
    int height = mainHeight + logHeight;
    int x = ball.Left - area.Left >= area.Right - ball.Right ? anchor.Right - width : anchor.Left;
    if (!editor.IsEmpty) x = editor.Left;
    int y = down ? anchor.Bottom + gap : anchor.Top - gap - height;
    Size size = new Size(width, height);
    mainTop = down ? 0 : logHeight;
    logTop = down ? mainHeight : 0;
    Bounds = new Rectangle(Ui.Clamp(area, new Point(x, y), size), size);
    Logs.SetBounds(width - Ui.Px(76), mainTop + Ui.Px(7), Ui.Px(68), Ui.Px(29));
    Logs.Visible = rows > 0;
    Logs.Text = Expanded ? "收起  ∧" : "详情  ∨";
    Invalidate();
  }

  void Line(Graphics g, string text, Font font, Color color, int x, int y, int w, int h) {
    TextRenderer.DrawText(g, text, font, new Rectangle(x, y, w, h), color,
      TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine |
      TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    Graphics g = e.Graphics;
    int pad = Ui.Px(16);
    int w = Width - 2 * pad;
    using (Brush b = new SolidBrush(state.Color)) g.FillEllipse(b, pad, mainTop + Ui.Px(19), Ui.Px(8), Ui.Px(8));
    Line(g, state.Label, titleFont, state.Color, pad + Ui.Px(16), mainTop + Ui.Px(8), Ui.Px(66), Ui.Px(28));
    string meta = "Realtime Agent";
    if (state.Active && state.Connected && state.State != "paused") {
      meta = state.VoiceSpeaking ? "正在聆听" : state.VoiceReady ? "语音就绪" : state.Actions + " 个动作";
    }
    Line(g, meta, metaFont, Ui.Muted, pad + Ui.Px(81), mainTop + Ui.Px(9), w - Ui.Px(148), Ui.Px(28));
    string detail = feedback.Length > 0 ? feedback : state.Detail;
    Line(g, detail, detailFont, Ui.Text, pad, mainTop + Ui.Px(39), w, Ui.Px(24));
    if (!Expanded || Height <= Ui.Px(77)) return;
    int split = logTop == 0 ? mainTop : logTop;
    using (Pen line = new Pen(Color.FromArgb(50, 68, 92))) g.DrawLine(line, pad, split, Width - pad, split);
    Line(g, state.Goal.Length > 0 ? "目标  " + state.Goal : "最近记录", detailFont, Ui.Text, pad, logTop + Ui.Px(5), w, Ui.Px(22));
    string stats = state.Turns + " 回合    " + state.Actions + " 个动作    " + state.Succeeded + " 成功    " + state.Failed + " 失败";
    Line(g, stats, metaFont, Ui.Muted, pad, logTop + Ui.Px(27), w, Ui.Px(20));
    if (state.Logs.Count == 0 && rows > 0) Line(g, "暂无记录", metaFont, Ui.Muted, pad, logTop + Ui.Px(49), w, Ui.Px(24));
    for (int i = 0; i < rows && i < state.Logs.Count; i++) {
      LogEntry entry = state.Logs[state.Logs.Count - 1 - i];
      int y = logTop + Ui.Px(49) + i * Ui.Px(24);
      Line(g, entry.T, metaFont, Ui.Muted, pad, y, Ui.Px(61), Ui.Px(24));
      Line(g, KindTag(entry.Kind), metaFont, KindColor(entry.Kind), pad + Ui.Px(62), y, Ui.Px(44), Ui.Px(24));
      Line(g, entry.Text, metaFont, Ui.Text, pad + Ui.Px(106), y, w - Ui.Px(106), Ui.Px(24));
    }
  }

  protected override void OnMouseMove(MouseEventArgs e) {
    base.OnMouseMove(e);
    int offset = e.Y - logTop - Ui.Px(49);
    int index = offset / Ui.Px(24);
    string next = "";
    if (Expanded && offset >= 0 && index < rows && index < state.Logs.Count) next = state.Logs[state.Logs.Count - 1 - index].Text;
    else if (Expanded && offset < 0 && e.Y >= logTop) next = state.Goal;
    else if (e.Y >= mainTop + Ui.Px(38) && e.Y < mainTop + Ui.Px(68) && state.Detail.Length > 18) next = state.Detail;
    if (next == tooltip) return;
    tooltip = next;
    tip.SetToolTip(this, next);
  }

  static string KindTag(string kind) {
    if (kind == "action") return "[动作]";
    if (kind == "voice") return "[语音]";
    if (kind == "model") return "[模型]";
    if (kind == "error") return "[错误]";
    if (kind == "user") return "[用户]";
    return "[系统]";
  }

  static Color KindColor(string kind) {
    if (kind == "action") return Color.FromArgb(96, 165, 250);
    if (kind == "voice") return Color.FromArgb(52, 211, 153);
    if (kind == "model") return Color.FromArgb(167, 139, 250);
    if (kind == "error") return Color.FromArgb(248, 113, 113);
    if (kind == "user") return Color.FromArgb(251, 191, 36);
    return Color.FromArgb(148, 163, 184);
  }
}

static class Program {
  [STAThread]
  static int Main(string[] args) {
    string statusPath = Path.Combine(Path.GetTempPath(), "dsh-realtime-agent-overlay-status.json");
    string commandPath = Path.Combine(Path.GetTempPath(), "dsh-realtime-agent-overlay-command.json");
    string posPath = Path.Combine(Path.GetTempPath(), "dsh-realtime-agent-overlay-pos.txt");
    string inputPath = Path.Combine(Path.GetTempPath(), "dsh-realtime-agent-overlay-input.json");
    string mutexName = "Local\\DshRealtimeAgentOverlay";
    long hostPid = 0;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--status" && i + 1 < args.Length) statusPath = args[++i];
      else if (args[i] == "--command" && i + 1 < args.Length) commandPath = args[++i];
      else if (args[i] == "--pos" && i + 1 < args.Length) posPath = args[++i];
      else if (args[i] == "--input" && i + 1 < args.Length) inputPath = args[++i];
      else if (args[i] == "--mutex" && i + 1 < args.Length) mutexName = args[++i];
      else if (args[i] == "--pid" && i + 1 < args.Length) {
        long.TryParse(args[++i], out hostPid);
      }
    }
    bool createdNew;
    using (Mutex mutex = new Mutex(true, mutexName, out createdNew)) {
      if (!createdNew) return 0;
      try {
        NativeMethods.SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (InputForm input = new InputForm(inputPath))
        using (PanelForm panel = new PanelForm())
        using (BallForm ball = new BallForm(statusPath, commandPath, posPath, hostPid, panel, input)) {
          Application.Run(ball);
        }
        return 0;
      } catch {
        return 1;
      } finally {
        try { mutex.ReleaseMutex(); } catch { }
      }
    }
  }
}
