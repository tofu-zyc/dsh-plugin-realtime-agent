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
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class NativeMethods {
  public const int WS_EX_TRANSPARENT = 0x00000020;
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
  public bool ClickThrough = false;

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

  protected virtual string OverlayClassName {
    get { return "DshRealtimeOverlayPanel"; }
  }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ClassName = OverlayClassName;
      cp.ExStyle |= NativeMethods.WS_EX_LAYERED | NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE;
      if (ClickThrough) cp.ExStyle |= NativeMethods.WS_EX_TRANSPARENT;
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

class BallForm : LayeredForm {
  protected override string OverlayClassName {
    get { return "DshRealtimeOverlayBall"; }
  }
  readonly string statusPath;
  readonly string commandPath;
  readonly string posPath;
  readonly long hostPid;
  readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
  PanelForm panel;
  InputForm inputForm;
  OverlayState state = new OverlayState();
  double phase = 0.0;
  long lastStatusCheck = 0;
  long lastHostCheck = 0;
  long lastStatusFileWrite = 0;
  bool hostGone = false;
  bool pressed = false;
  bool dragging = false;
  Point dragStartCursor;
  Point dragStartLocation;
  bool panelShown = false;

  public BallForm(string statusPath, string commandPath, string posPath, long hostPid) {
    this.statusPath = statusPath;
    this.commandPath = commandPath;
    this.posPath = posPath;
    this.hostPid = hostPid;
    Size = new Size(96, 96);
    Cursor = Cursors.Hand;
    LoadPosition();
    timer.Interval = 45;
    timer.Tick += delegate { OnTick(); };
    timer.Start();
  }

  public void SetPanel(PanelForm p) {
    panel = p;
  }

  public void SetInputForm(InputForm form) {
    inputForm = form;
    if (inputForm != null) inputForm.UpdatePosition(Bounds);
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    timer.Stop();
    if (panel != null && !panel.IsDisposed) {
      try { panel.Close(); } catch { }
    }
    if (inputForm != null && !inputForm.IsDisposed) {
      try { inputForm.Close(); } catch { }
    }
    base.OnFormClosed(e);
  }

  void LoadPosition() {
    bool loaded = false;
    try {
      if (File.Exists(posPath)) {
        string[] parts = File.ReadAllText(posPath).Trim().Split(',');
        if (parts.Length == 2) {
          int x, y;
          if (int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y)) {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            x = Math.Max(area.Left, Math.Min(area.Right - Width, x));
            y = Math.Max(area.Top, Math.Min(area.Bottom - Height, y));
            Location = new Point(x, y);
            loaded = true;
          }
        }
      }
    } catch { }
    if (!loaded) {
      Rectangle area = Screen.PrimaryScreen.WorkingArea;
      int x = area.Right - 124;
      int y = area.Top + Math.Min(220, Math.Max(80, area.Height / 3));
      Location = new Point(x, y);
    }
  }

  void SavePosition() {
    try {
      File.WriteAllText(posPath, Location.X.ToString(CultureInfo.InvariantCulture) + "," + Location.Y.ToString(CultureInfo.InvariantCulture));
    } catch { }
  }

  long NowMs() {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
  }

  void OnTick() {
    long now = NowMs();
    phase += 45.0;
    if (now - lastStatusCheck >= 150) {
      lastStatusCheck = now;
      CheckStatus(now);
    }
    if (now - lastHostCheck >= 1500) {
      lastHostCheck = now;
      CheckHost();
    }
    RenderBall();
    UpdateHover(now);
    if (hostGone) Application.Exit();
  }

  void CheckHost() {
    if (hostPid <= 0) return;
    try {
      Process proc = Process.GetProcessById((int)hostPid);
      if (proc.HasExited) hostGone = true;
    } catch {
      hostGone = true;
    }
  }

  void CheckStatus(long now) {
    if (!File.Exists(statusPath)) {
      if (state.Connected || state.State != "offline") {
        state = new OverlayState();
      }
      return;
    }
    try {
      string json;
      using (FileStream fs = new FileStream(statusPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
        using (StreamReader reader = new StreamReader(fs, Encoding.UTF8)) {
          json = reader.ReadToEnd();
        }
      }
      if (json.Length == 0) return;
      lastStatusFileWrite = File.GetLastWriteTimeUtc(statusPath).Ticks;
      OverlayState parsed;
      if (StatusParser.TryParse(json, out parsed)) {
        if (parsed.UpdatedAt > 0 && now - parsed.UpdatedAt > 8000) {
          parsed.Connected = false;
          parsed.State = "offline";
          parsed.Label = "未连接";
          parsed.Detail = "DSH 状态已过期";
        }
        state = parsed;
      }
    } catch {
      // A concurrent atomic replace can briefly fail; keep the previous state.
    }
  }

  void UpdateHover(long now) {
    if (dragging) {
      HidePanel();
      return;
    }
    Point cursor = Cursor.Position;
    Point center = new Point(Left + Width / 2, Top + Height / 2);
    double dx = cursor.X - center.X;
    double dy = cursor.Y - center.Y;
    bool overBall = (dx * dx + dy * dy) <= 46 * 46;
    bool overPanel = panelShown && panel != null && panel.Visible && panel.Bounds.Contains(cursor);
    if (overBall) {
      if (!panelShown) ShowPanel();
      else if (panel != null) panel.UpdatePanel(state, Bounds);
    } else if (overPanel) {
      if (panel != null) panel.UpdatePanel(state, Bounds);
    } else if (panelShown) {
      HidePanel();
    }
  }

  void ShowPanel() {
    if (panel == null || state == null) return;
    panelShown = true;
    panel.UpdatePanel(state, Bounds);
    if (!panel.Visible) panel.Show();
    panel.UpdatePanel(state, Bounds);
  }

  void HidePanel() {
    panelShown = false;
    if (panel != null && panel.Visible) panel.Hide();
  }

  void RenderBall() {
    int size = 96;
    bool paused = state.State == "paused";
    bool starting = state.State == "starting";
    bool stopped = (state.State == "stopped" || state.State == "offline" || !state.Connected) && !starting;
    bool speaking = state.VoiceSpeaking;
    bool acting = state.State == "acting" || state.State == "thinking" || starting;

    Color topColor, bottomColor, ringColor;
    if (paused) {
      topColor = Color.FromArgb(255, 96, 116, 145);
      bottomColor = Color.FromArgb(255, 30, 41, 59);
      ringColor = Color.FromArgb(235, 245, 158, 11);
    } else if (stopped) {
      topColor = Color.FromArgb(255, 100, 116, 139);
      bottomColor = Color.FromArgb(255, 51, 65, 85);
      ringColor = Color.FromArgb(110, 148, 163, 184);
    } else {
      topColor = Color.FromArgb(255, 96, 165, 250);
      bottomColor = Color.FromArgb(255, 29, 78, 216);
      ringColor = acting ? Color.FromArgb(245, 191, 219, 254) : Color.FromArgb(225, 147, 197, 253);
    }

    using (Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppPArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.Clear(Color.Transparent);

        // Soft outer glow / breathing halo.
        double pulse = 0.5 + 0.5 * Math.Sin(phase / 520.0);
        int glowAlpha = stopped ? 18 : paused ? 26 : (int)(34 + 26 * pulse);
        using (SolidBrush glow = new SolidBrush(Color.FromArgb(glowAlpha, ringColor.R, ringColor.G, ringColor.B))) {
          g.FillEllipse(glow, 4, 4, 88, 88);
        }
        using (SolidBrush innerGlow = new SolidBrush(Color.FromArgb(stopped ? 14 : 44, topColor.R, topColor.G, topColor.B))) {
          g.FillEllipse(innerGlow, 10, 10, 76, 76);
        }

        // Sphere body.
        RectangleF body = new RectangleF(15, 15, 66, 66);
        using (LinearGradientBrush bodyBrush = new LinearGradientBrush(body, topColor, bottomColor, 135f)) {
          g.FillEllipse(bodyBrush, body);
        }
        using (SolidBrush highlight = new SolidBrush(Color.FromArgb(stopped ? 24 : 58, Color.White))) {
          g.FillEllipse(highlight, 23, 19, 38, 22);
        }
        using (SolidBrush specular = new SolidBrush(Color.FromArgb(stopped ? 34 : 115, Color.White))) {
          g.FillEllipse(specular, 28, 22, 13, 8);
        }
        using (Pen rim = new Pen(Color.FromArgb(stopped ? 60 : 130, 219, 234, 254), 1.1f)) {
          g.DrawEllipse(rim, body);
        }
        using (Pen bottomShade = new Pen(Color.FromArgb(55, 15, 23, 42), 1.2f)) {
          g.DrawArc(bottomShade, 16, 16, 64, 64, 20, 140);
        }

        // Outer status ring / spinner.
        RectangleF ringRect = new RectangleF(8, 8, 80, 80);
        if (paused) {
          using (Pen ring = new Pen(ringColor, 2.4f)) {
            ring.StartCap = LineCap.Round;
            ring.EndCap = LineCap.Round;
            g.DrawArc(ring, ringRect, -90, 360);
          }
        } else if (!stopped) {
          float spin = (float)((phase * (acting ? 0.55 : 0.10)) % 360.0);
          using (Pen faintRing = new Pen(Color.FromArgb(48, 191, 219, 254), 2.2f)) {
            g.DrawArc(faintRing, ringRect, 0, 360);
          }
          using (Pen arc = new Pen(ringColor, 2.6f)) {
            arc.StartCap = LineCap.Round;
            arc.EndCap = LineCap.Round;
            g.DrawArc(arc, ringRect, spin, acting ? 125 : 95);
          }
        }

        // Center glyph.
        SolidBrush white = new SolidBrush(Color.FromArgb(stopped ? 150 : 245, 255, 255, 255));
        try {
          if (paused) {
            DrawPause(g, white);
          } else if (speaking && !stopped) {
            DrawWave(g, white);
          } else if (acting) {
            DrawDots(g, white);
          } else {
            DrawPlay(g, white);
          }
        } finally {
          white.Dispose();
        }
      }
      ApplyBitmap(bmp, Left, Top);
    }
  }

  void DrawPlay(Graphics g, Brush brush) {
    PointF[] pts = new PointF[] {
      new PointF(41.0f, 33.0f),
      new PointF(41.0f, 63.0f),
      new PointF(63.0f, 48.0f)
    };
    g.FillPolygon(brush, pts);
  }

  void DrawPause(Graphics g, Brush brush) {
    DrawUtil.FillRounded(g, brush, new RectangleF(37.0f, 34.0f, 7.0f, 28.0f), 3.0f);
    DrawUtil.FillRounded(g, brush, new RectangleF(52.0f, 34.0f, 7.0f, 28.0f), 3.0f);
  }

  void DrawWave(Graphics g, Brush brush) {
    for (int i = 0; i < 5; i++) {
      double wave = 0.5 + 0.5 * Math.Sin(phase * 0.028 + i * 0.95);
      float h = 10.0f + (float)(18.0 * wave);
      float x = 30.5f + i * 7.9f;
      float y = 48.0f - h / 2.0f;
      DrawUtil.FillRounded(g, brush, new RectangleF(x, y, 4.6f, h), 2.3f);
    }
  }

  void DrawDots(Graphics g, Brush brush) {
    for (int i = 0; i < 3; i++) {
      double pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.Sin(phase * 0.022 - i * 0.9));
      float r = 3.0f + (float)(1.8f * pulse);
      float x = 38.5f + i * 8.5f - r;
      float y = 48.0f - r;
      g.FillEllipse(brush, x, y, r * 2.0f, r * 2.0f);
    }
  }

  protected override void OnMouseDown(MouseEventArgs e) {
    base.OnMouseDown(e);
    if (e.Button == MouseButtons.Left) {
      pressed = true;
      dragging = false;
      dragStartCursor = Cursor.Position;
      dragStartLocation = Location;
      Capture = true;
    } else if (e.Button == MouseButtons.Right) {
      ShowContextMenu();
    }
  }

  protected override void OnMouseMove(MouseEventArgs e) {
    base.OnMouseMove(e);
    if (!pressed) return;
    Point cursor = Cursor.Position;
    int dx = cursor.X - dragStartCursor.X;
    int dy = cursor.Y - dragStartCursor.Y;
    if (!dragging && (Math.Abs(dx) > 4 || Math.Abs(dy) > 4)) dragging = true;
    if (!dragging) return;
    int nx = dragStartLocation.X + dx;
    int ny = dragStartLocation.Y + dy;
    Rectangle area = Screen.FromPoint(cursor).WorkingArea;
    nx = Math.Max(area.Left, Math.Min(area.Right - Width, nx));
    ny = Math.Max(area.Top, Math.Min(area.Bottom - Height, ny));
    Location = new Point(nx, ny);
    if (inputForm != null) inputForm.UpdatePosition(Bounds);
    if (panelShown) HidePanel();
  }

  protected override void OnMouseUp(MouseEventArgs e) {
    base.OnMouseUp(e);
    if (e.Button != MouseButtons.Left) return;
    bool wasDragging = dragging;
    pressed = false;
    dragging = false;
    Capture = false;
    if (wasDragging) {
      SavePosition();
    } else {
      WriteCommand("toggle_pause");
    }
  }

  void ShowContextMenu() {
    ContextMenuStrip menu = new ContextMenuStrip();
    bool paused = state != null && state.State == "paused";
    bool stopped = state == null || state.State == "stopped" || state.State == "offline" || !state.Connected;
    ToolStripMenuItem toggle = new ToolStripMenuItem(stopped ? "启动实时流" : paused ? "继续实时流" : "暂停实时流");
    toggle.Click += delegate { WriteCommand("toggle_pause"); };
    if (inputForm != null) {
      ToolStripMenuItem toggleInput = new ToolStripMenuItem(inputForm.Visible ? "隐藏输入框" : "显示输入框");
      toggleInput.Click += delegate {
        if (inputForm.Visible) {
          inputForm.Hide();
        } else {
          inputForm.UpdatePosition(Bounds);
          inputForm.Show();
          inputForm.BringToFront();
          inputForm.FocusBox();
        }
      };
      menu.Items.Add(toggleInput);
    }
    ToolStripMenuItem exit = new ToolStripMenuItem("退出悬浮球");
    exit.Click += delegate {
      WriteCommand("exit_overlay");
      Close();
    };
    menu.Items.Add(toggle);
    menu.Items.Add(exit);
    menu.Show(Cursor.Position);
  }

  void WriteCommand(string action) {
    try {
      string tmp = commandPath + ".tmp";
      string json = "{\"action\":\"" + action + "\",\"t\":" + NowMs().ToString(CultureInfo.InvariantCulture) + "}";
      File.WriteAllText(tmp, json, new UTF8Encoding(false));
      if (File.Exists(commandPath)) File.Delete(commandPath);
      File.Move(tmp, commandPath);
    } catch { }
  }
}

class InputForm : Form {
  readonly string inputPath;
  readonly OverlayInputBox box = new OverlayInputBox();
  IntPtr keyboardHook = IntPtr.Zero;
  NativeMethods.LowLevelKeyboardProc keyboardProc;
  long lastInjectedKeyMs = 0;
  long lastChangeMs = 0;
  long pendingSinceMs = 0;
  readonly Label hint = new Label();
  readonly Label prefix = new Label();
  readonly System.Windows.Forms.Timer debounce = new System.Windows.Forms.Timer();
  long seq = 0;
  bool suppress = false;
  float uiScale = 1f;
  float cornerRadius = 15f;

  protected override bool ShowWithoutActivation {
    get { return true; }
  }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ClassName = "DshRealtimeOverlayInput";
      return cp;
    }
  }

  static long NowTickMs() {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    InstallKeyboardHook();
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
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
        if (injected && box != null && box.Focused) {
          lastInjectedKeyMs = NowTickMs();
          return (IntPtr)1;
        }
      } catch { }
    }
    return NativeMethods.CallNextHookEx(keyboardHook, nCode, wParam, lParam);
  }

  static float UiScale() {
    try {
      uint dpi = NativeMethods.GetDpiForSystem();
      if (dpi >= 96) return Math.Max(1f, dpi / 96f);
    } catch { }
    try {
      using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) {
        return Math.Max(1f, g.DpiX / 96f);
      }
    } catch { }
    return 1f;
  }

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    try { ActiveControl = null; } catch { }
    hint.Visible = box.Text.Length == 0;
  }

  public InputForm(string inputPath) {
    this.inputPath = inputPath;
    uiScale = UiScale();
    cornerRadius = 15f * uiScale;
    AutoScaleMode = AutoScaleMode.None;
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    Size = new Size((int)Math.Round(310f * uiScale), (int)Math.Round(42f * uiScale));
    BackColor = Color.FromArgb(15, 23, 42);
    DoubleBuffered = true;
    SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);

    prefix.Text = "指令";
    prefix.AutoSize = true;
    prefix.Font = new Font("Microsoft YaHei UI", 14f * uiScale, FontStyle.Bold, GraphicsUnit.Pixel);
    prefix.ForeColor = Color.FromArgb(96, 165, 250);
    prefix.BackColor = Color.FromArgb(15, 23, 42);
    prefix.Location = new Point((int)Math.Round(14f * uiScale), (int)Math.Round(12f * uiScale));

    box.BorderStyle = BorderStyle.None;
    box.BackColor = Color.FromArgb(15, 23, 42);
    box.ForeColor = Color.FromArgb(241, 245, 249);
    box.Font = new Font("Microsoft YaHei UI", 15f * uiScale, FontStyle.Regular, GraphicsUnit.Pixel);
    box.Location = new Point((int)Math.Round(58f * uiScale), (int)Math.Round(11f * uiScale));
    box.Size = new Size((int)Math.Round(238f * uiScale), (int)Math.Round(22f * uiScale));
    box.MaxLength = 1024;

    hint.Text = "输入指令，边打边生效…";
    hint.AutoSize = false;
    hint.Size = new Size((int)Math.Round(236f * uiScale), (int)Math.Round(22f * uiScale));
    hint.Location = new Point((int)Math.Round(60f * uiScale), (int)Math.Round(11f * uiScale));
    hint.Font = new Font("Microsoft YaHei UI", 15f * uiScale, FontStyle.Regular, GraphicsUnit.Pixel);
    hint.ForeColor = Color.FromArgb(100, 116, 139);
    hint.BackColor = Color.FromArgb(15, 23, 42);
    hint.TextAlign = ContentAlignment.MiddleLeft;
    hint.Cursor = Cursors.IBeam;

    Controls.Add(box);
    Controls.Add(hint);
    Controls.Add(prefix);
    hint.BringToFront();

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
    box.Enter += delegate { hint.Visible = false; };
    box.Leave += delegate { hint.Visible = box.Text.Length == 0; };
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
    Paint += delegate(object sender, PaintEventArgs e) {
      e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
      RectangleF rect = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
      using (Pen pen = new Pen(Color.FromArgb(135, 59, 130, 246), 1.2f * uiScale)) {
        DrawUtil.DrawRounded(e.Graphics, pen, rect, cornerRadius);
      }
    };
    Resize += delegate { UpdateRegion(); };
    UpdateRegion();
  }

  void UpdateRegion() {
    using (GraphicsPath path = DrawUtil.RoundRect(new RectangleF(0, 0, Width, Height), cornerRadius)) {
      Region = new Region(path);
    }
  }

  public void FocusBox() {
    try { box.Focus(); box.SelectAll(); } catch { }
  }

  public void UpdatePosition(Rectangle ballBounds) {
    Rectangle area = Screen.FromPoint(new Point(ballBounds.Left + ballBounds.Width / 2, ballBounds.Top + ballBounds.Height / 2)).WorkingArea;
    int w = Width;
    int h = Height;
    int x = ballBounds.Left - w - 12;
    if (x < area.Left + 6) x = ballBounds.Right - w;
    if (x < area.Left + 6) x = area.Left + 6;
    if (x + w > area.Right - 6) x = area.Right - w - 6;
    int y = ballBounds.Top + (ballBounds.Height - h) / 2;
    if (y < area.Top + 6) y = area.Top + 6;
    if (y + h > area.Bottom - 6) y = area.Bottom - h - 6;
    Location = new Point(x, y);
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

class PanelForm : LayeredForm {
  readonly Font titleFont = new Font("Microsoft YaHei UI", 15.0f, FontStyle.Bold, GraphicsUnit.Pixel);
  readonly Font statusFont = new Font("Microsoft YaHei UI", 23.0f, FontStyle.Bold, GraphicsUnit.Pixel);
  readonly Font detailFont = new Font("Microsoft YaHei UI", 13.0f, FontStyle.Regular, GraphicsUnit.Pixel);
  readonly Font metaFont = new Font("Microsoft YaHei UI", 12.5f, FontStyle.Regular, GraphicsUnit.Pixel);
  readonly Font logFont = new Font("Microsoft YaHei UI", 12.5f, FontStyle.Regular, GraphicsUnit.Pixel);
  readonly Font smallFont = new Font("Microsoft YaHei UI", 11.0f, FontStyle.Regular, GraphicsUnit.Pixel);

  public PanelForm() {
    ClickThrough = true;
    Size = new Size(420, 280);
    Visible = false;
  }

  public void UpdatePanel(OverlayState state, Rectangle ballBounds) {
    List<LogEntry> shownLogs = new List<LogEntry>();
    int maxLogs = 8;
    for (int i = state.Logs.Count - 1; i >= 0 && shownLogs.Count < maxLogs; i--) {
      shownLogs.Add(state.Logs[i]);
    }
    int width = 420;
    int logRows = Math.Max(1, shownLogs.Count);
    int height = 184 + logRows * 18;
    Rectangle area = Screen.FromPoint(new Point(ballBounds.Left + ballBounds.Width / 2, ballBounds.Top + ballBounds.Height / 2)).WorkingArea;
    int x = ballBounds.Right - width + 18;
    if (x < area.Left + 6) x = area.Left + 6;
    if (x + width > area.Right - 6) x = area.Right - width - 6;
    int gap = 10;
    int belowY = ballBounds.Bottom - 6 + gap;
    int aboveY = ballBounds.Top - height + 6 - gap;
    int y;
    if (belowY + height <= area.Bottom - 6) y = belowY;
    else if (aboveY >= area.Top + 6) y = aboveY;
    else {
      int belowSpace = area.Bottom - 6 - belowY;
      int aboveSpace = (ballBounds.Top + 6 - gap) - (area.Top + 6);
      if (belowSpace >= aboveSpace) y = Math.Max(area.Top + 6, area.Bottom - 6 - height);
      else y = area.Top + 6;
    }

    using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppPArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.Clear(Color.Transparent);

        RectangleF shadow = new RectangleF(7, 9, width - 14, height - 14);
        RectangleF card = new RectangleF(5, 5, width - 14, height - 14);
        using (SolidBrush shadowBrush = new SolidBrush(Color.FromArgb(70, 0, 0, 0))) {
          DrawUtil.FillRounded(g, shadowBrush, shadow, 15);
        }
        using (LinearGradientBrush cardBrush = new LinearGradientBrush(card, Color.FromArgb(250, 13, 22, 41), Color.FromArgb(250, 17, 29, 54), 90f)) {
          DrawUtil.FillRounded(g, cardBrush, card, 15);
        }
        using (Pen border = new Pen(Color.FromArgb(130, 59, 130, 246), 1.2f)) {
          DrawUtil.DrawRounded(g, border, card, 15);
        }

        float left = card.X + 16;
        float right = card.Right - 16;
        float yPos = card.Y + 13;

        Color stateColor;
        if (state.State == "paused") stateColor = Color.FromArgb(251, 191, 36);
        else if (state.State == "stopped" || state.State == "offline" || !state.Connected) stateColor = Color.FromArgb(148, 163, 184);
        else if (state.State == "listening") stateColor = Color.FromArgb(52, 211, 153);
        else if (state.State == "acting" || state.State == "thinking" || state.State == "starting") stateColor = Color.FromArgb(96, 165, 250);
        else stateColor = Color.FromArgb(147, 197, 253);

        // Header row.
        using (SolidBrush dotBrush = new SolidBrush(stateColor)) {
          g.FillEllipse(dotBrush, left, yPos + 5, 9, 9);
        }
        using (SolidBrush glowDot = new SolidBrush(Color.FromArgb(55, stateColor.R, stateColor.G, stateColor.B))) {
          g.FillEllipse(glowDot, left - 3, yPos + 2, 15, 15);
        }
        using (SolidBrush titleBrush = new SolidBrush(Color.FromArgb(241, 245, 249))) {
          g.DrawString("Realtime Agent", titleFont, titleBrush, left + 16, yPos);
        }
        string headerRight = state.Connected ? "DSH 实时状态" : "未连接";
        StringFormat rightFormat = new StringFormat();
        rightFormat.Alignment = StringAlignment.Far;
        using (SolidBrush muted = new SolidBrush(Color.FromArgb(148, 163, 184))) {
          g.DrawString(headerRight, smallFont, muted, right, yPos + 3, rightFormat);
        }
        yPos += 23;

        // Big state label + detail.
        using (SolidBrush stateBrush = new SolidBrush(stateColor)) {
          g.DrawString(state.Label, statusFont, stateBrush, left - 1, yPos);
        }
        yPos += 31;
        StringFormat ellipsis = new StringFormat();
        ellipsis.Trimming = StringTrimming.EllipsisCharacter;
        ellipsis.FormatFlags = StringFormatFlags.NoWrap;
        using (SolidBrush detailBrush = new SolidBrush(Color.FromArgb(203, 213, 225))) {
          g.DrawString(state.Detail, detailFont, detailBrush, new RectangleF(left, yPos, right - left, 18), ellipsis);
        }
        yPos += 20;

        // Voice line.
        string voiceLine;
        if (state.VoiceSpeaking && state.VoiceText.Length > 0) voiceLine = "语音：正在聆听「" + state.VoiceText + "」";
        else if (state.VoiceSpeaking) voiceLine = "语音：正在聆听…";
        else if (state.State == "starting") voiceLine = "语音：启动中…";
        else if (!state.Active || state.State == "paused" || state.State == "stopped") voiceLine = "语音：" + (state.VoiceEnabled ? "已暂停" : "未开启");
        else if (state.VoiceText.Length > 0) voiceLine = "语音：" + state.VoiceText;
        else if (state.VoiceReady) voiceLine = "语音：已就绪";
        else if (state.VoiceEnabled) voiceLine = "语音：启动中…";
        else voiceLine = "语音：未开启";
        using (SolidBrush voiceBrush = new SolidBrush(Color.FromArgb(103, 232, 249))) {
          g.DrawString(voiceLine, metaFont, voiceBrush, new RectangleF(left, yPos, right - left, 18), ellipsis);
        }
        yPos += 20;

        // Stats line.
        string stats = "回合 " + state.Turns.ToString() + "  ·  动作 " + state.Actions.ToString()
          + "  ·  成功 " + state.Succeeded.ToString() + "  ·  失败 " + state.Failed.ToString();
        if (state.Goal.Length > 0 && state.Active) stats = "目标：" + state.Goal + "    " + stats;
        using (SolidBrush statsBrush = new SolidBrush(Color.FromArgb(148, 163, 184))) {
          g.DrawString(stats, metaFont, statsBrush, new RectangleF(left, yPos, right - left, 17), ellipsis);
        }
        yPos += 22;

        using (Pen divider = new Pen(Color.FromArgb(42, 148, 163, 184), 1f)) {
          g.DrawLine(divider, left, yPos, right, yPos);
        }
        yPos += 9;

        // Logs (newest first).
        if (shownLogs.Count == 0) {
          using (SolidBrush emptyBrush = new SolidBrush(Color.FromArgb(100, 116, 139))) {
            g.DrawString("暂无日志", logFont, emptyBrush, left, yPos);
          }
        } else {
          for (int i = 0; i < shownLogs.Count; i++) {
            LogEntry entry = shownLogs[i];
            Color kindColor = KindColor(entry.Kind);
            using (SolidBrush timeBrush = new SolidBrush(Color.FromArgb(100, 116, 139))) {
              g.DrawString(entry.T, smallFont, timeBrush, left, yPos + 1);
            }
            string tag = KindTag(entry.Kind);
            using (SolidBrush tagBrush = new SolidBrush(kindColor)) {
              g.DrawString(tag, smallFont, tagBrush, left + 52, yPos + 1);
            }
            using (SolidBrush textBrush = new SolidBrush(Color.FromArgb(226, 232, 240))) {
              g.DrawString(entry.Text, logFont, textBrush, new RectangleF(left + 96, yPos, right - left - 96, 17), ellipsis);
            }
            yPos += 18;
          }
        }

        // Footer hint.
        using (SolidBrush footerBrush = new SolidBrush(Color.FromArgb(100, 116, 139))) {
          g.DrawString("单击悬浮球：启动 / 暂停 / 继续实时流  ·  悬浮框可打字  ·  右键菜单", smallFont, footerBrush, left, card.Bottom - 20);
        }
      }
      Bounds = new Rectangle(x, y, width, height);
      ApplyBitmap(bmp, x, y);
    }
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
        using (BallForm ball = new BallForm(statusPath, commandPath, posPath, hostPid))
        using (InputForm input = new InputForm(inputPath))
        using (PanelForm panel = new PanelForm()) {
          ball.SetPanel(panel);
          ball.SetInputForm(input);
          input.Show();
          input.UpdatePosition(ball.Bounds);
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
