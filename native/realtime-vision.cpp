// Windows native DXGI Desktop Duplication streaming capture + classic visual motion filter
// + adaptive frame rate controller + WIC JPEG encoder + SendInput action executor
// + non-injected low-level input observer with controlEpoch action guard.
//
// Zero external dependencies — links only standard Windows SDK libraries.
// Build (MSVC x64):
//   cl /EHsc /O2 /std:c++17 /W3 /DUNICODE /D_UNICODE realtime-vision.cpp /Fe:realtime-vision.exe

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <dwmapi.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <objbase.h>
#include <wrl/client.h>

#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cerrno>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "windowsapp.lib")

using Microsoft::WRL::ComPtr;

namespace {

constexpr int kGridCols = 32;
constexpr int kGridRows = 18;
constexpr int kGridTotal = kGridCols * kGridRows;

std::mutex g_stdoutMutex;
std::atomic<bool> g_quit{false};
std::atomic<bool> g_streaming{false};
std::atomic<uint64_t> g_streamGeneration{0};
std::atomic<bool> g_snapshotRequested{false};
struct ZoomRegion {
  std::string mode;
  int x = 0, y = 0, w = 0, h = 0;
};
struct ZoomRequest {
  std::string id;
  int refW = 0, refH = 0;
  std::vector<ZoomRegion> regions;
};
std::mutex g_snapshotMutex;
ZoomRequest g_pendingZoom;
std::atomic<int64_t> g_postActionBoostUntilMs{0};
std::atomic<uint64_t> g_controlEpoch{0};
std::atomic<bool> g_actionActive{false};
std::atomic<int> g_ownMoveX{0};
std::atomic<int> g_ownMoveY{0};
std::atomic<int64_t> g_ownMoveUntilMs{0};

struct StreamConfig {
  std::string target = "screen"; // "screen" | "window"
  std::string streamMode = "dxgi"; // "dxgi" | "wgc-window"
  std::string streamId;
  std::string hwnd; // optional decimal HWND selector for wgc-window mode
  std::string windowTitle;
  int minIntervalMs = 66;        // ~15 fps upper cap during motion/boost
  int maxIntervalMs = 600;       // ~1.6 fps idle check (DXGI still wakes instantly on dirty rects)
  int minEmitGapMs = 150;        // minimum spacing between emitted keyframes
  double diffThreshold = 0.012;  // fraction of 32x18 blocks that must differ from last emitted keyframe
  int blockDiffThreshold = 14;   // luma delta (0..255) per block to count as changed
  int jpegQuality = 75;          // 30..95
  int maxWidth = 1280;           // downscale long width for compact fast vision transfer
  int keepaliveMs = 0;           // optional periodic keyframe even if static (0 = disabled)
  bool forceInitial = true;
  int thumbWidth = 320;          // low-bitrate panel thumbnail width (0 = disabled)
  int thumbQuality = 45;         // panel thumbnail JPEG quality
  int thumbIntervalMs = 250;     // minimum spacing between emitted thumbnails
};

struct CaptureRect {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
};

std::mutex g_configMutex;
StreamConfig g_config;
std::mutex g_roiMutex;
CaptureRect g_activeRoi{0, 0, 1920, 1080};
int g_activeFrameW = 960;
int g_activeFrameH = 600;
HWND g_activeHwnd = nullptr;

int64_t nowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

void enablePerMonitorDpiAwareness() {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (!user32) return;
  using SetCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  auto fn = reinterpret_cast<SetCtxFn>(GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
  if (fn) {
    fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  }
}

std::wstring utf8ToWide(const std::string& utf8) {
  if (utf8.empty()) return {};
  int len = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
  if (len <= 0) return {};
  std::wstring out(static_cast<size_t>(len), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), &out[0], len);
  return out;
}

std::string wideToUtf8(const std::wstring& wide) {
  if (wide.empty()) return {};
  int len = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
  if (len <= 0) return {};
  std::string out(static_cast<size_t>(len), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), &out[0], len, nullptr, nullptr);
  return out;
}

std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  return out;
}

void emitJsonLine(const std::string& line) {
  std::lock_guard<std::mutex> lock(g_stdoutMutex);
  std::fwrite(line.data(), 1, line.size(), stdout);
  std::fputc('\n', stdout);
  std::fflush(stdout);
}

void emitError(const std::string& msg) {
  std::ostringstream oss;
  oss << "{\"event\":\"error\",\"tMs\":" << nowMs() << ",\"message\":\"" << jsonEscape(msg) << "\"}";
  emitJsonLine(oss.str());
}

// ---------------------------------------------------------------------------
// Minimal flat JSON field extractors (handles escaped strings and UTF-8 / \uXXXX)
// ---------------------------------------------------------------------------

void appendCodepointUtf8(std::string& out, uint32_t cp) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0x10FFFF) {
    out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

bool parseHex4(const std::string& s, size_t pos, uint32_t& val) {
  if (pos + 4 > s.size()) return false;
  val = 0;
  for (size_t i = 0; i < 4; ++i) {
    char c = s[pos + i];
    val <<= 4;
    if (c >= '0' && c <= '9') val |= static_cast<uint32_t>(c - '0');
    else if (c >= 'a' && c <= 'f') val |= static_cast<uint32_t>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') val |= static_cast<uint32_t>(c - 'A' + 10);
    else return false;
  }
  return true;
}

size_t findJsonValueStart(const std::string& json, const std::string& key) {
  std::string needle = "\"" + key + "\"";
  size_t pos = 0;
  bool inStr = false;
  while (pos < json.size()) {
    char c = json[pos];
    if (c == '"') {
      if (!inStr) {
        if (json.compare(pos, needle.size(), needle) == 0) {
          size_t afterKey = pos + needle.size();
          while (afterKey < json.size() && (json[afterKey] == ' ' || json[afterKey] == '\t')) ++afterKey;
          if (afterKey < json.size() && json[afterKey] == ':') {
            size_t valPos = afterKey + 1;
            while (valPos < json.size() && (json[valPos] == ' ' || json[valPos] == '\t')) ++valPos;
            return valPos;
          }
        }
        inStr = true;
      } else {
        inStr = false;
      }
      ++pos;
      continue;
    }
    if (inStr && c == '\\') {
      pos += 2;
      continue;
    }
    ++pos;
  }
  return std::string::npos;
}

bool jsonGetString(const std::string& json, const std::string& key, std::string& out) {
  size_t pos = findJsonValueStart(json, key);
  if (pos == std::string::npos || pos >= json.size() || json[pos] != '"') return false;
  ++pos;
  out.clear();
  while (pos < json.size()) {
    char c = json[pos++];
    if (c == '"') return true;
    if (c == '\\' && pos < json.size()) {
      char esc = json[pos++];
      switch (esc) {
        case '"': out.push_back('"'); break;
        case '\\': out.push_back('\\'); break;
        case '/': out.push_back('/'); break;
        case 'b': out.push_back('\b'); break;
        case 'f': out.push_back('\f'); break;
        case 'n': out.push_back('\n'); break;
        case 'r': out.push_back('\r'); break;
        case 't': out.push_back('\t'); break;
        case 'u': {
          uint32_t cp = 0;
          if (parseHex4(json, pos, cp)) {
            pos += 4;
            if (cp >= 0xD800 && cp <= 0xDBFF && pos + 6 <= json.size() && json[pos] == '\\' && json[pos + 1] == 'u') {
              uint32_t low = 0;
              if (parseHex4(json, pos + 2, low) && low >= 0xDC00 && low <= 0xDFFF) {
                pos += 6;
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
              }
            }
            appendCodepointUtf8(out, cp);
          }
          break;
        }
        default: out.push_back(esc); break;
      }
    } else {
      out.push_back(c);
    }
  }
  return false;
}

bool jsonGetDouble(const std::string& json, const std::string& key, double& out) {
  size_t pos = findJsonValueStart(json, key);
  if (pos == std::string::npos || pos >= json.size()) return false;
  const char* start = json.c_str() + pos;
  char* end = nullptr;
  double val = std::strtod(start, &end);
  if (end == start) return false;
  out = val;
  return true;
}

bool jsonGetInt(const std::string& json, const std::string& key, int& out) {
  double d = 0.0;
  if (!jsonGetDouble(json, key, d)) return false;
  out = static_cast<int>(std::llround(d));
  return true;
}

bool jsonGetInt64(const std::string& json, const std::string& key, int64_t& out) {
  size_t pos = findJsonValueStart(json, key);
  if (pos == std::string::npos || pos >= json.size()) return false;
  const char* start = json.c_str() + pos;
  char* end = nullptr;
  errno = 0;
  long long val = std::strtoll(start, &end, 10);
  if (end == start || errno == ERANGE) return false;
  out = static_cast<int64_t>(val);
  return true;
}

bool jsonGetBool(const std::string& json, const std::string& key, bool& out) {
  size_t pos = findJsonValueStart(json, key);
  if (pos == std::string::npos || pos >= json.size()) return false;
  if (json.compare(pos, 4, "true") == 0) { out = true; return true; }
  if (json.compare(pos, 5, "false") == 0) { out = false; return true; }
  return false;
}

// ---------------------------------------------------------------------------
// Base64 encoder
// ---------------------------------------------------------------------------

std::string base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kTable[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.resize(((len + 2) / 3) * 4);
  size_t o = 0;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) v |= static_cast<uint32_t>(data[i + 2]);
    out[o++] = kTable[(v >> 18) & 0x3F];
    out[o++] = kTable[(v >> 12) & 0x3F];
    out[o++] = (i + 1 < len) ? kTable[(v >> 6) & 0x3F] : '=';
    out[o++] = (i + 2 < len) ? kTable[v & 0x3F] : '=';
  }
  return out;
}

// ---------------------------------------------------------------------------
// Window locator (optional ROI crop when target == "window")
// ---------------------------------------------------------------------------

std::wstring toLowerWide(std::wstring s) {
  for (wchar_t& ch : s) ch = static_cast<wchar_t>(towlower(ch));
  return s;
}

struct WindowSearchCtx {
  std::wstring needleLower;
  HWND found = nullptr;
  RECT rect{};
};

BOOL CALLBACK enumWindowsProc(HWND hwnd, LPARAM lparam) {
  auto* ctx = reinterpret_cast<WindowSearchCtx*>(lparam);
  if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
  int len = GetWindowTextLengthW(hwnd);
  if (len <= 0) return TRUE;
  std::wstring title(static_cast<size_t>(len) + 1, L'\0');
  GetWindowTextW(hwnd, &title[0], len + 1);
  title.resize(static_cast<size_t>(len));
  if (toLowerWide(title).find(ctx->needleLower) == std::wstring::npos) return TRUE;

  RECT rc{};
  if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rc, sizeof(rc)))) {
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
  }
  if ((rc.right - rc.left) < 40 || (rc.bottom - rc.top) < 40) return TRUE;
  ctx->found = hwnd;
  ctx->rect = rc;
  return FALSE;
}

CaptureRect resolveCaptureRoi(const StreamConfig& cfg, int monX, int monY, int monW, int monH, HWND* outHwnd = nullptr) {
  if (outHwnd) *outHwnd = nullptr;
  CaptureRect full{monX, monY, monW, monH};
  if (cfg.target != "window" || cfg.windowTitle.empty()) {
    return full;
  }
  WindowSearchCtx search;
  search.needleLower = toLowerWide(utf8ToWide(cfg.windowTitle));
  EnumWindows(enumWindowsProc, reinterpret_cast<LPARAM>(&search));
  if (!search.found) return full;
  if (outHwnd) *outHwnd = search.found;

  int x1 = std::max(monX, static_cast<int>(search.rect.left));
  int y1 = std::max(monY, static_cast<int>(search.rect.top));
  int x2 = std::min(monX + monW, static_cast<int>(search.rect.right));
  int y2 = std::min(monY + monH, static_cast<int>(search.rect.bottom));
  if ((x2 - x1) < 40 || (y2 - y1) < 40) return full;
  return CaptureRect{x1, y1, x2 - x1, y2 - y1};
}

// ---------------------------------------------------------------------------
// Window metadata, WGC window resolution, foreground check, window catalog
// ---------------------------------------------------------------------------

struct WindowMeta {
  std::string title;
  std::string process;
  CaptureRect bounds{0, 0, 0, 0};
  bool minimized = false;
};

std::string processNameForPid(DWORD pid) {
  if (pid == 0) return {};
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return {};
  wchar_t buf[1024];
  DWORD len = 1024;
  std::string result;
  if (QueryFullProcessImageNameW(h, 0, buf, &len)) {
    std::wstring full(buf, len);
    size_t slash = full.find_last_of(L"\\/");
    std::wstring base = slash == std::wstring::npos ? full : full.substr(slash + 1);
    size_t dot = base.find_last_of(L'.');
    if (dot != std::wstring::npos && dot > 0) base.resize(dot);
    result = wideToUtf8(base);
  }
  CloseHandle(h);
  return result;
}

std::string processPathForPid(DWORD pid) {
  if (pid == 0) return {};
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return {};
  wchar_t buf[2048];
  DWORD len = 2048;
  std::string result;
  if (QueryFullProcessImageNameW(h, 0, buf, &len)) {
    result = wideToUtf8(std::wstring(buf, len));
  }
  CloseHandle(h);
  return result;
}

bool readWindowBounds(HWND hwnd, CaptureRect& out) {
  RECT rc{};
  if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rc, sizeof(rc)))) {
    if (!GetWindowRect(hwnd, &rc)) return false;
  }
  int w = rc.right - rc.left;
  int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return false;
  out = CaptureRect{rc.left, rc.top, w, h};
  return true;
}

WindowMeta describeWindow(HWND hwnd) {
  WindowMeta meta;
  if (!hwnd || !IsWindow(hwnd)) return meta;
  int len = GetWindowTextLengthW(hwnd);
  if (len > 0) {
    std::wstring title(static_cast<size_t>(len) + 1, L'\0');
    GetWindowTextW(hwnd, &title[0], len + 1);
    title.resize(static_cast<size_t>(len));
    meta.title = wideToUtf8(title);
  }
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  meta.process = processNameForPid(pid);
  readWindowBounds(hwnd, meta.bounds);
  meta.minimized = IsIconic(hwnd) != FALSE;
  return meta;
}

struct WgcSearchCtx {
  std::wstring needleLower;
  HWND bestVisible = nullptr;
  HWND bestAny = nullptr;
};

BOOL CALLBACK enumWgcSearchProc(HWND hwnd, LPARAM lparam) {
  auto* ctx = reinterpret_cast<WgcSearchCtx*>(lparam);
  if (!IsWindow(hwnd)) return TRUE;
  int len = GetWindowTextLengthW(hwnd);
  if (len <= 0) return TRUE;
  std::wstring title(static_cast<size_t>(len) + 1, L'\0');
  GetWindowTextW(hwnd, &title[0], len + 1);
  title.resize(static_cast<size_t>(len));
  if (toLowerWide(title).find(ctx->needleLower) == std::wstring::npos) return TRUE;
  CaptureRect bounds{};
  if (!readWindowBounds(hwnd, bounds) || bounds.w < 40 || bounds.h < 40) return TRUE;
  if (!ctx->bestAny) ctx->bestAny = hwnd;
  if (IsWindowVisible(hwnd) && !IsIconic(hwnd)) {
    ctx->bestVisible = hwnd;
    return FALSE;
  }
  return TRUE;
}

HWND resolveWgcWindow(const StreamConfig& cfg) {
  if (!cfg.hwnd.empty()) {
    try {
      unsigned long long raw = std::stoull(cfg.hwnd);
      HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw));
      if (hwnd && IsWindow(hwnd)) return hwnd;
    } catch (...) {}
  }
  if (cfg.windowTitle.empty()) return nullptr;
  WgcSearchCtx search;
  search.needleLower = toLowerWide(utf8ToWide(cfg.windowTitle));
  EnumWindows(enumWgcSearchProc, reinterpret_cast<LPARAM>(&search));
  return search.bestVisible ? search.bestVisible : search.bestAny;
}

void emitStreamState(const StreamConfig& cfg, const std::string& state, HWND hwnd, const std::string& message = "") {
  WindowMeta meta = describeWindow(hwnd);
  std::ostringstream oss;
  oss << "{\"event\":\"stream_state\",\"streamId\":\"" << jsonEscape(cfg.streamId)
      << "\",\"state\":\"" << jsonEscape(state)
      << "\",\"hwnd\":\"" << (hwnd ? std::to_string(reinterpret_cast<uintptr_t>(hwnd)) : std::string())
      << "\",\"title\":\"" << jsonEscape(meta.title)
      << "\",\"process\":\"" << jsonEscape(meta.process)
      << "\",\"minimized\":" << (meta.minimized ? "true" : "false")
      << ",\"bounds\":{\"x\":" << meta.bounds.x << ",\"y\":" << meta.bounds.y
      << ",\"width\":" << meta.bounds.w << ",\"height\":" << meta.bounds.h << "}"
      << ",\"tMs\":" << nowMs();
  if (!message.empty()) oss << ",\"message\":\"" << jsonEscape(message) << "\"";
  oss << "}";
  emitJsonLine(oss.str());
}

struct WindowListCtx {
  std::ostringstream items;
  bool first = true;
};

BOOL CALLBACK enumWindowListProc(HWND hwnd, LPARAM lparam) {
  auto* c = reinterpret_cast<WindowListCtx*>(lparam);
  if (!IsWindowVisible(hwnd)) return TRUE;
  LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if ((ex & WS_EX_TOOLWINDOW) != 0) return TRUE;
  int len = GetWindowTextLengthW(hwnd);
  if (len <= 0) return TRUE;
  std::wstring title(static_cast<size_t>(len) + 1, L'\0');
  GetWindowTextW(hwnd, &title[0], len + 1);
  title.resize(static_cast<size_t>(len));
  CaptureRect bounds{};
  if (!readWindowBounds(hwnd, bounds) || bounds.w < 40 || bounds.h < 40) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  std::string process = processNameForPid(pid);
  std::string exePath = processPathForPid(pid);
  std::string titleUtf8 = wideToUtf8(title);
  if (!c->first) c->items << ",";
  c->first = false;
  c->items << "{\"hwnd\":\"" << reinterpret_cast<uintptr_t>(hwnd)
           << "\",\"title\":\"" << jsonEscape(titleUtf8)
           << "\",\"process\":\"" << jsonEscape(process)
           << "\",\"pid\":" << static_cast<unsigned long>(pid)
           << ",\"exePath\":\"" << jsonEscape(exePath)
           << "\",\"x\":" << bounds.x << ",\"y\":" << bounds.y
           << ",\"width\":" << bounds.w << ",\"height\":" << bounds.h
           << ",\"minimized\":" << (IsIconic(hwnd) ? "true" : "false") << "}";
  return TRUE;
}

void emitWindowList(const std::string& requestId) {
  WindowListCtx ctx;
  EnumWindows(enumWindowListProc, reinterpret_cast<LPARAM>(&ctx));
  std::ostringstream oss;
  oss << "{\"event\":\"window_list\",\"requestId\":\"" << jsonEscape(requestId) << "\",\"windows\":[" << ctx.items.str() << "]}";
  emitJsonLine(oss.str());
}

bool ensureForegroundForWindow(HWND hwnd) {
  if (!hwnd || !IsWindow(hwnd)) return false;
  if (GetForegroundWindow() == hwnd) return true;
  if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  HWND fg = GetForegroundWindow();
  DWORD fgThread = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
  DWORD targetThread = GetWindowThreadProcessId(hwnd, nullptr);
  DWORD curThread = GetCurrentThreadId();
  bool attachFg = (fgThread != 0 && fgThread != curThread) ? (AttachThreadInput(curThread, fgThread, TRUE) != FALSE) : false;
  bool attachTarget = (targetThread != 0 && targetThread != curThread) ? (AttachThreadInput(curThread, targetThread, TRUE) != FALSE) : false;
  BringWindowToTop(hwnd);
  SetForegroundWindow(hwnd);
  SetFocus(hwnd);
  if (attachTarget) AttachThreadInput(curThread, targetThread, FALSE);
  if (attachFg) AttachThreadInput(curThread, fgThread, FALSE);
  Sleep(30);
  return GetForegroundWindow() == hwnd;
}

void emitForegroundResult(const std::string& requestId, bool ok, HWND target) {
  HWND fg = GetForegroundWindow();
  std::ostringstream oss;
  oss << "{\"event\":\"foreground_result\",\"id\":\"" << jsonEscape(requestId)
      << "\",\"ok\":" << (ok ? "true" : "false")
      << ",\"targetHwnd\":\"" << (target ? std::to_string(reinterpret_cast<uintptr_t>(target)) : std::string())
      << "\",\"foregroundHwnd\":\"" << (fg ? std::to_string(reinterpret_cast<uintptr_t>(fg)) : std::string())
      << "\",\"tMs\":" << nowMs() << "}";
  emitJsonLine(oss.str());
}

// ---------------------------------------------------------------------------
// Fast 32x18 luma grid sampling directly from mapped BGRA surface
// ---------------------------------------------------------------------------

void computeLumaGrid(
    const uint8_t* basePtr,
    int rowPitch,
    int roiRelX,
    int roiRelY,
    int roiW,
    int roiH,
    uint8_t outGrid[kGridTotal]) {
  for (int gy = 0; gy < kGridRows; ++gy) {
    int y0 = roiRelY + (gy * roiH) / kGridRows;
    int y1 = roiRelY + ((gy + 1) * roiH) / kGridRows;
    int ya = y0 + (y1 - y0) / 3;
    int yb = y0 + ((y1 - y0) * 2) / 3;
    ya = std::clamp(ya, roiRelY, roiRelY + roiH - 1);
    yb = std::clamp(yb, roiRelY, roiRelY + roiH - 1);
    const uint8_t* rowA = basePtr + static_cast<size_t>(ya) * static_cast<size_t>(rowPitch);
    const uint8_t* rowB = basePtr + static_cast<size_t>(yb) * static_cast<size_t>(rowPitch);

    for (int gx = 0; gx < kGridCols; ++gx) {
      int x0 = roiRelX + (gx * roiW) / kGridCols;
      int x1 = roiRelX + ((gx + 1) * roiW) / kGridCols;
      int xa = x0 + (x1 - x0) / 3;
      int xb = x0 + ((x1 - x0) * 2) / 3;
      xa = std::clamp(xa, roiRelX, roiRelX + roiW - 1);
      xb = std::clamp(xb, roiRelX, roiRelX + roiW - 1);

      const uint8_t* p1 = rowA + xa * 4;
      const uint8_t* p2 = rowA + xb * 4;
      const uint8_t* p3 = rowB + xa * 4;
      const uint8_t* p4 = rowB + xb * 4;

      int ySum =
          ((77 * p1[2] + 150 * p1[1] + 29 * p1[0]) >> 8) +
          ((77 * p2[2] + 150 * p2[1] + 29 * p2[0]) >> 8) +
          ((77 * p3[2] + 150 * p3[1] + 29 * p3[0]) >> 8) +
          ((77 * p4[2] + 150 * p4[1] + 29 * p4[0]) >> 8);
      outGrid[gy * kGridCols + gx] = static_cast<uint8_t>(ySum >> 2);
    }
  }
}

struct GridDiffStats {
  int changedBlocks = 0;
  double changedRatio = 0.0;
  double meanAbsDiff = 0.0;
};

GridDiffStats diffLumaGrids(
    const uint8_t a[kGridTotal],
    const uint8_t b[kGridTotal],
    int blockThreshold) {
  int changed = 0;
  int sumAbs = 0;
  for (int i = 0; i < kGridTotal; ++i) {
    int d = std::abs(static_cast<int>(a[i]) - static_cast<int>(b[i]));
    sumAbs += d;
    if (d >= blockThreshold) ++changed;
  }
  GridDiffStats s;
  s.changedBlocks = changed;
  s.changedRatio = static_cast<double>(changed) / static_cast<double>(kGridTotal);
  s.meanAbsDiff = static_cast<double>(sumAbs) / (static_cast<double>(kGridTotal) * 255.0);
  return s;
}

// ---------------------------------------------------------------------------
// Native WIC JPEG encoder (BGRA -> optional resize -> JPEG bytes)
// ---------------------------------------------------------------------------

class WicJpegEncoder {
 public:
  bool init() {
    HRESULT hr = CoCreateInstance(
        CLSID_WICImagingFactory,
        nullptr,
        CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&factory_));
    return SUCCEEDED(hr) && factory_ != nullptr;
  }

  bool encode(
      const uint8_t* bgra,
      int srcW,
      int srcH,
      int srcStride,
      int maxWidth,
      int quality,
      std::vector<uint8_t>& outJpeg,
      int& outW,
      int& outH,
      bool allowUpscale = false) {
    if (!factory_ || !bgra || srcW <= 0 || srcH <= 0) return false;

    outW = srcW;
    outH = srcH;
    if (maxWidth > 0 && (srcW > maxWidth || allowUpscale)) {
      outW = maxWidth;
      outH = std::max(1, static_cast<int>(std::llround(static_cast<double>(srcH) * maxWidth / srcW)));
    }

    ComPtr<IWICBitmap> bitmap;
    HRESULT hr = factory_->CreateBitmapFromMemory(
        static_cast<UINT>(srcW),
        static_cast<UINT>(srcH),
        GUID_WICPixelFormat32bppBGRA,
        static_cast<UINT>(srcStride),
        static_cast<UINT>(srcStride * srcH),
        const_cast<BYTE*>(bgra),
        &bitmap);
    if (FAILED(hr)) return false;

    ComPtr<IWICBitmapSource> source = bitmap;
    if (outW != srcW || outH != srcH) {
      ComPtr<IWICBitmapScaler> scaler;
      hr = factory_->CreateBitmapScaler(&scaler);
      if (FAILED(hr)) return false;
      hr = scaler->Initialize(
          source.Get(),
          static_cast<UINT>(outW),
          static_cast<UINT>(outH),
          WICBitmapInterpolationModeFant);
      if (FAILED(hr)) return false;
      source = scaler;
    }

    ComPtr<IStream> stream;
    hr = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
    if (FAILED(hr)) return false;

    ComPtr<IWICBitmapEncoder> encoder;
    hr = factory_->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder);
    if (FAILED(hr)) return false;
    hr = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
    if (FAILED(hr)) return false;

    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> props;
    hr = encoder->CreateNewFrame(&frame, &props);
    if (FAILED(hr)) return false;

    PROPBAG2 option{};
    option.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
    VARIANT varValue;
    VariantInit(&varValue);
    varValue.vt = VT_R4;
    varValue.fltVal = static_cast<float>(std::clamp(quality, 30, 95)) / 100.0f;
    props->Write(1, &option, &varValue);

    hr = frame->Initialize(props.Get());
    if (FAILED(hr)) return false;
    hr = frame->SetSize(static_cast<UINT>(outW), static_cast<UINT>(outH));
    if (FAILED(hr)) return false;

    WICPixelFormatGUID pixelFmt = GUID_WICPixelFormat24bppBGR;
    hr = frame->SetPixelFormat(&pixelFmt);
    if (FAILED(hr)) return false;
    hr = frame->WriteSource(source.Get(), nullptr);
    if (FAILED(hr)) return false;
    hr = frame->Commit();
    if (FAILED(hr)) return false;
    hr = encoder->Commit();
    if (FAILED(hr)) return false;

    HGLOBAL hGlobal = nullptr;
    hr = GetHGlobalFromStream(stream.Get(), &hGlobal);
    if (FAILED(hr) || !hGlobal) return false;

    STATSTG stat{};
    hr = stream->Stat(&stat, STATFLAG_NONAME);
    if (FAILED(hr)) return false;
    size_t byteLen = static_cast<size_t>(stat.cbSize.QuadPart);
    void* ptr = GlobalLock(hGlobal);
    if (!ptr) return false;
    outJpeg.assign(static_cast<uint8_t*>(ptr), static_cast<uint8_t*>(ptr) + byteLen);
    GlobalUnlock(hGlobal);
    return true;
  }

  void reset() {
    factory_.Reset();
  }

 private:
  ComPtr<IWICImagingFactory> factory_;
};

// ---------------------------------------------------------------------------
// DXGI Desktop Duplication backend (event-driven DWM stream + hardware dirty rects)
// ---------------------------------------------------------------------------

enum class AcquireStatus {
  GotFrame,
  Timeout,
  NoVisualChange,
  NeedReinit,
  FatalError,
};

struct FrameGrabResult {
  AcquireStatus status = AcquireStatus::Timeout;
  double dirtyRatio = 0.0;
  bool dirtyKnown = false;
  uint8_t grid[kGridTotal]{};
  std::vector<uint8_t> roiBgra; // populated only when needed for encoding
  int roiW = 0;
  int roiH = 0;
  int roiX = 0;
  int roiY = 0;
};

// Encode from the very same BGRA surface as the overview. The desktop input
// transform and the stream's motion filter always refer to the full overview.
void appendZoomView(std::ostringstream& out, WicJpegEncoder& encoder, const FrameGrabResult& grab,
                    const ZoomRegion& req, int viewW, int viewH, const POINT* cursor) {
  out << "{";
  auto fail = [&](const char* error) { out << "\"error\":\"" << error << "\"}"; };
  int x = req.x, y = req.y, w = req.w, h = req.h;
  if (req.mode == "cursor") {
    if (!cursor) return fail("cursor unavailable");
    int cx = cursor->x - grab.roiX, cy = cursor->y - grab.roiY;
    if (cx < 0 || cy < 0 || cx >= grab.roiW || cy >= grab.roiH) return fail("cursor outside captured display");
    cx = static_cast<int>(static_cast<int64_t>(cx) * viewW / grab.roiW);
    cy = static_cast<int>(static_cast<int64_t>(cy) * viewH / grab.roiH);
    w = std::min(384, viewW);
    h = std::min(256, viewH);
    x = std::clamp(cx - w / 2, 0, viewW - w);
    y = std::clamp(cy - h / 2, 0, viewH - h);
    out << "\"cursor\":{\"x\":" << cx << ",\"y\":" << cy << "},";
  } else if (req.mode != "region") {
    return fail("unknown zoom mode");
  }
  if (x < 0 || y < 0 || x >= viewW || y >= viewH || w <= 0 || h <= 0) return fail("invalid region");
  w = std::min(w, viewW - x);
  h = std::min(h, viewH - y);
  const double sx = static_cast<double>(grab.roiW) / viewW;
  const double sy = static_cast<double>(grab.roiH) / viewH;
  const int left = static_cast<int>(std::floor(x * sx));
  const int top = static_cast<int>(std::floor(y * sy));
  const int width = std::min(grab.roiW, static_cast<int>(std::ceil((x + w) * sx))) - left;
  const int height = std::min(grab.roiH, static_cast<int>(std::ceil((y + h) * sy))) - top;
  if (width <= 0 || height <= 0 || static_cast<int64_t>(width) * height > 16 * 1024 * 1024)
    return fail("request a smaller region");
  std::vector<uint8_t> pixels(static_cast<size_t>(width) * height * 4);
  for (int row = 0; row < height; ++row) {
    const size_t offset = (static_cast<size_t>(top + row) * grab.roiW + left) * 4;
    std::memcpy(pixels.data() + static_cast<size_t>(row) * width * 4, grab.roiBgra.data() + offset, width * 4);
  }
  // Prefer native detail. On low-DPI monitors enlarge small controls for readability.
  int targetW = std::min(std::max(width, 2 * w), static_cast<int>(1024.0 * width / std::max(width, height)));
  if (targetW <= 0) return fail("region too narrow");
  std::vector<uint8_t> jpeg;
  int outW = 0, outH = 0;
  if (!encoder.encode(pixels.data(), width, height, width * 4, targetW, 93, jpeg, outW, outH, true))
    return fail("zoom encoding failed");
  out << "\"rect\":{\"x\":" << x << ",\"y\":" << y << ",\"w\":" << w << ",\"h\":" << h
      << "},\"width\":" << outW << ",\"height\":" << outH
      << ",\"jpegBase64\":\"" << base64Encode(jpeg.data(), jpeg.size()) << "\"}";
}

class DxgiDuplicator {
 public:
  int monX = 0;
  int monY = 0;
  int monW = 0;
  int monH = 0;

  bool init() {
    reset();
    D3D_FEATURE_LEVEL featureLevel{};
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    HRESULT hr = D3D11CreateDevice(
        nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags,
        nullptr, 0, D3D11_SDK_VERSION, &device_, &featureLevel, &context_);
    if (FAILED(hr)) return false;

    ComPtr<IDXGIDevice> dxgiDevice;
    if (FAILED(device_.As(&dxgiDevice))) return false;
    ComPtr<IDXGIAdapter> adapter;
    if (FAILED(dxgiDevice->GetAdapter(&adapter))) return false;
    ComPtr<IDXGIOutput> output;
    if (FAILED(adapter->EnumOutputs(0, &output))) return false;

    DXGI_OUTPUT_DESC outDesc{};
    if (FAILED(output->GetDesc(&outDesc))) return false;
    monX = outDesc.DesktopCoordinates.left;
    monY = outDesc.DesktopCoordinates.top;
    monW = outDesc.DesktopCoordinates.right - outDesc.DesktopCoordinates.left;
    monH = outDesc.DesktopCoordinates.bottom - outDesc.DesktopCoordinates.top;

    ComPtr<IDXGIOutput1> output1;
    if (FAILED(output.As(&output1))) return false;
    hr = output1->DuplicateOutput(device_.Get(), &duplication_);
    if (FAILED(hr) || !duplication_) return false;

    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = static_cast<UINT>(monW);
    desc.Height = static_cast<UINT>(monH);
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    hr = device_->CreateTexture2D(&desc, nullptr, &staging_);
    if (FAILED(hr) || !staging_) return false;

    hasCachedSurface_ = false;
    return true;
  }

  void reset() {
    duplication_.Reset();
    staging_.Reset();
    context_.Reset();
    device_.Reset();
    hasCachedSurface_ = false;
  }

  bool hasCachedSurface() const { return hasCachedSurface_; }

  // Acquire next DWM-pushed frame (or timeout), compute dirtyRatio & 32x18 luma grid.
  // If `decideEncode(grid, dirtyRatio)` returns true, copies the ROI BGRA buffer out for WIC encoding.
  template <typename DecideFn>
  AcquireStatus acquireAndInspect(
      int timeoutMs,
      const CaptureRect& roi,
      FrameGrabResult& out,
      DecideFn&& decideEncode) {
    if (!duplication_) return AcquireStatus::NeedReinit;

    DXGI_OUTDUPL_FRAME_INFO frameInfo{};
    ComPtr<IDXGIResource> resource;
    HRESULT hr = duplication_->AcquireNextFrame(static_cast<UINT>(std::max(1, timeoutMs)), &frameInfo, &resource);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
      return AcquireStatus::Timeout;
    }
    if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_INVALID_CALL) {
      return AcquireStatus::NeedReinit;
    }
    if (FAILED(hr)) {
      return AcquireStatus::NeedReinit;
    }

    struct ReleaseGuard {
      IDXGIOutputDuplication* dup;
      ~ReleaseGuard() { if (dup) dup->ReleaseFrame(); }
    } releaseGuard{duplication_.Get()};

    // Pointer-only update without any desktop pixel update:
    if (hasCachedSurface_ && frameInfo.LastPresentTime.QuadPart == 0 && frameInfo.TotalMetadataBufferSize == 0) {
      return AcquireStatus::NoVisualChange;
    }

    int roiRelX = std::clamp(roi.x - monX, 0, std::max(0, monW - 1));
    int roiRelY = std::clamp(roi.y - monY, 0, std::max(0, monH - 1));
    int roiW = std::clamp(roi.w, 1, monW - roiRelX);
    int roiH = std::clamp(roi.h, 1, monH - roiRelY);

    double dirtyRatio = 1.0;
    bool dirtyKnown = false;
    if (hasCachedSurface_ && frameInfo.TotalMetadataBufferSize > 0) {
      metaBuf_.resize(frameInfo.TotalMetadataBufferSize);
      UINT dirtyBytes = 0;
      UINT moveBytes = 0;
      uint64_t dirtyPixels = 0;
      if (SUCCEEDED(duplication_->GetFrameDirtyRects(
              static_cast<UINT>(metaBuf_.size()),
              reinterpret_cast<RECT*>(metaBuf_.data()),
              &dirtyBytes))) {
        size_t count = dirtyBytes / sizeof(RECT);
        const RECT* rects = reinterpret_cast<const RECT*>(metaBuf_.data());
        for (size_t i = 0; i < count; ++i) {
          int ix1 = std::max(roiRelX, static_cast<int>(rects[i].left));
          int iy1 = std::max(roiRelY, static_cast<int>(rects[i].top));
          int ix2 = std::min(roiRelX + roiW, static_cast<int>(rects[i].right));
          int iy2 = std::min(roiRelY + roiH, static_cast<int>(rects[i].bottom));
          if (ix2 > ix1 && iy2 > iy1) {
            dirtyPixels += static_cast<uint64_t>(ix2 - ix1) * static_cast<uint64_t>(iy2 - iy1);
          }
        }
        dirtyKnown = true;
      }
      if (SUCCEEDED(duplication_->GetFrameMoveRects(
              static_cast<UINT>(metaBuf_.size()),
              reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(metaBuf_.data()),
              &moveBytes))) {
        size_t count = moveBytes / sizeof(DXGI_OUTDUPL_MOVE_RECT);
        const auto* moves = reinterpret_cast<const DXGI_OUTDUPL_MOVE_RECT*>(metaBuf_.data());
        for (size_t i = 0; i < count; ++i) {
          const RECT& r = moves[i].DestinationRect;
          int ix1 = std::max(roiRelX, static_cast<int>(r.left));
          int iy1 = std::max(roiRelY, static_cast<int>(r.top));
          int ix2 = std::min(roiRelX + roiW, static_cast<int>(r.right));
          int iy2 = std::min(roiRelY + roiH, static_cast<int>(r.bottom));
          if (ix2 > ix1 && iy2 > iy1) {
            dirtyPixels += static_cast<uint64_t>(ix2 - ix1) * static_cast<uint64_t>(iy2 - iy1);
          }
        }
        dirtyKnown = true;
      }
      if (dirtyKnown) {
        double denom = static_cast<double>(std::max(1, roiW * roiH));
        dirtyRatio = std::min(1.0, static_cast<double>(dirtyPixels) / denom);
      }
    }

    ComPtr<ID3D11Texture2D> gpuTex;
    if (FAILED(resource.As(&gpuTex))) return AcquireStatus::NeedReinit;
    context_->CopyResource(staging_.Get(), gpuTex.Get());
    hasCachedSurface_ = true;

    return inspectStagingSurface(roi, roiRelX, roiRelY, roiW, roiH, dirtyRatio, dirtyKnown, out, decideEncode);
  }

  // Re-read the cached staging texture without waiting for a new DWM frame (used for instant snapshot on static screen).
  bool readCachedRoi(const CaptureRect& roi, FrameGrabResult& out) {
    if (!hasCachedSurface_ || !staging_) return false;
    int roiRelX = std::clamp(roi.x - monX, 0, std::max(0, monW - 1));
    int roiRelY = std::clamp(roi.y - monY, 0, std::max(0, monH - 1));
    int roiW = std::clamp(roi.w, 1, monW - roiRelX);
    int roiH = std::clamp(roi.h, 1, monH - roiRelY);
    auto st = inspectStagingSurface(roi, roiRelX, roiRelY, roiW, roiH, 0.0, false, out, [](const uint8_t*, double) { return true; });
    return st == AcquireStatus::GotFrame;
  }

 private:
  template <typename DecideFn>
  AcquireStatus inspectStagingSurface(
      const CaptureRect& roi,
      int roiRelX,
      int roiRelY,
      int roiW,
      int roiH,
      double dirtyRatio,
      bool dirtyKnown,
      FrameGrabResult& out,
      DecideFn&& decideEncode) {
    D3D11_MAPPED_SUBRESOURCE mapped{};
    HRESULT hr = context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) return AcquireStatus::NeedReinit;

    struct UnmapGuard {
      ID3D11DeviceContext* ctx;
      ID3D11Texture2D* tex;
      ~UnmapGuard() { ctx->Unmap(tex, 0); }
    } unmapGuard{context_.Get(), staging_.Get()};

    const uint8_t* base = static_cast<const uint8_t*>(mapped.pData);
    computeLumaGrid(base, static_cast<int>(mapped.RowPitch), roiRelX, roiRelY, roiW, roiH, out.grid);
    out.dirtyRatio = dirtyRatio;
    out.dirtyKnown = dirtyKnown;
    out.roiX = monX + roiRelX;
    out.roiY = monY + roiRelY;
    out.roiW = roiW;
    out.roiH = roiH;

    if (decideEncode(out.grid, dirtyRatio)) {
      out.roiBgra.resize(static_cast<size_t>(roiW) * static_cast<size_t>(roiH) * 4);
      for (int row = 0; row < roiH; ++row) {
        const uint8_t* srcRow = base + static_cast<size_t>(roiRelY + row) * static_cast<size_t>(mapped.RowPitch) + static_cast<size_t>(roiRelX) * 4;
        uint8_t* dstRow = out.roiBgra.data() + static_cast<size_t>(row) * static_cast<size_t>(roiW) * 4;
        std::memcpy(dstRow, srcRow, static_cast<size_t>(roiW) * 4);
      }
    } else {
      out.roiBgra.clear();
    }
    out.status = AcquireStatus::GotFrame;
    return AcquireStatus::GotFrame;
  }

  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<IDXGIOutputDuplication> duplication_;
  ComPtr<ID3D11Texture2D> staging_;
  std::vector<uint8_t> metaBuf_;
  bool hasCachedSurface_ = false;
};

// ---------------------------------------------------------------------------
// WGC single-window capturer (per-hwnd, works while occluded)
// ---------------------------------------------------------------------------

class WgcWindowCapturer {
 public:
  HWND hwnd = nullptr;
  int width = 0;
  int height = 0;

  bool start(HWND target, std::string& err) {
    close();
    try {
      using namespace winrt::Windows::Graphics;
      using namespace winrt::Windows::Graphics::Capture;
      using namespace winrt::Windows::Graphics::DirectX;
      using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
      winrt::com_ptr<ID3D11Device> d3d;
      winrt::com_ptr<ID3D11DeviceContext> ctx;
      HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                     nullptr, 0, D3D11_SDK_VERSION, d3d.put(), nullptr, ctx.put());
      if (FAILED(hr) || !d3d || !ctx) {
        err = "D3D11CreateDevice failed";
        return false;
      }
      d3d_ = d3d;
      ctx_ = ctx;
      winrt::com_ptr<IDXGIDevice> dxgiDevice;
      winrt::check_hresult(d3d_->QueryInterface(IID_PPV_ARGS(dxgiDevice.put())));
      ::IInspectable* rawDevice = nullptr;
      winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), &rawDevice));
      winrt::attach_abi(device_, rawDevice);

      auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
      GraphicsCaptureItem item{nullptr};
      winrt::check_hresult(interop->CreateForWindow(
          target, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
      item_ = item;
      auto size = item_.Size();
      width = size.Width;
      height = size.Height;
      if (width <= 0 || height <= 0) {
        err = "window has empty capture size";
        close();
        return false;
      }
      pool_ = Direct3D11CaptureFramePool::CreateFreeThreaded(
          device_, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size);
      token_ = pool_.FrameArrived([this](Direct3D11CaptureFramePool const&, winrt::Windows::Foundation::IInspectable const&) {
        {
          std::lock_guard<std::mutex> lock(mu_);
          available_ = true;
        }
        cv_.notify_all();
      });
      session_ = pool_.CreateCaptureSession(item_);
      session_.IsCursorCaptureEnabled(false);
      try {
        session_.IsBorderRequired(false);
      } catch (...) {
        // Border suppression needs a newer Windows build; ignore when unavailable.
      }
      if (!createStaging(width, height)) {
        err = "failed to create WGC staging texture";
        close();
        return false;
      }
      session_.StartCapture();
      hwnd = target;
      return true;
    } catch (winrt::hresult_error const& e) {
      err = winrt::to_string(e.message());
      close();
      return false;
    } catch (std::exception const& e) {
      err = e.what();
      close();
      return false;
    } catch (...) {
      err = "unknown WGC initialization error";
      close();
      return false;
    }
  }

  void close() {
    try {
      if (pool_) pool_.FrameArrived(token_);
    } catch (...) {}
    try {
      if (session_) session_.Close();
    } catch (...) {}
    try {
      if (pool_) pool_.Close();
    } catch (...) {}
    session_ = nullptr;
    pool_ = nullptr;
    item_ = nullptr;
    device_ = nullptr;
    staging_ = nullptr;
    ctx_ = nullptr;
    d3d_ = nullptr;
    hwnd = nullptr;
    width = 0;
    height = 0;
    {
      std::lock_guard<std::mutex> lock(mu_);
      available_ = false;
    }
  }

  bool active() const { return hwnd != nullptr; }

  bool waitForFrame(int timeoutMs) {
    std::unique_lock<std::mutex> lock(mu_);
    return cv_.wait_for(lock, std::chrono::milliseconds(std::max(1, timeoutMs)), [this] { return available_; });
  }

  template <typename DecideFn>
  AcquireStatus grab(FrameGrabResult& out, DecideFn&& decide) {
    using namespace winrt::Windows::Graphics::Capture;
    Direct3D11CaptureFrame frame{nullptr};
    try {
      frame = pool_.TryGetNextFrame();
    } catch (...) {
      return AcquireStatus::NeedReinit;
    }
    if (!frame) {
      std::lock_guard<std::mutex> lock(mu_);
      available_ = false;
      return AcquireStatus::Timeout;
    }
    struct FrameGuard {
      Direct3D11CaptureFrame f;
      ~FrameGuard() {
        try {
          if (f) f.Close();
        } catch (...) {}
      }
    } guard{frame};
    {
      std::lock_guard<std::mutex> lock(mu_);
      available_ = false;
    }
    auto cs = frame.ContentSize();
    if (cs.Width <= 0 || cs.Height <= 0) return AcquireStatus::NoVisualChange;
    if (static_cast<int>(cs.Width) != width || static_cast<int>(cs.Height) != height) {
      try {
        pool_.Recreate(device_, winrt::Windows::Graphics::DirectX::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, cs);
        width = static_cast<int>(cs.Width);
        height = static_cast<int>(cs.Height);
        if (!createStaging(width, height)) return AcquireStatus::NeedReinit;
      } catch (...) {
        return AcquireStatus::NeedReinit;
      }
    }
    auto surface = frame.Surface();
    winrt::com_ptr<ID3D11Texture2D> texture;
    try {
      auto dxgiAccess = surface.as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
      winrt::check_hresult(dxgiAccess->GetInterface(IID_PPV_ARGS(texture.put())));
    } catch (...) {
      return AcquireStatus::NeedReinit;
    }
    ctx_->CopyResource(staging_.get(), texture.get());
    return fromStaging(out, decide);
  }

  template <typename DecideFn>
  AcquireStatus grabCached(FrameGrabResult& out, DecideFn&& decide) {
    if (!staging_) return AcquireStatus::Timeout;
    return fromStaging(out, decide);
  }

 private:
  bool createStaging(int w, int h) {
    staging_ = nullptr;
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = static_cast<UINT>(w);
    desc.Height = static_cast<UINT>(h);
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    return SUCCEEDED(d3d_->CreateTexture2D(&desc, nullptr, staging_.put()));
  }

  template <typename DecideFn>
  AcquireStatus fromStaging(FrameGrabResult& out, DecideFn&& decide) {
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(ctx_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped))) return AcquireStatus::NeedReinit;
    struct UnmapGuard {
      ID3D11DeviceContext* ctx;
      ID3D11Texture2D* tex;
      ~UnmapGuard() { ctx->Unmap(tex, 0); }
    } unmapGuard{ctx_.get(), staging_.get()};
    const uint8_t* base = static_cast<const uint8_t*>(mapped.pData);
    computeLumaGrid(base, static_cast<int>(mapped.RowPitch), 0, 0, width, height, out.grid);
    out.dirtyRatio = 0.0;
    out.dirtyKnown = false;
    out.roiX = 0;
    out.roiY = 0;
    out.roiW = width;
    out.roiH = height;
    if (decide(out.grid, 0.0)) {
      out.roiBgra.resize(static_cast<size_t>(width) * static_cast<size_t>(height) * 4);
      for (int row = 0; row < height; ++row) {
        const uint8_t* srcRow = base + static_cast<size_t>(row) * static_cast<size_t>(mapped.RowPitch);
        uint8_t* dstRow = out.roiBgra.data() + static_cast<size_t>(row) * static_cast<size_t>(width) * 4;
        std::memcpy(dstRow, srcRow, static_cast<size_t>(width) * 4);
      }
    } else {
      out.roiBgra.clear();
    }
    out.status = AcquireStatus::GotFrame;
    return AcquireStatus::GotFrame;
  }

  winrt::com_ptr<ID3D11Device> d3d_;
  winrt::com_ptr<ID3D11DeviceContext> ctx_;
  winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice device_{nullptr};
  winrt::Windows::Graphics::Capture::GraphicsCaptureItem item_{nullptr};
  winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool pool_{nullptr};
  winrt::Windows::Graphics::Capture::GraphicsCaptureSession session_{nullptr};
  winrt::event_token token_{};
  winrt::com_ptr<ID3D11Texture2D> staging_;
  std::mutex mu_;
  std::condition_variable cv_;
  bool available_ = false;
};

// ---------------------------------------------------------------------------
// GDI BitBlt fallback capturer (used only if DXGI Desktop Duplication is unavailable)
// ---------------------------------------------------------------------------

class GdiCapturer {
 public:
  int monX = 0;
  int monY = 0;
  int monW = 1920;
  int monH = 1080;

  void refreshBounds() {
    monX = 0;
    monY = 0;
    monW = std::max(1, GetSystemMetrics(SM_CXSCREEN));
    monH = std::max(1, GetSystemMetrics(SM_CYSCREEN));
  }

  template <typename DecideFn>
  bool grab(const CaptureRect& roi, FrameGrabResult& out, DecideFn&& decideEncode) {
    int roiW = std::max(1, roi.w);
    int roiH = std::max(1, roi.h);
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    HDC memDc = CreateCompatibleDC(screenDc);
    if (!memDc) { ReleaseDC(nullptr, screenDc); return false; }

    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = roiW;
    bmi.bmiHeader.biHeight = -roiH; // top-down
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    void* bits = nullptr;
    HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dib || !bits) {
      if (dib) DeleteObject(dib);
      DeleteDC(memDc);
      ReleaseDC(nullptr, screenDc);
      return false;
    }

    HGDIOBJ old = SelectObject(memDc, dib);
    BOOL ok = BitBlt(memDc, 0, 0, roiW, roiH, screenDc, roi.x, roi.y, SRCCOPY | CAPTUREBLT);
    if (ok) {
      const uint8_t* px = static_cast<const uint8_t*>(bits);
      computeLumaGrid(px, roiW * 4, 0, 0, roiW, roiH, out.grid);
      out.dirtyRatio = 0.0;
      out.dirtyKnown = false;
      out.roiX = roi.x;
      out.roiY = roi.y;
      out.roiW = roiW;
      out.roiH = roiH;
      if (decideEncode(out.grid, 0.0)) {
        out.roiBgra.assign(px, px + static_cast<size_t>(roiW) * static_cast<size_t>(roiH) * 4);
      } else {
        out.roiBgra.clear();
      }
      out.status = AcquireStatus::GotFrame;
    }
    SelectObject(memDc, old);
    DeleteObject(dib);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);
    return ok != FALSE;
  }
};

// ---------------------------------------------------------------------------
// Non-injected low-level input observer (WH_MOUSE_LL / WH_KEYBOARD_LL)
// Filters LLMHF_INJECTED/LOWER_IL_INJECTED and LLKHF_INJECTED/LOWER_IL_INJECTED.
// Events that pass the filter are reported as non-injected input; the hook does
// not claim they are guaranteed physical human input.
// ---------------------------------------------------------------------------

constexpr uint32_t kHumanEventQueueCap = 256;
constexpr double kHumanMoveThresholdPx = 12.0;
constexpr int64_t kHumanMoveThrottleMs = 120;
constexpr int64_t kEmergencyDoubleEscMs = 1000;
constexpr UINT kHookStopMessage = WM_APP + 71;

enum HumanEventKind : uint8_t {
  kHumanMouseMove = 1,
  kHumanMouseDown = 2,
  kHumanMouseWheel = 3,
  kHumanKeyDown = 4,
  kHumanEmergencyStop = 5,
};

enum HumanKeyCategory : uint8_t {
  kKeyEscape = 1,
  kKeyEnter = 2,
  kKeySpace = 3,
  kKeyArrow = 4,
  kKeyShortcut = 5,
  kKeyPrintable = 6,
  kKeyModifier = 7,
  kKeyOther = 8,
};

struct HumanInputEvent {
  uint8_t kind = 0;
  uint8_t scope = 0; // 0 = desktop, 1 = window
  int32_t x = -1;
  int32_t y = -1;
  int32_t button = 0;
  uint8_t keyCategory = 0;
  uint16_t vk = 0;
  int64_t tMs = 0;
  uint64_t epoch = 0;
  uintptr_t fgHwnd = 0;
  uint32_t fgPid = 0;
  bool agentUi = false;
};

HumanInputEvent g_humanEventQueue[kHumanEventQueueCap];
std::atomic<uint32_t> g_humanQueueWrite{0};
std::atomic<uint32_t> g_humanQueueRead{0};
std::atomic<uint64_t> g_humanQueueDropped{0};
std::atomic<bool> g_humanWatchActive{false};
std::atomic<int> g_humanWatchScope{0};
std::atomic<uintptr_t> g_humanWatchTargetRoot{0};
HANDLE g_humanWakeEvent = nullptr;
std::atomic<bool> g_humanEmitterRunning{false};

// A background thread can retain an active window and a focused control while
// another application receives keystrokes. Only inspect the foreground queue.
const char* agentUiReason(HWND hwnd, bool focus) {
  if (!hwnd) return nullptr;
  HWND root = GetAncestor(hwnd, GA_ROOT);
  if (!root) root = hwnd;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  const std::string process = processNameForPid(pid);
  if (_stricmp(process.c_str(), "realtime-overlay") == 0)
    return focus ? "focus_overlay" : "foreground_overlay";
  if (_stricmp(process.c_str(), "DeepSeek Harness") == 0)
    return focus ? "focus_agent_process" : "foreground_agent_process";
  wchar_t cls[128]{};
  if (GetClassNameW(root, cls, 128) && wcsstr(cls, L"DshRealtimeOverlay"))
    return focus ? "focus_overlay" : "foreground_overlay";
  wchar_t title[256]{};
  if (GetWindowTextW(root, title, 256) && wcsstr(title, L"DeepSeek Harness"))
    return focus ? "focus_agent_title" : "foreground_agent_title";
  return nullptr;
}

struct KeyboardTarget {
  HWND foreground = nullptr;
  HWND focus = nullptr;
  const char* error = nullptr;
  const char* reason = nullptr;
};

KeyboardTarget keyboardTarget() {
  HWND fg = GetForegroundWindow();
  if (!fg) return {nullptr, nullptr, "TARGET_MISMATCH", "no_foreground"};
  if (const char* reason = agentUiReason(fg, false))
    return {fg, nullptr, "TARGET_IS_AGENT_UI", reason};
  GUITHREADINFO info{};
  info.cbSize = sizeof(info);
  if (!GetGUIThreadInfo(0, &info))
    return {fg, nullptr, "TARGET_MISMATCH", "foreground_queue_unavailable"};
  if (info.hwndActive != fg)
    return {fg, nullptr, "TARGET_MISMATCH", "foreground_changing"};
  HWND focus = info.hwndFocus;
  if (!focus || !IsWindow(focus))
    return {fg, nullptr, "TARGET_MISMATCH", "no_keyboard_focus"};
  if (focus != fg) {
    if (const char* reason = agentUiReason(focus, true))
      return {fg, focus, "TARGET_IS_AGENT_UI", reason};
    if (GetAncestor(focus, GA_ROOT) != fg)
      return {fg, focus, "TARGET_MISMATCH", "focus_outside_foreground"};
  }
  if (GetForegroundWindow() != fg)
    return {fg, focus, "TARGET_MISMATCH", "foreground_changed"};
  return {fg, focus};
}
std::mutex g_watchLifecycleMutex;
std::thread g_hookThread;
std::thread g_humanEmitterThread;
DWORD g_hookThreadId = 0;
std::mutex g_hookStartMutex;
std::condition_variable g_hookStartCv;
bool g_hookStartDone = false;
bool g_hookStartOk = false;

struct HookThreadState {
  bool hasMousePos = false;
  int lastMouseX = 0;
  int lastMouseY = 0;
  double accumDist = 0.0;
  int64_t lastMoveEmitMs = 0;
  int64_t lastEscDownMs = 0;
  bool keyDown[256]{};
};
HookThreadState g_hookState;

void resetHookThreadState() {
  g_hookState.hasMousePos = false;
  g_hookState.lastMouseX = 0;
  g_hookState.lastMouseY = 0;
  g_hookState.accumDist = 0.0;
  g_hookState.lastMoveEmitMs = 0;
  g_hookState.lastEscDownMs = 0;
  std::memset(g_hookState.keyDown, 0, sizeof(g_hookState.keyDown));
}

bool mapPhysicalToImage(int px, int py, int& outX, int& outY) {
  CaptureRect roi;
  int fw = 0;
  int fh = 0;
  {
    std::unique_lock<std::mutex> lock(g_roiMutex, std::try_to_lock);
    if (!lock.owns_lock()) return false;
    roi = g_activeRoi;
    fw = g_activeFrameW;
    fh = g_activeFrameH;
  }
  if (roi.w < 1 || roi.h < 1 || fw < 1 || fh < 1) return false;
  double cx = static_cast<double>(px - roi.x) / static_cast<double>(std::max(1, roi.w - 1));
  double cy = static_cast<double>(py - roi.y) / static_cast<double>(std::max(1, roi.h - 1));
  cx = std::clamp(cx, 0.0, 1.0);
  cy = std::clamp(cy, 0.0, 1.0);
  outX = static_cast<int>(std::llround(cx * static_cast<double>(std::max(0, fw - 1))));
  outY = static_cast<int>(std::llround(cy * static_cast<double>(std::max(0, fh - 1))));
  return true;
}

struct HookForegroundInfo {
  uintptr_t hwnd = 0;
  uint32_t pid = 0;
  bool agentUi = false;
};

// Classify the actual recipient, not every ancestor of the host process.
// A launcher such as explorer.exe also owns unrelated windows (e.g. Snap Assist).
HookForegroundInfo hookForegroundInfo(HWND recipient = nullptr) {
  HookForegroundInfo info;
  HWND hwnd = recipient ? recipient : GetForegroundWindow();
  if (!hwnd) return info;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  info.hwnd = reinterpret_cast<uintptr_t>(hwnd);
  info.pid = static_cast<uint32_t>(pid);
  info.agentUi = agentUiReason(hwnd, false) != nullptr;
  return info;
}
// Called from hook callbacks and the command thread only through atomic state.
bool enqueueHumanEvent(
    HumanEventKind kind,
    int scope,
    int x,
    int y,
    int button,
    HumanKeyCategory keyCategory,
    uint16_t vk,
    int64_t tMs,
    const HookForegroundInfo& fg) {
  uint32_t w = g_humanQueueWrite.load(std::memory_order_relaxed);
  uint32_t r = g_humanQueueRead.load(std::memory_order_acquire);
  if (w - r >= kHumanEventQueueCap) {
    g_humanQueueDropped.fetch_add(1, std::memory_order_relaxed);
    return false;
  }
  HumanInputEvent ev;
  ev.kind = static_cast<uint8_t>(kind);
  ev.scope = static_cast<uint8_t>(scope);
  ev.x = x;
  ev.y = y;
  ev.button = button;
  ev.keyCategory = static_cast<uint8_t>(keyCategory);
  ev.vk = vk;
  ev.tMs = tMs;
  ev.fgHwnd = fg.hwnd;
  ev.fgPid = fg.pid;
  ev.agentUi = fg.agentUi;
  // Mouse movement and agent-UI chat interaction are context, not a takeover: keep the action epoch.
  if (kind != kHumanMouseMove && !fg.agentUi) {
    ev.epoch = g_controlEpoch.fetch_add(1, std::memory_order_acq_rel) + 1;
  } else {
    ev.epoch = g_controlEpoch.load(std::memory_order_acquire);
  }
  g_humanEventQueue[w % kHumanEventQueueCap] = ev;
  g_humanQueueWrite.store(w + 1, std::memory_order_release);
  if (g_humanWakeEvent) SetEvent(g_humanWakeEvent);
  return true;
}

const char* humanButtonName(int button) {
  switch (button) {
    case 1: return "left";
    case 2: return "right";
    case 3: return "middle";
    case 4: return "x1";
    case 5: return "x2";
    case 6: return "wheel_up";
    case 7: return "wheel_down";
    case 8: return "wheel_left";
    case 9: return "wheel_right";
    default: return "unknown";
  }
}

const char* humanKeyCategoryName(uint8_t category) {
  switch (category) {
    case kKeyEscape: return "escape";
    case kKeyEnter: return "enter";
    case kKeySpace: return "space";
    case kKeyArrow: return "arrow";
    case kKeyShortcut: return "shortcut";
    case kKeyPrintable: return "printable_key";
    case kKeyModifier: return "modifier";
    case kKeyOther: return "other_key";
    default: return "other_key";
  }
}

std::string hookKeyName(uint16_t vk) {
  switch (vk) {
    case VK_TAB: return "tab";
    case VK_BACK: return "backspace";
    case VK_DELETE: return "delete";
    case VK_INSERT: return "insert";
    case VK_HOME: return "home";
    case VK_END: return "end";
    case VK_PRIOR: return "pageup";
    case VK_NEXT: return "pagedown";
    case VK_CAPITAL: return "capslock";
    case VK_SNAPSHOT: return "printscreen";
    case VK_PAUSE: return "pause";
    case VK_SCROLL: return "scrolllock";
    case VK_LEFT: return "left";
    case VK_RIGHT: return "right";
    case VK_UP: return "up";
    case VK_DOWN: return "down";
    default: break;
  }
  if (vk >= VK_F1 && vk <= VK_F24) return "f" + std::to_string(vk - VK_F1 + 1);
  return "key_" + std::to_string(vk);
}

std::string hookModifierName(uint16_t vk) {
  if (vk == VK_SHIFT || vk == VK_LSHIFT || vk == VK_RSHIFT) return "shift";
  if (vk == VK_CONTROL || vk == VK_LCONTROL || vk == VK_RCONTROL) return "ctrl";
  if (vk == VK_MENU || vk == VK_LMENU || vk == VK_RMENU) return "alt";
  if (vk == VK_LWIN || vk == VK_RWIN) return "win";
  return "modifier";
}

void emitHumanInputEvent(const HumanInputEvent& ev) {
  std::ostringstream oss;
  oss << "{\"event\":\"human_input\",\"kind\":\"";
  switch (ev.kind) {
    case kHumanMouseMove: oss << "mouse_move"; break;
    case kHumanMouseDown: oss << "mouse_down"; break;
    case kHumanMouseWheel: oss << "mouse_wheel"; break;
    case kHumanKeyDown: oss << "key_down"; break;
    case kHumanEmergencyStop: oss << "emergency_stop"; break;
    default: oss << "unknown"; break;
  }
  oss << "\",\"scope\":\"" << (ev.scope == 1 ? "window" : "desktop")
      << "\",\"tMs\":" << ev.tMs
      << ",\"epoch\":" << ev.epoch;
  if (ev.kind == kHumanMouseMove || ev.kind == kHumanMouseDown || ev.kind == kHumanMouseWheel) {
    if (ev.kind == kHumanMouseDown || ev.kind == kHumanMouseWheel) {
      oss << ",\"button\":\"" << humanButtonName(ev.button) << "\"";
    }
    if (ev.x >= 0 && ev.y >= 0) oss << ",\"x\":" << ev.x << ",\"y\":" << ev.y;
  } else if (ev.kind == kHumanKeyDown) {
    oss << ",\"key\":\"" << humanKeyCategoryName(ev.keyCategory) << "\"";
    if (ev.keyCategory == kKeyArrow) {
      oss << ",\"detail\":\"" << hookKeyName(ev.vk) << "\"";
    } else if (ev.keyCategory == kKeyModifier) {
      oss << ",\"detail\":\"" << hookModifierName(ev.vk) << "\"";
    } else if (ev.keyCategory == kKeyOther) {
      oss << ",\"detail\":\"" << hookKeyName(ev.vk) << "\"";
    }
  } else if (ev.kind == kHumanEmergencyStop) {
    oss << ",\"key\":\"escape\"";
  }
  std::string fgTitle;
  std::string fgProcess;
  if (ev.fgHwnd != 0) {
    HWND h = reinterpret_cast<HWND>(ev.fgHwnd);
    if (IsWindow(h)) {
      int len = GetWindowTextLengthW(h);
      if (len > 0) {
        std::wstring title(static_cast<size_t>(len) + 1, L'\0');
        GetWindowTextW(h, &title[0], len + 1);
        title.resize(static_cast<size_t>(len));
        fgTitle = wideToUtf8(title);
      }
    }
  }
  if (ev.fgPid != 0) fgProcess = processNameForPid(static_cast<DWORD>(ev.fgPid));
  oss << ",\"agentUi\":" << (ev.agentUi ? "true" : "false");
  if (ev.fgHwnd != 0) oss << ",\"fgHwnd\":\"" << ev.fgHwnd << "\"";
  if (ev.fgPid != 0) oss << ",\"fgPid\":" << ev.fgPid;
  if (!fgProcess.empty()) oss << ",\"fgProcess\":\"" << jsonEscape(fgProcess) << "\"";
  if (!fgTitle.empty()) oss << ",\"fgTitle\":\"" << jsonEscape(fgTitle) << "\"";
  oss << "}";
  emitJsonLine(oss.str());
}

void humanInputEmitterLoop() {
  while (true) {
    uint32_t r = g_humanQueueRead.load(std::memory_order_relaxed);
    uint32_t w = g_humanQueueWrite.load(std::memory_order_acquire);
    while (r < w) {
      HumanInputEvent ev = g_humanEventQueue[r % kHumanEventQueueCap];
      g_humanQueueRead.store(r + 1, std::memory_order_release);
      emitHumanInputEvent(ev);
      ++r;
    }
    if (!g_humanEmitterRunning.load(std::memory_order_acquire)) {
      uint32_t r2 = g_humanQueueRead.load(std::memory_order_relaxed);
      uint32_t w2 = g_humanQueueWrite.load(std::memory_order_acquire);
      if (r2 >= w2) break;
      continue;
    }
    if (g_humanWakeEvent) WaitForSingleObject(g_humanWakeEvent, 30);
  }
}

bool hookIsModifierVk(WORD vk) {
  return vk == VK_SHIFT || vk == VK_LSHIFT || vk == VK_RSHIFT ||
         vk == VK_CONTROL || vk == VK_LCONTROL || vk == VK_RCONTROL ||
         vk == VK_MENU || vk == VK_LMENU || vk == VK_RMENU ||
         vk == VK_LWIN || vk == VK_RWIN;
}

int hookCurrentModifiers() {
  int mods = 0;
  if (GetAsyncKeyState(VK_CONTROL) & 0x8000) mods |= 1;
  if (GetAsyncKeyState(VK_MENU) & 0x8000) mods |= 2;
  if (GetAsyncKeyState(VK_SHIFT) & 0x8000) mods |= 4;
  if ((GetAsyncKeyState(VK_LWIN) & 0x8000) || (GetAsyncKeyState(VK_RWIN) & 0x8000)) mods |= 8;
  return mods;
}

bool hookIsPrintableVk(WORD vk) {
  if (vk >= '0' && vk <= '9') return true;
  if (vk >= 'A' && vk <= 'Z') return true;
  if (vk >= VK_NUMPAD0 && vk <= VK_DIVIDE) return true;
  if (vk >= VK_OEM_1 && vk <= VK_OEM_102) return true;
  return false;
}

bool hookPointInsideTargetRoot(POINT pt, HWND targetRoot) {
  if (!targetRoot || !IsWindow(targetRoot)) return false;
  HWND hit = WindowFromPoint(pt);
  if (!hit) return false;
  HWND root = GetAncestor(hit, GA_ROOT);
  return root == targetRoot;
}

void enqueueMouseEvent(int scope, HumanEventKind kind, int button, POINT pt, int64_t tMs, const HookForegroundInfo& fg) {
  int ix = -1, iy = -1;
  mapPhysicalToImage(pt.x, pt.y, ix, iy);
  enqueueHumanEvent(kind, scope, ix, iy, button, static_cast<HumanKeyCategory>(0), 0, tMs, fg);
}

LRESULT CALLBACK lowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode < 0) return CallNextHookEx(nullptr, nCode, wParam, lParam);
  if (!g_humanWatchActive.load(std::memory_order_relaxed)) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  const MSLLHOOKSTRUCT* ms = reinterpret_cast<const MSLLHOOKSTRUCT*>(lParam);
  if ((ms->flags & LLMHF_INJECTED) != 0 || (ms->flags & LLMHF_LOWER_IL_INJECTED) != 0) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  int64_t t = nowMs();
  POINT pt = ms->pt;
  if (wParam == WM_MOUSEMOVE && g_actionActive.load(std::memory_order_relaxed)) {
    int64_t until = g_ownMoveUntilMs.load(std::memory_order_relaxed);
    if (t <= until) {
      int ox = g_ownMoveX.load(std::memory_order_relaxed);
      int oy = g_ownMoveY.load(std::memory_order_relaxed);
      if (std::abs(pt.x - ox) <= 4 && std::abs(pt.y - oy) <= 4) {
        return CallNextHookEx(nullptr, nCode, wParam, lParam);
      }
    }
  }
  int scope = g_humanWatchScope.load(std::memory_order_relaxed);
  HWND targetRoot = reinterpret_cast<HWND>(g_humanWatchTargetRoot.load(std::memory_order_relaxed));
  if (scope == 1 && !hookPointInsideTargetRoot(pt, targetRoot)) {
    g_hookState.hasMousePos = false;
    g_hookState.accumDist = 0.0;
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  // A click can land on the other half of a split screen before Windows
  // activates it. Use the hit window for the takeover decision.
  HWND hit = wParam == WM_MOUSEMOVE ? nullptr : WindowFromPoint(pt);
  HookForegroundInfo fg = hookForegroundInfo(hit ? GetAncestor(hit, GA_ROOT) : nullptr);
  if (wParam == WM_MOUSEMOVE) {
    if (!g_hookState.hasMousePos) {
      g_hookState.hasMousePos = true;
      g_hookState.lastMouseX = pt.x;
      g_hookState.lastMouseY = pt.y;
      g_hookState.accumDist = 0.0;
    } else {
      double dx = static_cast<double>(pt.x - g_hookState.lastMouseX);
      double dy = static_cast<double>(pt.y - g_hookState.lastMouseY);
      g_hookState.accumDist += std::sqrt(dx * dx + dy * dy);
      g_hookState.lastMouseX = pt.x;
      g_hookState.lastMouseY = pt.y;
      if (g_hookState.accumDist >= kHumanMoveThresholdPx &&
          (t - g_hookState.lastMoveEmitMs) >= kHumanMoveThrottleMs) {
        g_hookState.accumDist = 0.0;
        g_hookState.lastMoveEmitMs = t;
        enqueueMouseEvent(scope, kHumanMouseMove, 0, pt, t, fg);
      }
    }
  } else if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN ||
             wParam == WM_MBUTTONDOWN || wParam == WM_XBUTTONDOWN) {
    int button = 1;
    if (wParam == WM_RBUTTONDOWN) button = 2;
    else if (wParam == WM_MBUTTONDOWN) button = 3;
    else if (wParam == WM_XBUTTONDOWN) button = (HIWORD(ms->mouseData) == 1) ? 4 : 5;
    g_hookState.hasMousePos = true;
    g_hookState.lastMouseX = pt.x;
    g_hookState.lastMouseY = pt.y;
    g_hookState.accumDist = 0.0;
    enqueueMouseEvent(scope, kHumanMouseDown, button, pt, t, fg);
  } else if (wParam == WM_MOUSEWHEEL) {
    short delta = static_cast<short>(HIWORD(ms->mouseData));
    int button = delta >= 0 ? 6 : 7;
    g_hookState.accumDist = 0.0;
    enqueueMouseEvent(scope, kHumanMouseWheel, button, pt, t, fg);
  } else if (wParam == WM_MOUSEHWHEEL) {
    short delta = static_cast<short>(HIWORD(ms->mouseData));
    int button = delta >= 0 ? 9 : 8;
    g_hookState.accumDist = 0.0;
    enqueueMouseEvent(scope, kHumanMouseWheel, button, pt, t, fg);
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

LRESULT CALLBACK lowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode < 0) return CallNextHookEx(nullptr, nCode, wParam, lParam);
  if (!g_humanWatchActive.load(std::memory_order_relaxed)) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  const KBDLLHOOKSTRUCT* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
  if ((kb->flags & LLKHF_INJECTED) != 0 || (kb->flags & LLKHF_LOWER_IL_INJECTED) != 0) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  WORD vk = static_cast<WORD>(kb->vkCode);
  if (wParam == WM_KEYUP || wParam == WM_SYSKEYUP) {
    if (vk < 256) g_hookState.keyDown[vk] = false;
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  if (wParam != WM_KEYDOWN && wParam != WM_SYSKEYDOWN) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  if (vk >= 256) return CallNextHookEx(nullptr, nCode, wParam, lParam);
  if (g_hookState.keyDown[vk]) return CallNextHookEx(nullptr, nCode, wParam, lParam);
  g_hookState.keyDown[vk] = true;

  int64_t t = nowMs();
  int scope = g_humanWatchScope.load(std::memory_order_relaxed);
  HookForegroundInfo fg = hookForegroundInfo();
  if (vk == VK_ESCAPE) {
    if (g_hookState.lastEscDownMs > 0 && (t - g_hookState.lastEscDownMs) <= kEmergencyDoubleEscMs) {
      g_hookState.lastEscDownMs = 0;
      enqueueHumanEvent(kHumanEmergencyStop, scope, -1, -1, 0, kKeyEscape, vk, t, fg);
    } else {
      g_hookState.lastEscDownMs = t;
    }
  }

  if (scope == 1) {
    HWND targetRoot = reinterpret_cast<HWND>(g_humanWatchTargetRoot.load(std::memory_order_relaxed));
    HWND active = GetForegroundWindow();
    if (!targetRoot || !IsWindow(targetRoot) || !active || GetAncestor(active, GA_ROOT) != targetRoot) {
      return CallNextHookEx(nullptr, nCode, wParam, lParam);
    }
  }

  if (vk == VK_ESCAPE) {
    enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyEscape, vk, t, fg);
  } else if (vk == VK_RETURN) {
    enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyEnter, vk, t, fg);
  } else if (vk == VK_SPACE) {
    enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeySpace, vk, t, fg);
  } else if (vk == VK_LEFT || vk == VK_RIGHT || vk == VK_UP || vk == VK_DOWN) {
    enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyArrow, vk, t, fg);
  } else if (hookIsModifierVk(vk)) {
    enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyModifier, vk, t, fg);
  } else {
    int mods = hookCurrentModifiers();
    if ((mods & (1 | 2 | 8)) != 0) {
      enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyShortcut, vk, t, fg);
    } else if (hookIsPrintableVk(vk)) {
      enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyPrintable, vk, t, fg);
    } else {
      enqueueHumanEvent(kHumanKeyDown, scope, -1, -1, 0, kKeyOther, vk, t, fg);
    }
  }
  return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

void hookThreadMain() {
  MSG msg;
  PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
  {
    std::lock_guard<std::mutex> lock(g_hookStartMutex);
    g_hookThreadId = GetCurrentThreadId();
  }
  HMODULE hmod = GetModuleHandleW(nullptr);
  HHOOK mouseHook = SetWindowsHookExW(WH_MOUSE_LL, lowLevelMouseProc, hmod, 0);
  HHOOK keyHook = SetWindowsHookExW(WH_KEYBOARD_LL, lowLevelKeyboardProc, hmod, 0);
  bool ok = mouseHook != nullptr && keyHook != nullptr;
  if (!ok) {
    if (mouseHook) UnhookWindowsHookEx(mouseHook);
    if (keyHook) UnhookWindowsHookEx(keyHook);
    mouseHook = nullptr;
    keyHook = nullptr;
  }
  {
    std::lock_guard<std::mutex> lock(g_hookStartMutex);
    g_hookStartOk = ok;
    g_hookStartDone = true;
    if (!ok) g_hookThreadId = 0;
  }
  g_hookStartCv.notify_all();
  if (ok) {
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      if (msg.message == kHookStopMessage) break;
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
    UnhookWindowsHookEx(mouseHook);
    UnhookWindowsHookEx(keyHook);
    mouseHook = nullptr;
    keyHook = nullptr;
  }
  {
    std::lock_guard<std::mutex> lock(g_hookStartMutex);
    g_hookThreadId = 0;
  }
}

void stopHumanWatchLocked() {
  g_humanWatchActive.store(false);
  if (g_hookThread.joinable()) {
    DWORD tid = 0;
    {
      std::lock_guard<std::mutex> lock(g_hookStartMutex);
      tid = g_hookThreadId;
    }
    if (tid != 0) PostThreadMessageW(tid, kHookStopMessage, 0, 0);
    g_hookThread.join();
  }
  if (g_humanEmitterThread.joinable()) {
    g_humanEmitterRunning.store(false);
    if (g_humanWakeEvent) SetEvent(g_humanWakeEvent);
    g_humanEmitterThread.join();
  }
  if (g_humanWakeEvent) {
    CloseHandle(g_humanWakeEvent);
    g_humanWakeEvent = nullptr;
  }
  g_humanWatchScope.store(0);
  g_humanWatchTargetRoot.store(0);
}

bool startHumanWatchLocked(int scope, HWND targetHwnd) {
  stopHumanWatchLocked();
  HWND root = nullptr;
  if (targetHwnd && IsWindow(targetHwnd)) {
    root = GetAncestor(targetHwnd, GA_ROOT);
    if (!root) root = targetHwnd;
  }
  g_humanWakeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  if (!g_humanWakeEvent) return false;
  g_humanQueueWrite.store(0);
  g_humanQueueRead.store(0);
  resetHookThreadState();
  g_humanWatchScope.store(scope);
  g_humanWatchTargetRoot.store(reinterpret_cast<uintptr_t>(root));
  {
    std::lock_guard<std::mutex> lock(g_hookStartMutex);
    g_hookStartDone = false;
    g_hookStartOk = false;
  }
  g_humanWatchActive.store(true);
  g_hookThread = std::thread(hookThreadMain);
  bool ok = false;
  {
    std::unique_lock<std::mutex> lock(g_hookStartMutex);
    g_hookStartCv.wait(lock, [] { return g_hookStartDone; });
    ok = g_hookStartOk;
  }
  if (!ok) {
    g_humanWatchActive.store(false);
    if (g_hookThread.joinable()) g_hookThread.join();
    CloseHandle(g_humanWakeEvent);
    g_humanWakeEvent = nullptr;
    g_humanWatchScope.store(0);
    g_humanWatchTargetRoot.store(0);
    return false;
  }
  g_humanEmitterRunning.store(true);
  g_humanEmitterThread = std::thread(humanInputEmitterLoop);
  return true;
}

bool configureHumanInputWatch(bool enable, int scope, HWND targetHwnd, uint64_t& outEpoch) {
  std::lock_guard<std::mutex> lock(g_watchLifecycleMutex);
  if (enable) {
    bool started = startHumanWatchLocked(scope, targetHwnd);
    outEpoch = g_controlEpoch.load();
    return started;
  }
  stopHumanWatchLocked();
  outEpoch = g_controlEpoch.load();
  return false;
}

void shutdownHumanInputWatch() {
  std::lock_guard<std::mutex> lock(g_watchLifecycleMutex);
  stopHumanWatchLocked();
}

bool humanWatchActive() {
  return g_humanWatchActive.load();
}

void emitHumanInputWatchResult(bool enabled, uint64_t epoch, int scope, HWND target, const std::string& streamId) {
  std::ostringstream oss;
  oss << "{\"event\":\"human_input_watch\",\"enabled\":" << (enabled ? "true" : "false")
      << ",\"epoch\":" << epoch
      << ",\"scope\":\"" << (scope == 1 ? "window" : "desktop") << "\"";
  if (target) oss << ",\"hwnd\":\"" << reinterpret_cast<uintptr_t>(target) << "\"";
  if (!streamId.empty()) oss << ",\"streamId\":\"" << jsonEscape(streamId) << "\"";
  oss << ",\"tMs\":" << nowMs() << "}";
  emitJsonLine(oss.str());
}

// ---------------------------------------------------------------------------
// Native SendInput Action Executor (normalized 0..1000 coordinates -> active ROI)
// ---------------------------------------------------------------------------

// Map model-reported image pixel coordinates (0..refW, 0..refH) directly to physical screen pixels.
void imagePixelToPhysical(
    double imgX,
    double imgY,
    double inRefW,
    double inRefH,
    int& pxX,
    int& pxY,
    HWND* outHwnd = nullptr) {
  CaptureRect roi;
  int fw = 960;
  int fh = 600;
  HWND hwnd = nullptr;
  {
    std::lock_guard<std::mutex> lock(g_roiMutex);
    roi = g_activeRoi;
    fw = g_activeFrameW;
    fh = g_activeFrameH;
    hwnd = g_activeHwnd;
  }
  if (outHwnd) *outHwnd = hwnd;
  double refW = (inRefW > 1.0) ? inRefW : static_cast<double>(std::max(1, fw));
  double refH = (inRefH > 1.0) ? inRefH : static_cast<double>(std::max(1, fh));
  double cx = std::clamp(imgX, 0.0, refW - 1.0) / std::max(1.0, refW - 1.0);
  double cy = std::clamp(imgY, 0.0, refH - 1.0) / std::max(1.0, refH - 1.0);
  pxX = roi.x + static_cast<int>(std::llround(cx * std::max(1, roi.w - 1)));
  pxY = roi.y + static_cast<int>(std::llround(cy * std::max(1, roi.h - 1)));
}

bool prepareActionTarget(HWND hwnd, bool requireForeground, std::string& errMsg) {
  if (!hwnd || !IsWindow(hwnd)) return !requireForeground;
  if (GetForegroundWindow() == hwnd) return true;
  if (!requireForeground) {
    if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
    SetForegroundWindow(hwnd);
    Sleep(25);
    return true;
  }
  if (ensureForegroundForWindow(hwnd)) return true;
  errMsg = "TARGET_NOT_FOREGROUND";
  return false;
}

// Per-Monitor DPI-Aware V2 exact physical pixel positioning.
// Avoids Windows' mixed-DPI MOUSEEVENTF_VIRTUALDESK scaling distortion on multi-monitor setups.
struct ActionEpochGuard {
  bool hasExpected = false;
  uint64_t expected = 0;
  KeyboardTarget keyboard;
  bool controlStale() const { return hasExpected && g_controlEpoch.load(std::memory_order_acquire) != expected; }
  bool stale(bool releasingKey = false) const {
    if (controlStale()) return true;
    // A shortcut can itself change focus. Always let its key-up events unwind.
    if (!keyboard.foreground || releasingKey) return false;
    GUITHREADINFO info{};
    info.cbSize = sizeof(info);
    return !GetGUIThreadInfo(0, &info) || info.hwndActive != keyboard.foreground ||
        info.hwndFocus != keyboard.focus || GetForegroundWindow() != keyboard.foreground;
  }
};

void moveCursorExact(int pxX, int pxY, int& actualX, int& actualY) {
  g_ownMoveX.store(pxX, std::memory_order_relaxed);
  g_ownMoveY.store(pxY, std::memory_order_relaxed);
  g_ownMoveUntilMs.store(nowMs() + 150, std::memory_order_relaxed);
  SetCursorPos(pxX, pxY);
  Sleep(2);
  POINT pt{};
  if (GetCursorPos(&pt) && (std::abs(pt.x - pxX) > 2 || std::abs(pt.y - pxY) > 2)) {
    // Second call settles cross-monitor mixed-DPI coordinate conversion on Windows 10/11.
    SetCursorPos(pxX, pxY);
    Sleep(2);
    GetCursorPos(&pt);
  }
  actualX = pt.x;
  actualY = pt.y;
  g_ownMoveX.store(actualX, std::memory_order_relaxed);
  g_ownMoveY.store(actualY, std::memory_order_relaxed);
  g_ownMoveUntilMs.store(nowMs() + 150, std::memory_order_relaxed);
}

bool sendMouseButton(DWORD flags, DWORD mouseData = 0, const ActionEpochGuard* guard = nullptr) {
  if (guard && guard->stale()) return false;
  INPUT inp{};
  inp.type = INPUT_MOUSE;
  inp.mi.mouseData = mouseData;
  inp.mi.dwFlags = flags;
  SendInput(1, &inp, sizeof(INPUT));
  return true;
}

bool movePointerSampled(int pxX, int pxY, const ActionEpochGuard* guard) {
  if (guard && guard->stale()) return false;
  g_ownMoveX.store(pxX, std::memory_order_relaxed);
  g_ownMoveY.store(pxY, std::memory_order_relaxed);
  g_ownMoveUntilMs.store(nowMs() + 150, std::memory_order_relaxed);
  SetCursorPos(pxX, pxY);
  if (guard && guard->stale()) return false;
  return sendMouseButton(MOUSEEVENTF_MOVE, 0, guard);
}

bool isExtendedVk(WORD vk) {
  return vk == VK_LEFT || vk == VK_RIGHT || vk == VK_UP || vk == VK_DOWN ||
      vk == VK_INSERT || vk == VK_DELETE || vk == VK_HOME || vk == VK_END ||
      vk == VK_PRIOR || vk == VK_NEXT || vk == VK_LWIN || vk == VK_RWIN ||
      vk == VK_APPS || vk == VK_DIVIDE || vk == VK_NUMLOCK;
}

bool sendVk(WORD vk, bool keyUp, const ActionEpochGuard* guard = nullptr) {
  if (guard && guard->stale(keyUp)) return false;
  INPUT inp{};
  inp.type = INPUT_KEYBOARD;
  inp.ki.wVk = vk;
  inp.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) & 0xFF);
  inp.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
  if (isExtendedVk(vk)) inp.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
  SendInput(1, &inp, sizeof(INPUT));
  return true;
}

struct SavedClipboardEntry {
  UINT format = 0;
  HBITMAP bitmap = nullptr;
  std::string bytes;
};

bool openClipboardWithRetry() {
  for (int attempt = 0; attempt < 12; ++attempt) {
    if (OpenClipboard(nullptr)) return true;
    Sleep(10);
  }
  return false;
}

void snapshotClipboard(std::vector<SavedClipboardEntry>& out) {
  if (!openClipboardWithRetry()) return;
  UINT format = 0;
  while ((format = EnumClipboardFormats(format)) != 0) {
    if (format == CF_BITMAP) {
      HBITMAP bitmap = static_cast<HBITMAP>(GetClipboardData(CF_BITMAP));
      if (bitmap) {
        HBITMAP copy = static_cast<HBITMAP>(CopyImage(bitmap, IMAGE_BITMAP, 0, 0, LR_COPYRETURNORG));
        if (copy) {
          SavedClipboardEntry entry;
          entry.format = CF_BITMAP;
          entry.bitmap = copy;
          out.push_back(std::move(entry));
        }
      }
      continue;
    }
    if (format == CF_METAFILEPICT || format == CF_ENHMETAFILE || format == CF_PALETTE) continue;
    HANDLE handle = GetClipboardData(format);
    if (!handle) continue;
    SIZE_T size = GlobalSize(handle);
    if (size == 0) continue;
    void* data = GlobalLock(handle);
    if (!data) continue;
    SavedClipboardEntry entry;
    entry.format = format;
    entry.bytes.assign(static_cast<const char*>(data), static_cast<const char*>(data) + size);
    GlobalUnlock(handle);
    out.push_back(std::move(entry));
  }
  CloseClipboard();
}

bool restoreClipboard(const std::vector<SavedClipboardEntry>& entries) {
  if (!openClipboardWithRetry()) return false;
  EmptyClipboard();
  for (const SavedClipboardEntry& entry : entries) {
    if (entry.bitmap != nullptr) {
      HBITMAP copy = static_cast<HBITMAP>(CopyImage(entry.bitmap, IMAGE_BITMAP, 0, 0, LR_COPYRETURNORG));
      if (copy) SetClipboardData(CF_BITMAP, copy);
      continue;
    }
    if (entry.bytes.empty()) continue;
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, entry.bytes.size());
    if (!memory) continue;
    void* target = GlobalLock(memory);
    if (!target) {
      GlobalFree(memory);
      continue;
    }
    memcpy(target, entry.bytes.data(), entry.bytes.size());
    GlobalUnlock(memory);
    if (!SetClipboardData(entry.format, memory)) GlobalFree(memory);
  }
  CloseClipboard();
  return true;
}

void freeClipboardSnapshot(std::vector<SavedClipboardEntry>& entries) {
  for (SavedClipboardEntry& entry : entries) {
    if (entry.bitmap != nullptr) {
      DeleteObject(entry.bitmap);
      entry.bitmap = nullptr;
    }
  }
  entries.clear();
}

bool setClipboardUnicodeText(const std::wstring& text) {
  size_t bytes = (text.size() + 1) * sizeof(wchar_t);
  HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
  if (!memory) return false;
  void* target = GlobalLock(memory);
  if (!target) {
    GlobalFree(memory);
    return false;
  }
  memcpy(target, text.c_str(), bytes);
  GlobalUnlock(memory);
  if (!openClipboardWithRetry()) {
    GlobalFree(memory);
    return false;
  }
  EmptyClipboard();
  bool ok = SetClipboardData(CF_UNICODETEXT, memory) != nullptr;
  if (!ok) GlobalFree(memory);
  CloseClipboard();
  return ok;
}

bool sendPasteShortcut(const ActionEpochGuard* guard, bool& staleOut) {
  staleOut = false;
  if (guard && guard->stale()) {
    staleOut = true;
    return false;
  }
  if (!sendVk(VK_CONTROL, false, guard)) {
    staleOut = true;
    return false;
  }
  Sleep(8);
  bool ok = true;
  if (!sendVk('V', false, guard)) {
    staleOut = true;
    ok = false;
  }
  if (ok) {
    Sleep(8);
    if (!sendVk('V', true, guard)) {
      staleOut = true;
      ok = false;
    }
  } else {
    sendVk('V', true);
  }
  Sleep(8);
  if (!sendVk(VK_CONTROL, true, guard)) {
    sendVk(VK_CONTROL, true);
    staleOut = true;
    ok = false;
  }
  return ok;
}

bool sendUnicodeTextDirect(const std::string& utf8, const ActionEpochGuard* guard, bool& staleOut) {
  staleOut = false;
  std::wstring wide = utf8ToWide(utf8);
  for (wchar_t ch : wide) {
    if (guard && guard->stale()) {
      staleOut = true;
      return false;
    }
    if (ch == L'\n') {
      if (!sendVk(VK_RETURN, false, guard)) {
        staleOut = true;
        return false;
      }
      if (!sendVk(VK_RETURN, true, guard)) {
        sendVk(VK_RETURN, true);
        staleOut = true;
        return false;
      }
      Sleep(4);
      continue;
    }
    if (ch == L'\r') continue;
    if (ch == L'\t') {
      if (!sendVk(VK_TAB, false, guard)) {
        staleOut = true;
        return false;
      }
      if (!sendVk(VK_TAB, true, guard)) {
        sendVk(VK_TAB, true);
        staleOut = true;
        return false;
      }
      Sleep(4);
      continue;
    }
    INPUT inps[2]{};
    inps[0].type = INPUT_KEYBOARD;
    inps[0].ki.wScan = static_cast<WORD>(ch);
    inps[0].ki.dwFlags = KEYEVENTF_UNICODE;
    inps[1].type = INPUT_KEYBOARD;
    inps[1].ki.wScan = static_cast<WORD>(ch);
    inps[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
    SendInput(2, inps, sizeof(INPUT));
    Sleep(4);
  }
  return true;
}

bool sendUnicodeText(const std::string& utf8, const ActionEpochGuard* guard = nullptr) {
  std::wstring wide = utf8ToWide(utf8);
  bool nonAscii = false;
  for (wchar_t ch : wide) {
    if (ch > 0x7F) {
      nonAscii = true;
      break;
    }
  }
  if (!nonAscii) {
    bool staleOut = false;
    return sendUnicodeTextDirect(utf8, guard, staleOut);
  }
  // Non-ASCII text (Chinese/full-width punctuation) sent as raw KEYEVENTF_UNICODE
  // can be mangled by active Chinese IME composition (e.g. duplicated punctuation).
  // Paste through the clipboard to bypass the IME layer, restoring the prior clipboard.
  std::vector<SavedClipboardEntry> saved;
  snapshotClipboard(saved);
  if (setClipboardUnicodeText(wide)) {
    bool staleOut = false;
    bool pasted = sendPasteShortcut(guard, staleOut);
    Sleep(120);
    restoreClipboard(saved);
    freeClipboardSnapshot(saved);
    if (pasted) return true;
    if (staleOut) return false;
  } else {
    freeClipboardSnapshot(saved);
  }
  bool staleOut = false;
  return sendUnicodeTextDirect(utf8, guard, staleOut);
}

WORD parseKeyName(std::string tok) {
  for (char& c : tok) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if (tok == "ctrl" || tok == "control") return VK_CONTROL;
  if (tok == "alt" || tok == "option") return VK_MENU;
  if (tok == "shift") return VK_SHIFT;
  if (tok == "win" || tok == "meta" || tok == "super" || tok == "cmd") return VK_LWIN;
  if (tok == "enter" || tok == "return") return VK_RETURN;
  if (tok == "esc" || tok == "escape") return VK_ESCAPE;
  if (tok == "tab") return VK_TAB;
  if (tok == "space") return VK_SPACE;
  if (tok == "backspace" || tok == "bs") return VK_BACK;
  if (tok == "delete" || tok == "del") return VK_DELETE;
  if (tok == "insert" || tok == "ins") return VK_INSERT;
  if (tok == "up") return VK_UP;
  if (tok == "down") return VK_DOWN;
  if (tok == "left") return VK_LEFT;
  if (tok == "right") return VK_RIGHT;
  if (tok == "home") return VK_HOME;
  if (tok == "end") return VK_END;
  if (tok == "pageup" || tok == "pgup") return VK_PRIOR;
  if (tok == "pagedown" || tok == "pgdn") return VK_NEXT;
  if (tok.size() >= 2 && tok[0] == 'f') {
    int fn = std::atoi(tok.c_str() + 1);
    if (fn >= 1 && fn <= 24) return static_cast<WORD>(VK_F1 + fn - 1);
  }
  if (tok.size() == 1) {
    char c = tok[0];
    if (c >= 'a' && c <= 'z') return static_cast<WORD>('A' + (c - 'a'));
    if (c >= '0' && c <= '9') return static_cast<WORD>(c);
    SHORT vk = VkKeyScanW(static_cast<wchar_t>(c));
    if (vk != -1) return static_cast<WORD>(vk & 0xFF);
  }
  return 0;
}

bool sendKeyCombo(const std::string& combo, const ActionEpochGuard* guard, bool& staleOut) {
  staleOut = false;
  std::vector<WORD> vks;
  size_t start = 0;
  while (start <= combo.size()) {
    size_t plus = combo.find('+', start);
    std::string part = (plus == std::string::npos) ? combo.substr(start) : combo.substr(start, plus - start);
    while (!part.empty() && part.front() == ' ') part.erase(part.begin());
    while (!part.empty() && part.back() == ' ') part.pop_back();
    if (!part.empty()) {
      WORD vk = parseKeyName(part);
      if (vk == 0) return false;
      vks.push_back(vk);
    }
    if (plus == std::string::npos) break;
    start = plus + 1;
  }
  if (vks.empty()) return false;
  std::vector<WORD> pressed;
  for (WORD vk : vks) {
    if (!sendVk(vk, false, guard)) {
      staleOut = true;
      break;
    }
    pressed.push_back(vk);
  }
  if (!staleOut) Sleep(15);
  if (!staleOut) {
    for (auto it = pressed.rbegin(); it != pressed.rend(); ++it) {
      if (!sendVk(*it, true, guard)) {
        staleOut = true;
        for (auto rel = it; rel != pressed.rend(); ++rel) sendVk(*rel, true);
        break;
      }
    }
  } else {
    for (auto it = pressed.rbegin(); it != pressed.rend(); ++it) sendVk(*it, true);
  }
  return !staleOut;
}

struct FloatPoint {
  double x = 0.0;
  double y = 0.0;
};

double pointDistance(const FloatPoint& a, const FloatPoint& b) {
  return std::hypot(b.x - a.x, b.y - a.y);
}

bool parsePointList(const std::string& text, std::vector<FloatPoint>& out) {
  out.clear();
  size_t i = 0;
  auto skipSep = [&]() {
    while (i < text.size() && (text[i] == ' ' || text[i] == '\t' || text[i] == ',' || text[i] == ';')) ++i;
  };
  while (true) {
    skipSep();
    if (i >= text.size()) break;
    const char* start = text.c_str() + i;
    char* end = nullptr;
    double x = std::strtod(start, &end);
    if (end == start || !std::isfinite(x)) return false;
    i = static_cast<size_t>(end - text.c_str());
    skipSep();
    if (i >= text.size()) return false;
    start = text.c_str() + i;
    end = nullptr;
    double y = std::strtod(start, &end);
    if (end == start || !std::isfinite(y)) return false;
    i = static_cast<size_t>(end - text.c_str());
    out.push_back(FloatPoint{x, y});
    if (out.size() > 256) return false;
  }
  return out.size() >= 2;
}

std::vector<FloatPoint> buildSmoothPath(const std::vector<FloatPoint>& control) {
  if (control.size() <= 2) return control;
  std::vector<FloatPoint> dense;
  dense.push_back(control.front());
  for (size_t i = 0; i + 1 < control.size(); ++i) {
    const FloatPoint& p0 = control[i == 0 ? 0 : i - 1];
    const FloatPoint& p1 = control[i];
    const FloatPoint& p2 = control[i + 1];
    const FloatPoint& p3 = control[i + 2 < control.size() ? i + 2 : control.size() - 1];
    int steps = std::clamp(static_cast<int>(std::ceil(pointDistance(p1, p2) / 4.0)), 4, 64);
    for (int s = 1; s <= steps; ++s) {
      double t = static_cast<double>(s) / static_cast<double>(steps);
      double t2 = t * t;
      double t3 = t2 * t;
      double x = 0.5 * ((2.0 * p1.x) + (-p0.x + p2.x) * t
          + (2.0 * p0.x - 5.0 * p1.x + 4.0 * p2.x - p3.x) * t2
          + (-p0.x + 3.0 * p1.x - 3.0 * p2.x + p3.x) * t3);
      double y = 0.5 * ((2.0 * p1.y) + (-p0.y + p2.y) * t
          + (2.0 * p0.y - 5.0 * p1.y + 4.0 * p2.y - p3.y) * t2
          + (-p0.y + 3.0 * p1.y - 3.0 * p2.y + p3.y) * t3);
      dense.push_back(FloatPoint{x, y});
    }
  }
  return dense;
}

struct PathSampler {
  std::vector<FloatPoint> points;
  std::vector<double> cumulative;
  double totalLength = 0.0;

  explicit PathSampler(std::vector<FloatPoint> dense) : points(std::move(dense)) {
    cumulative.push_back(0.0);
    for (size_t i = 1; i < points.size(); ++i) {
      totalLength += pointDistance(points[i - 1], points[i]);
      cumulative.push_back(totalLength);
    }
  }

  FloatPoint at(double t) const {
    if (points.empty()) return FloatPoint{};
    if (points.size() == 1 || totalLength <= 0.0) return points.back();
    double target = std::clamp(t, 0.0, 1.0) * totalLength;
    size_t idx = 1;
    while (idx < points.size() - 1 && cumulative[idx] < target) ++idx;
    double segLen = cumulative[idx] - cumulative[idx - 1];
    double local = segLen <= 0.0 ? 0.0 : (target - cumulative[idx - 1]) / segLen;
    return FloatPoint{
      points[idx - 1].x + (points[idx].x - points[idx - 1].x) * local,
      points[idx - 1].y + (points[idx].y - points[idx - 1].y) * local,
    };
  }
};

bool guardedMouseClick(
    const ActionEpochGuard& guard,
    DWORD downFlag,
    DWORD upFlag,
    int holdMs,
    bool& staleOut) {
  if (!sendMouseButton(downFlag, 0, &guard)) {
    staleOut = true;
    return false;
  }
  Sleep(static_cast<DWORD>(holdMs));
  if (!sendMouseButton(upFlag, 0, &guard)) {
    sendMouseButton(upFlag);
    staleOut = true;
    return false;
  }
  return true;
}

void handleWatchHumanInputCommand(const std::string& line) {
  bool enabled = false;
  jsonGetBool(line, "enabled", enabled);
  StreamConfig cfg;
  {
    std::lock_guard<std::mutex> lock(g_configMutex);
    cfg = g_config;
  }
  int scope = (cfg.target == "window" || cfg.streamMode == "wgc-window") ? 1 : 0;
  HWND target = nullptr;
  if (scope == 1) {
    {
      std::lock_guard<std::mutex> lock(g_roiMutex);
      target = g_activeHwnd;
    }
    if (!target || !IsWindow(target)) target = resolveWgcWindow(cfg);
    if (target && IsWindow(target)) {
      HWND root = GetAncestor(target, GA_ROOT);
      target = root ? root : target;
    } else {
      target = nullptr;
    }
  }
  uint64_t epoch = 0;
  bool result = configureHumanInputWatch(enabled, scope, target, epoch);
  emitHumanInputWatchResult(enabled && result, epoch, scope, target, cfg.streamId);
}

void handleActionCommand(const std::string& line) {
  std::string id;
  std::string op;
  jsonGetString(line, "id", id);
  jsonGetString(line, "op", op);

  bool ok = true;
  std::string errMsg;
  const char* inputBlockReason = nullptr;
  int pxX = -1;
  int pxY = -1;
  int actualX = -1;
  int actualY = -1;
  double refW = 0.0;
  double refH = 0.0;
  bool requireForeground = false;
  jsonGetDouble(line, "refWidth", refW);
  jsonGetDouble(line, "refHeight", refH);
  jsonGetBool(line, "requireForeground", requireForeground);

  ActionEpochGuard epochGuard;
  int64_t suppliedEpoch = 0;
  if (jsonGetInt64(line, "controlEpoch", suppliedEpoch) && suppliedEpoch >= 0) {
    epochGuard.hasExpected = true;
    epochGuard.expected = static_cast<uint64_t>(suppliedEpoch);
  }
  if (epochGuard.stale()) {
    ok = false;
    errMsg = "STALE_CONTROL_EPOCH";
  }
  struct ActionActiveScope {
    ActionActiveScope() { g_actionActive.store(true, std::memory_order_relaxed); }
    ~ActionActiveScope() { g_actionActive.store(false, std::memory_order_relaxed); }
  } actionActiveScope;

  auto failStale = [&]() {
    ok = false;
    if (epochGuard.keyboard.foreground && !epochGuard.controlStale()) {
      errMsg = "TARGET_MISMATCH";
      inputBlockReason = "focus_changed_during_input";
    } else {
      errMsg = "STALE_CONTROL_EPOCH";
    }
  };

  if (!ok) {
    // Epoch already stale before any input dispatch.
  } else if (op == "click" || op == "double_click" || op == "right_click" || op == "move") {
    double nx = 0.0, ny = 0.0;
    if (!jsonGetDouble(line, "x", nx) || !jsonGetDouble(line, "y", ny)) {
      ok = false;
      errMsg = "missing x/y";
    } else {
      HWND targetHwnd = nullptr;
      imagePixelToPhysical(nx, ny, refW, refH, pxX, pxY, &targetHwnd);
      bool targetOk = true;
      if (op == "move" && !requireForeground) {
        targetOk = true;
      } else {
        targetOk = prepareActionTarget(targetHwnd, requireForeground, errMsg);
      }
      if (!targetOk) {
        ok = false;
      } else {
        moveCursorExact(pxX, pxY, actualX, actualY);
        // Dispatch a zero-delta relative MOUSEEVENTF_MOVE so Win32/DirectX games refresh hover coordinates.
        if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_MOVE, 0, &epochGuard)) {
          failStale();
        } else {
          Sleep(8);
          bool stale = false;
          if (op == "click") {
            if (!guardedMouseClick(epochGuard, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 16, stale)) failStale();
          } else if (op == "double_click") {
            if (!guardedMouseClick(epochGuard, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 12, stale)) {
              failStale();
            } else if (!epochGuard.stale()) {
              Sleep(35);
              if (epochGuard.stale() ||
                  !guardedMouseClick(epochGuard, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 12, stale)) {
                failStale();
              }
            } else {
              failStale();
            }
          } else if (op == "right_click") {
            if (!guardedMouseClick(epochGuard, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 16, stale)) failStale();
          }
          if (ok) g_postActionBoostUntilMs.store(nowMs() + 1500);
        }
      }
    }
  } else if (op == "drag") {
    double nx1 = 0, ny1 = 0, nx2 = 0, ny2 = 0;
    if (!jsonGetDouble(line, "x", nx1) || !jsonGetDouble(line, "y", ny1) ||
        !jsonGetDouble(line, "x2", nx2) || !jsonGetDouble(line, "y2", ny2)) {
      ok = false;
      errMsg = "missing x/y/x2/y2";
    } else {
      int x2 = 0, y2 = 0;
      HWND targetHwnd = nullptr;
      imagePixelToPhysical(nx1, ny1, refW, refH, pxX, pxY, &targetHwnd);
      imagePixelToPhysical(nx2, ny2, refW, refH, x2, y2);
      if (!prepareActionTarget(targetHwnd, requireForeground, errMsg)) {
        ok = false;
      } else {
        int requestedDuration = 0;
        jsonGetInt(line, "durationMs", requestedDuration);
        int startX = pxX;
        int startY = pxY;
        double distance = std::hypot(static_cast<double>(x2 - startX), static_cast<double>(y2 - startY));
        int durationMs = requestedDuration > 0 ? std::clamp(requestedDuration, 20, 5000)
            : std::clamp(static_cast<int>(std::llround(140.0 + distance * 0.6)), 180, 2500);
        moveCursorExact(startX, startY, actualX, actualY);
        startX = actualX;
        startY = actualY;
        if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_MOVE, 0, &epochGuard)) {
          failStale();
        } else {
          Sleep(10);
          if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_LEFTDOWN, 0, &epochGuard)) {
            failStale();
          } else {
            bool leftDown = true;
            int64_t startMs = nowMs();
            while (true) {
              int64_t elapsed = nowMs() - startMs;
              double t = durationMs <= 0 ? 1.0 : std::min(1.0, static_cast<double>(elapsed) / static_cast<double>(durationMs));
              int ix = startX + static_cast<int>(std::llround((x2 - startX) * t));
              int iy = startY + static_cast<int>(std::llround((y2 - startY) * t));
              if (!movePointerSampled(ix, iy, &epochGuard)) {
                failStale();
                break;
              }
              actualX = ix;
              actualY = iy;
              if (t >= 1.0) break;
              Sleep(4);
            }
            if (ok) {
              Sleep(10);
              if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_LEFTUP, 0, &epochGuard)) {
                failStale();
              } else {
                leftDown = false;
              }
            }
            if (leftDown) {
              sendMouseButton(MOUSEEVENTF_LEFTUP);
              if (ok) failStale();
            }
            if (ok) g_postActionBoostUntilMs.store(nowMs() + 1500);
          }
        }
      }
    }
  } else if (op == "stroke") {
    std::string pointText;
    if (!jsonGetString(line, "points", pointText)) {
      ok = false;
      errMsg = "missing points";
    } else {
      std::vector<FloatPoint> imagePoints;
      if (!parsePointList(pointText, imagePoints)) {
        ok = false;
        errMsg = "invalid points";
      } else {
        std::vector<FloatPoint> physicalPoints;
        HWND targetHwnd = nullptr;
        for (size_t i = 0; i < imagePoints.size(); ++i) {
          int tx = 0, ty = 0;
          HWND pointHwnd = nullptr;
          imagePixelToPhysical(imagePoints[i].x, imagePoints[i].y, refW, refH, tx, ty, i == 0 ? &targetHwnd : &pointHwnd);
          if (i == 0) {
            pxX = tx;
            pxY = ty;
          }
          physicalPoints.push_back(FloatPoint{static_cast<double>(tx), static_cast<double>(ty)});
        }
        if (!prepareActionTarget(targetHwnd, requireForeground, errMsg)) {
          ok = false;
        } else {
          PathSampler sampler(buildSmoothPath(physicalPoints));
          int requestedDuration = 0;
          jsonGetInt(line, "durationMs", requestedDuration);
          int durationMs = requestedDuration > 0 ? std::clamp(requestedDuration, 20, 5000)
              : std::clamp(static_cast<int>(std::llround(sampler.totalLength * 1.1)), 200, 4000);
          moveCursorExact(pxX, pxY, actualX, actualY);
          if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_MOVE, 0, &epochGuard)) {
            failStale();
          } else {
            Sleep(8);
            if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_LEFTDOWN, 0, &epochGuard)) {
              failStale();
            } else {
              bool leftDown = true;
              int64_t startMs = nowMs();
              while (true) {
                int64_t elapsed = nowMs() - startMs;
                double t = durationMs <= 0 ? 1.0 : std::min(1.0, static_cast<double>(elapsed) / static_cast<double>(durationMs));
                FloatPoint point = sampler.at(t);
                int ix = static_cast<int>(std::llround(point.x));
                int iy = static_cast<int>(std::llround(point.y));
                if (!movePointerSampled(ix, iy, &epochGuard)) {
                  failStale();
                  break;
                }
                actualX = ix;
                actualY = iy;
                if (t >= 1.0) break;
                Sleep(4);
              }
              if (ok) {
                Sleep(8);
                if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_LEFTUP, 0, &epochGuard)) {
                  failStale();
                } else {
                  leftDown = false;
                }
              }
              if (leftDown) {
                sendMouseButton(MOUSEEVENTF_LEFTUP);
                if (ok) failStale();
              }
              if (ok) g_postActionBoostUntilMs.store(nowMs() + 1500);
            }
          }
        }
      }
    }
  } else if (op == "scroll") {
    double nx = 0.0, ny = 0.0;
    int dy = -3;
    bool hasX = jsonGetDouble(line, "x", nx);
    bool hasY = jsonGetDouble(line, "y", ny);
    jsonGetInt(line, "dy", dy);
    if (!hasX) nx = (refW > 1.0 ? refW : static_cast<double>(g_activeFrameW)) * 0.5;
    if (!hasY) ny = (refH > 1.0 ? refH : static_cast<double>(g_activeFrameH)) * 0.5;
    HWND targetHwnd = nullptr;
    imagePixelToPhysical(nx, ny, refW, refH, pxX, pxY, &targetHwnd);
    if (!prepareActionTarget(targetHwnd, requireForeground, errMsg)) {
      ok = false;
    } else {
      moveCursorExact(pxX, pxY, actualX, actualY);
      if (epochGuard.stale() || !sendMouseButton(MOUSEEVENTF_MOVE, 0, &epochGuard)) {
        failStale();
      } else {
        Sleep(8);
        if (!sendMouseButton(MOUSEEVENTF_WHEEL, static_cast<DWORD>(dy * WHEEL_DELTA), &epochGuard)) {
          failStale();
        } else {
          g_postActionBoostUntilMs.store(nowMs() + 1500);
        }
      }
    }
  } else if (op == "type" || op == "key") {
    const bool typing = op == "type";
    const char* argument = typing ? "text" : "keys";
    std::string value;
    if (!jsonGetString(line, argument, value)) {
      ok = false;
      errMsg = std::string("missing ") + argument;
    } else {
      HWND targetHwnd = nullptr;
      { std::lock_guard<std::mutex> lock(g_roiMutex); targetHwnd = g_activeHwnd; }
      if (!prepareActionTarget(targetHwnd, requireForeground, errMsg)) {
        ok = false;
      } else {
        epochGuard.keyboard = keyboardTarget();
        if (epochGuard.keyboard.error) {
          ok = false;
          errMsg = epochGuard.keyboard.error;
          inputBlockReason = epochGuard.keyboard.reason;
        } else {
          bool stale = false;
          ok = typing ? sendUnicodeText(value, &epochGuard) : sendKeyCombo(value, &epochGuard, stale);
          if (ok) g_postActionBoostUntilMs.store(nowMs() + 1200);
          else if (typing || stale) failStale();
          else errMsg = "unsupported key combo: " + value;
        }
      }
    }
  } else if (op == "wait") {
    int ms = 100;
    jsonGetInt(line, "ms", ms);
    ms = std::clamp(ms, 0, 10000);
    uint64_t gen = g_streamGeneration.load();
    int64_t deadline = nowMs() + ms;
    while (nowMs() < deadline && !g_quit.load() && g_streamGeneration.load() == gen) {
      if (epochGuard.stale()) {
        failStale();
        break;
      }
      int64_t rem = deadline - nowMs();
      Sleep(static_cast<DWORD>(std::min<int64_t>(20, std::max<int64_t>(1, rem))));
    }
  } else {
    ok = false;
    errMsg = "unknown action op: " + op;
  }

  std::string fgTitle;
  std::string fgProcess;
  std::string hitTitle;
  std::string hitProcess;
  bool mouseOp = op == "click" || op == "double_click" || op == "right_click" ||
      op == "move" || op == "drag" || op == "stroke" || op == "scroll";
  if (mouseOp || op == "key" || op == "type") {
    HWND fg = GetForegroundWindow();
    if (fg && IsWindow(fg)) {
      WindowMeta meta = describeWindow(fg);
      fgTitle = meta.title;
      fgProcess = meta.process;
    }
  }
  if (pxX >= 0 && pxY >= 0 && mouseOp && op != "move") {
    POINT pt{pxX, pxY};
    HWND hit = WindowFromPoint(pt);
    if (hit) {
      HWND root = GetAncestor(hit, GA_ROOT);
      WindowMeta meta = describeWindow(root ? root : hit);
      hitTitle = meta.title;
      hitProcess = meta.process;
    }
  }

  std::ostringstream oss;
  oss << "{\"event\":\"action_done\",\"id\":\"" << jsonEscape(id)
      << "\",\"op\":\"" << jsonEscape(op)
      << "\",\"ok\":" << (ok ? "true" : "false")
      << ",\"epoch\":" << g_controlEpoch.load()
      << ",\"tMs\":" << nowMs();
  if (pxX >= 0) oss << ",\"pxX\":" << pxX << ",\"pxY\":" << pxY;
  if (actualX >= 0) oss << ",\"actualX\":" << actualX << ",\"actualY\":" << actualY;
  if (!fgProcess.empty()) oss << ",\"fgProcess\":\"" << jsonEscape(fgProcess) << "\"";
  if (!fgTitle.empty()) oss << ",\"fgTitle\":\"" << jsonEscape(fgTitle) << "\"";
  if (!hitProcess.empty()) oss << ",\"hitProcess\":\"" << jsonEscape(hitProcess) << "\"";
  if (!hitTitle.empty()) oss << ",\"hitTitle\":\"" << jsonEscape(hitTitle) << "\"";
  if (!ok) oss << ",\"error\":\"" << jsonEscape(errMsg) << "\"";
  if (inputBlockReason) oss << ",\"inputBlockReason\":\"" << inputBlockReason << "\"";
  oss << "}";
  emitJsonLine(oss.str());
}

void commandReaderLoop() {
  std::string line;
  while (!g_quit.load() && std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;

    std::string cmd;
    if (!jsonGetString(line, "cmd", cmd)) continue;

    if (cmd == "quit") {
      g_streaming.store(false);
      g_streamGeneration.fetch_add(1);
      shutdownHumanInputWatch();
      g_quit.store(true);
      break;
    } else if (cmd == "start") {
      StreamConfig next;
      jsonGetString(line, "target", next.target);
      jsonGetString(line, "streamMode", next.streamMode);
      jsonGetString(line, "streamId", next.streamId);
      jsonGetString(line, "hwnd", next.hwnd);
      jsonGetString(line, "windowTitle", next.windowTitle);
      jsonGetInt(line, "minIntervalMs", next.minIntervalMs);
      jsonGetInt(line, "maxIntervalMs", next.maxIntervalMs);
      jsonGetInt(line, "minEmitGapMs", next.minEmitGapMs);
      jsonGetDouble(line, "diffThreshold", next.diffThreshold);
      jsonGetInt(line, "blockDiffThreshold", next.blockDiffThreshold);
      jsonGetInt(line, "jpegQuality", next.jpegQuality);
      jsonGetInt(line, "maxWidth", next.maxWidth);
      jsonGetInt(line, "keepaliveMs", next.keepaliveMs);
      jsonGetBool(line, "forceInitial", next.forceInitial);
      jsonGetInt(line, "thumbWidth", next.thumbWidth);
      jsonGetInt(line, "thumbQuality", next.thumbQuality);
      jsonGetInt(line, "thumbIntervalMs", next.thumbIntervalMs);
      next.minIntervalMs = std::clamp(next.minIntervalMs, 33, 2000);
      next.maxIntervalMs = std::clamp(next.maxIntervalMs, next.minIntervalMs, 5000);
      next.minEmitGapMs = std::clamp(next.minEmitGapMs, 50, 5000);
      next.diffThreshold = std::clamp(next.diffThreshold, 0.001, 0.5);
      next.blockDiffThreshold = std::clamp(next.blockDiffThreshold, 3, 128);
      next.jpegQuality = std::clamp(next.jpegQuality, 30, 95);
      next.maxWidth = std::clamp(next.maxWidth, 320, 3840);
      next.thumbWidth = std::clamp(next.thumbWidth, 0, 1280);
      next.thumbQuality = std::clamp(next.thumbQuality, 20, 90);
      next.thumbIntervalMs = std::clamp(next.thumbIntervalMs, 50, 5000);
      {
        std::lock_guard<std::mutex> lock(g_configMutex);
        g_config = next;
      }
      g_streamGeneration.fetch_add(1);
      g_streaming.store(true);
      if (humanWatchActive()) {
        int scope = (next.target == "window" || next.streamMode == "wgc-window") ? 1 : 0;
        HWND target = nullptr;
        if (scope == 1) {
          target = resolveWgcWindow(next);
          if (target && IsWindow(target)) {
            HWND root = GetAncestor(target, GA_ROOT);
            target = root ? root : target;
          } else {
            target = nullptr;
          }
        }
        uint64_t epoch = 0;
        bool result = configureHumanInputWatch(true, scope, target, epoch);
        emitHumanInputWatchResult(result, epoch, scope, target, next.streamId);
      }
    } else if (cmd == "stop") {
      g_streaming.store(false);
      g_streamGeneration.fetch_add(1);
      if (humanWatchActive()) {
        StreamConfig cfg;
        {
          std::lock_guard<std::mutex> lock(g_configMutex);
          cfg = g_config;
        }
        int scope = (cfg.target == "window" || cfg.streamMode == "wgc-window") ? 1 : 0;
        uint64_t epoch = 0;
        configureHumanInputWatch(false, 0, nullptr, epoch);
        emitHumanInputWatchResult(false, epoch, scope, nullptr, cfg.streamId);
      }
    } else if (cmd == "watch_human_input") {
      handleWatchHumanInputCommand(line);
    } else if (cmd == "snapshot") {
      std::lock_guard<std::mutex> lock(g_snapshotMutex);
      ZoomRequest zoom;
      if (jsonGetString(line, "zoomId", zoom.id) && !zoom.id.empty()) {
        jsonGetInt(line, "refWidth", zoom.refW);
        jsonGetInt(line, "refHeight", zoom.refH);
        // The native command reader accepts flat JSON fields only.
        for (int i = 0; i < 4; ++i) {
          const std::string suffix = std::to_string(i);
          ZoomRegion region;
          if (!jsonGetString(line, "mode" + suffix, region.mode)) break;
          jsonGetInt(line, "x" + suffix, region.x);
          jsonGetInt(line, "y" + suffix, region.y);
          jsonGetInt(line, "width" + suffix, region.w);
          jsonGetInt(line, "height" + suffix, region.h);
          zoom.regions.push_back(region);
        }
        g_pendingZoom = std::move(zoom);
      }
      g_snapshotRequested.store(true);
    } else if (cmd == "tune") {
      std::lock_guard<std::mutex> lock(g_configMutex);
      int iv = 0;
      double dv = 0.0;
      if (jsonGetInt(line, "minIntervalMs", iv)) g_config.minIntervalMs = std::clamp(iv, 33, 10000);
      if (jsonGetInt(line, "maxIntervalMs", iv)) g_config.maxIntervalMs = std::clamp(iv, 33, 10000);
      if (g_config.maxIntervalMs < g_config.minIntervalMs) g_config.maxIntervalMs = g_config.minIntervalMs;
      if (jsonGetInt(line, "minEmitGapMs", iv)) g_config.minEmitGapMs = std::clamp(iv, 50, 10000);
      if (jsonGetDouble(line, "diffThreshold", dv)) g_config.diffThreshold = std::clamp(dv, 0.001, 0.5);
      if (jsonGetInt(line, "keepaliveMs", iv)) g_config.keepaliveMs = std::clamp(iv, 0, 60000);
      if (jsonGetInt(line, "thumbIntervalMs", iv)) g_config.thumbIntervalMs = std::clamp(iv, 50, 5000);
    } else if (cmd == "listWindows") {
      std::string requestId;
      if (!jsonGetString(line, "requestId", requestId)) jsonGetString(line, "id", requestId);
      emitWindowList(requestId);
    } else if (cmd == "ensureForeground") {
      std::string requestId;
      if (!jsonGetString(line, "id", requestId)) requestId = "fg";
      HWND target = nullptr;
      std::string hwndText;
      std::string titleText;
      if (jsonGetString(line, "hwnd", hwndText) && !hwndText.empty()) {
        try {
          unsigned long long raw = std::stoull(hwndText);
          HWND candidate = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw));
          if (candidate && IsWindow(candidate)) target = candidate;
        } catch (...) {}
      }
      if (!target && jsonGetString(line, "windowTitle", titleText) && !titleText.empty()) {
        StreamConfig query;
        query.windowTitle = titleText;
        target = resolveWgcWindow(query);
      }
      bool ok = target && ensureForegroundForWindow(target);
      emitForegroundResult(requestId, ok, target);
    } else if (cmd == "action") {
      handleActionCommand(line);
    }
  }
  g_streaming.store(false);
  shutdownHumanInputWatch();
  g_quit.store(true);
}

int runWgcMain() {
  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (...) {
    emitError("WinRT apartment initialization failed");
    return 1;
  }
  WicJpegEncoder encoder;
  if (!encoder.init()) {
    emitError("WICImagingFactory initialization failed");
    winrt::uninit_apartment();
    return 1;
  }
  {
    std::ostringstream oss;
    oss << "{\"event\":\"ready\",\"backend\":\"wgc\",\"screenWidth\":0,\"screenHeight\":0,\"epoch\":" << g_controlEpoch.load() << ",\"tMs\":" << nowMs() << "}";
    emitJsonLine(oss.str());
  }

  std::thread readerThread(commandReaderLoop);

  WgcWindowCapturer cap;
  uint64_t activeGen = 0;
  uint64_t seq = 0;
  uint64_t capturedCount = 0;
  uint64_t droppedStatic = 0;
  uint64_t emittedCount = 0;
  bool hasEmittedGrid = false;
  bool hasPrevGrid = false;
  uint8_t lastEmittedGrid[kGridTotal]{};
  uint8_t prevSampleGrid[kGridTotal]{};
  double motionEma = 0.0;
  bool wasMoving = false;
  int64_t lastEmitAtMs = 0;
  int64_t lastMetricsAtMs = nowMs();
  int64_t lastThumbAtMs = 0;
  int64_t lastCheckMs = 0;
  HWND targetHwnd = nullptr;
  std::string lastState;
  std::string lastTitle;
  std::string lastProcess;
  std::string lastStreamId;
  CaptureRect lastBounds{0, 0, 0, 0};
  bool initFailedLogged = false;

  auto resetFilter = [&]() {
    hasEmittedGrid = false;
    hasPrevGrid = false;
    std::memset(lastEmittedGrid, 0, sizeof(lastEmittedGrid));
    std::memset(prevSampleGrid, 0, sizeof(prevSampleGrid));
    motionEma = 0.0;
    wasMoving = false;
    lastEmitAtMs = 0;
  };

  while (!g_quit.load()) {
    bool wantStream = g_streaming.load();
    bool wantSnap = g_snapshotRequested.load();
    if (!wantStream && !wantSnap) {
      Sleep(20);
      continue;
    }
    StreamConfig cfg;
    {
      std::lock_guard<std::mutex> lock(g_configMutex);
      cfg = g_config;
    }
    uint64_t curGen = g_streamGeneration.load();
    if (curGen != activeGen) {
      activeGen = curGen;
      resetFilter();
      targetHwnd = nullptr;
      lastState.clear();
      lastTitle.clear();
      lastProcess.clear();
      lastStreamId.clear();
      initFailedLogged = false;
      cap.close();
    }
    if (cfg.streamMode != "wgc-window") {
      Sleep(20);
      continue;
    }
    int64_t loopNow = nowMs();
    if (targetHwnd == nullptr || (loopNow - lastCheckMs) >= 200) {
      lastCheckMs = loopNow;
      if (targetHwnd == nullptr) {
        HWND found = resolveWgcWindow(cfg);
        if (!found) {
          if (lastState != "closed") {
            emitStreamState(cfg, "closed", nullptr, "window not found");
            lastState = "closed";
            lastStreamId = cfg.streamId;
          }
          Sleep(150);
          continue;
        }
        std::string err;
        if (!cap.start(found, err)) {
          if (!initFailedLogged) {
            emitStreamState(cfg, "closed", found, "wgc init failed: " + err);
            initFailedLogged = true;
          }
          Sleep(400);
          continue;
        }
        initFailedLogged = false;
        targetHwnd = found;
        resetFilter();
      }
      if (!IsWindow(targetHwnd)) {
        emitStreamState(cfg, "closed", targetHwnd, "window closed");
        lastState = "closed";
        cap.close();
        targetHwnd = nullptr;
        continue;
      }
      WindowMeta meta = describeWindow(targetHwnd);
      std::string state = IsIconic(targetHwnd) ? "minimized" : "streaming";
      bool changed = state != lastState || meta.title != lastTitle || meta.process != lastProcess || cfg.streamId != lastStreamId ||
                     meta.bounds.x != lastBounds.x || meta.bounds.y != lastBounds.y ||
                     meta.bounds.w != lastBounds.w || meta.bounds.h != lastBounds.h;
      if (changed) {
        emitStreamState(cfg, state, targetHwnd);
        lastState = state;
        lastTitle = meta.title;
        lastProcess = meta.process;
        lastStreamId = cfg.streamId;
        lastBounds = meta.bounds;
      }
      {
        std::lock_guard<std::mutex> lock(g_roiMutex);
        g_activeRoi = meta.bounds;
        g_activeHwnd = targetHwnd;
      }
      if (IsIconic(targetHwnd)) {
        Sleep(120);
        continue;
      }
    }

    if (!IsWindow(targetHwnd)) {
      cap.close();
      targetHwnd = nullptr;
      continue;
    }
    WindowMeta meta = describeWindow(targetHwnd);
    int targetIntervalMs = cfg.maxIntervalMs;
    if (loopNow < g_postActionBoostUntilMs.load() || motionEma >= 0.04) {
      targetIntervalMs = cfg.minIntervalMs;
    } else if (motionEma >= 0.015) {
      targetIntervalMs = std::clamp(125, cfg.minIntervalMs, cfg.maxIntervalMs);
    } else if (motionEma >= 0.004) {
      targetIntervalMs = std::clamp(250, cfg.minIntervalMs, cfg.maxIntervalMs);
    }
    double adaptiveFps = 1000.0 / static_cast<double>(std::max(1, targetIntervalMs));

    FrameGrabResult grab;
    bool shouldEmit = false;
    std::string emitReason;
    GridDiffStats diffEmit{};
    GridDiffStats diffPrev{};
    bool forcedSnap = wantSnap ? g_snapshotRequested.exchange(false) : false;
    bool forcedInitial = wantStream && cfg.forceInitial && !hasEmittedGrid;

    auto decide = [&](const uint8_t* grid, double dirtyRatio) -> bool {
      int64_t t = nowMs();
      if (hasEmittedGrid) {
        diffEmit = diffLumaGrids(grid, lastEmittedGrid, cfg.blockDiffThreshold);
      } else {
        diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
      }
      if (hasPrevGrid) {
        diffPrev = diffLumaGrids(grid, prevSampleGrid, cfg.blockDiffThreshold);
      } else {
        diffPrev = diffEmit;
      }
      double instantMotion = std::max(diffPrev.changedRatio, dirtyRatio * 0.5);
      motionEma = 0.65 * motionEma + 0.35 * instantMotion;
      if (forcedSnap) {
        shouldEmit = true;
        emitReason = "snapshot";
      } else if (forcedInitial) {
        shouldEmit = true;
        emitReason = "initial";
      } else if (diffEmit.changedRatio >= cfg.diffThreshold && (t - lastEmitAtMs) >= cfg.minEmitGapMs) {
        shouldEmit = true;
        emitReason = "motion";
      } else if (wasMoving && diffPrev.changedRatio < 0.004 && diffEmit.changedRatio >= cfg.diffThreshold * 0.5 &&
                 (t - lastEmitAtMs) >= cfg.minEmitGapMs) {
        shouldEmit = true;
        emitReason = "settled";
      } else if (cfg.keepaliveMs > 0 && (t - lastEmitAtMs) >= cfg.keepaliveMs) {
        shouldEmit = true;
        emitReason = "keepalive";
      }
      wasMoving = diffPrev.changedRatio >= 0.015;
      std::memcpy(prevSampleGrid, grid, kGridTotal);
      hasPrevGrid = true;
      return shouldEmit;
    };

    bool gotFrame = false;
    int waitMs = (forcedInitial || forcedSnap)
        ? std::min(targetIntervalMs, 100)
        : std::max(10, targetIntervalMs);
    bool signaled = cap.waitForFrame(waitMs);
    AcquireStatus st = AcquireStatus::Timeout;
    if (signaled) {
      st = cap.grab(grab, decide);
    } else if (forcedSnap) {
      st = cap.grabCached(grab, [&](const uint8_t* g, double) {
        shouldEmit = true;
        emitReason = "snapshot";
        diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
        std::memcpy(prevSampleGrid, g, kGridTotal);
        hasPrevGrid = true;
        return true;
      });
    }
    if (st == AcquireStatus::GotFrame) {
      gotFrame = true;
      ++capturedCount;
    } else if (st == AcquireStatus::Timeout) {
      motionEma *= 0.6;
      wasMoving = false;
      if (forcedInitial && cap.active()) {
        st = cap.grabCached(grab, [&](const uint8_t* g, double) {
          shouldEmit = true;
          emitReason = "initial";
          diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
          std::memcpy(prevSampleGrid, g, kGridTotal);
          hasPrevGrid = true;
          return true;
        });
        if (st == AcquireStatus::GotFrame) gotFrame = true;
      }
    } else if (st == AcquireStatus::NoVisualChange) {
      ++droppedStatic;
    } else if (st == AcquireStatus::NeedReinit) {
      Sleep(60);
    }

    if (gotFrame && shouldEmit && !grab.roiBgra.empty()) {
      std::vector<uint8_t> jpegBytes;
      int outW = 0;
      int outH = 0;
      if (encoder.encode(grab.roiBgra.data(), grab.roiW, grab.roiH, grab.roiW * 4, cfg.maxWidth, cfg.jpegQuality, jpegBytes, outW, outH)) {
        std::memcpy(lastEmittedGrid, grab.grid, kGridTotal);
        hasEmittedGrid = true;
        {
          std::lock_guard<std::mutex> lock(g_roiMutex);
          g_activeFrameW = outW;
          g_activeFrameH = outH;
        }
        lastEmitAtMs = nowMs();
        ++seq;
        ++emittedCount;
        std::string b64 = base64Encode(jpegBytes.data(), jpegBytes.size());
        std::string thumbB64;
        if (cfg.thumbWidth > 0 && (lastEmitAtMs - lastThumbAtMs) >= std::max(50, cfg.thumbIntervalMs)) {
          std::vector<uint8_t> thumbJpeg;
          int tw = 0;
          int th = 0;
          if (encoder.encode(grab.roiBgra.data(), grab.roiW, grab.roiH, grab.roiW * 4, cfg.thumbWidth, cfg.thumbQuality, thumbJpeg, tw, th)) {
            thumbB64 = base64Encode(thumbJpeg.data(), thumbJpeg.size());
            lastThumbAtMs = lastEmitAtMs;
          }
        }
        std::ostringstream oss;
        oss << std::fixed << std::setprecision(4)
            << "{\"event\":\"frame\",\"streamId\":\"" << jsonEscape(cfg.streamId) << "\",\"seq\":" << seq
            << ",\"tMs\":" << lastEmitAtMs
            << ",\"width\":" << outW
            << ",\"height\":" << outH
            << ",\"srcX\":" << meta.bounds.x
            << ",\"srcY\":" << meta.bounds.y
            << ",\"srcW\":" << meta.bounds.w
            << ",\"srcH\":" << meta.bounds.h
            << ",\"dirtyRatio\":" << grab.dirtyRatio
            << ",\"changedBlockRatio\":" << diffEmit.changedRatio
            << ",\"meanAbsDiff\":" << diffEmit.meanAbsDiff
            << ",\"changedBlocks\":" << diffEmit.changedBlocks
            << ",\"totalBlocks\":" << kGridTotal
            << ",\"motionRate\":" << motionEma
            << ",\"adaptiveFps\":" << std::setprecision(2) << adaptiveFps
            << ",\"jpegBytes\":" << jpegBytes.size()
            << ",\"reason\":\"" << emitReason
            << "\",\"thumbBase64\":\"" << thumbB64
            << "\",\"jpegBase64\":\"" << b64 << "\"}";
        emitJsonLine(oss.str());
      }
    } else if (gotFrame && !shouldEmit) {
      ++droppedStatic;
    }

    if (gotFrame) {
      int64_t spent = nowMs() - loopNow;
      if (spent < targetIntervalMs) Sleep(static_cast<DWORD>(targetIntervalMs - spent));
    }

    int64_t tMetrics = nowMs();
    if (wantStream && (tMetrics - lastMetricsAtMs) >= 2000) {
      lastMetricsAtMs = tMetrics;
      std::ostringstream oss;
      oss << std::fixed << std::setprecision(4)
          << "{\"event\":\"metrics\",\"tMs\":" << tMetrics
          << ",\"backend\":\"wgc\",\"streamId\":\"" << jsonEscape(cfg.streamId)
          << "\",\"captured\":" << capturedCount
          << ",\"droppedStatic\":" << droppedStatic
          << ",\"emitted\":" << emittedCount
          << ",\"motionRate\":" << motionEma
          << ",\"adaptiveFps\":" << std::setprecision(2) << adaptiveFps << "}";
      emitJsonLine(oss.str());
    }
  }

  cap.close();
  if (readerThread.joinable()) readerThread.join();
  shutdownHumanInputWatch();
  encoder.reset();
  winrt::uninit_apartment();
  return 0;
}

} // namespace

int main(int argc, char** argv) {
  enablePerMonitorDpiAwareness();
  for (int i = 1; i < argc; ++i) {
    if (std::string(argv[i]) == "--wgc-window") return runWgcMain();
  }
  HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hrCo)) {
    emitError("CoInitializeEx failed");
    return 1;
  }

  WicJpegEncoder encoder;
  if (!encoder.init()) {
    emitError("WICImagingFactory initialization failed");
    CoUninitialize();
    return 1;
  }

  DxgiDuplicator dxgi;
  GdiCapturer gdi;
  bool useDxgi = dxgi.init();
  if (!useDxgi) {
    gdi.refreshBounds();
  }

  int initW = useDxgi ? dxgi.monW : gdi.monW;
  int initH = useDxgi ? dxgi.monH : gdi.monH;
  {
    std::lock_guard<std::mutex> lock(g_roiMutex);
    g_activeRoi = CaptureRect{useDxgi ? dxgi.monX : gdi.monX, useDxgi ? dxgi.monY : gdi.monY, initW, initH};
  }

  {
    std::ostringstream oss;
    oss << "{\"event\":\"ready\",\"backend\":\"" << (useDxgi ? "dxgi" : "gdi")
        << "\",\"screenWidth\":" << initW
        << ",\"screenHeight\":" << initH
        << ",\"epoch\":" << g_controlEpoch.load()
        << ",\"tMs\":" << nowMs() << "}";
    emitJsonLine(oss.str());
  }

  std::thread readerThread(commandReaderLoop);

  uint64_t activeGen = 0;
  uint64_t seq = 0;
  uint64_t capturedCount = 0;
  uint64_t droppedStatic = 0;
  uint64_t emittedCount = 0;
  bool hasEmittedGrid = false;
  bool hasPrevGrid = false;
  uint8_t lastEmittedGrid[kGridTotal]{};
  uint8_t prevSampleGrid[kGridTotal]{};
  double motionEma = 0.0;
  bool wasMoving = false;
  int64_t lastEmitAtMs = 0;
  int64_t lastMetricsAtMs = nowMs();
  int64_t lastThumbAtMs = 0;
  int dxgiConsecutiveErrors = 0;

  while (!g_quit.load()) {
    bool wantStream = g_streaming.load();
    bool wantSnap = g_snapshotRequested.load();
    if (!wantStream && !wantSnap) {
      Sleep(20);
      continue;
    }

    StreamConfig cfg;
    {
      std::lock_guard<std::mutex> lock(g_configMutex);
      cfg = g_config;
    }

    uint64_t curGen = g_streamGeneration.load();
    if (curGen != activeGen) {
      activeGen = curGen;
      hasEmittedGrid = false;
      hasPrevGrid = false;
      motionEma = 0.0;
      wasMoving = false;
      lastEmitAtMs = 0;
    }

    int monX = useDxgi ? dxgi.monX : gdi.monX;
    int monY = useDxgi ? dxgi.monY : gdi.monY;
    int monW = useDxgi ? dxgi.monW : gdi.monW;
    int monH = useDxgi ? dxgi.monH : gdi.monH;
    HWND matchedHwnd = nullptr;
    CaptureRect roi = resolveCaptureRoi(cfg, monX, monY, monW, monH, &matchedHwnd);
    {
      std::lock_guard<std::mutex> lock(g_roiMutex);
      g_activeRoi = roi;
      g_activeHwnd = matchedHwnd;
    }

    int64_t loopNow = nowMs();
    bool inBoost = loopNow < g_postActionBoostUntilMs.load();
    int targetIntervalMs = cfg.maxIntervalMs;
    if (inBoost || motionEma >= 0.04) {
      targetIntervalMs = cfg.minIntervalMs;
    } else if (motionEma >= 0.015) {
      targetIntervalMs = std::clamp(125, cfg.minIntervalMs, cfg.maxIntervalMs);
    } else if (motionEma >= 0.004) {
      targetIntervalMs = std::clamp(250, cfg.minIntervalMs, cfg.maxIntervalMs);
    }
    double adaptiveFps = 1000.0 / static_cast<double>(std::max(1, targetIntervalMs));

    FrameGrabResult grab;
    bool shouldEmit = false;
    std::string emitReason;
    GridDiffStats diffEmit{};
    GridDiffStats diffPrev{};
    bool forcedInitial = wantStream && cfg.forceInitial && !hasEmittedGrid;
    ZoomRequest zoom;
    bool forcedSnap = false;
    if (g_snapshotRequested.load()) {
      std::lock_guard<std::mutex> lock(g_snapshotMutex);
      forcedSnap = g_snapshotRequested.exchange(false);
      std::swap(zoom, g_pendingZoom);
    }

    auto decide = [&](const uint8_t* grid, double dirtyRatio) -> bool {
      int64_t t = nowMs();
      if (hasEmittedGrid) {
        diffEmit = diffLumaGrids(grid, lastEmittedGrid, cfg.blockDiffThreshold);
      } else {
        diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
      }
      if (hasPrevGrid) {
        diffPrev = diffLumaGrids(grid, prevSampleGrid, cfg.blockDiffThreshold);
      } else {
        diffPrev = diffEmit;
      }

      double instantMotion = std::max(diffPrev.changedRatio, dirtyRatio * 0.5);
      motionEma = 0.65 * motionEma + 0.35 * instantMotion;

      if (forcedSnap) {
        shouldEmit = true;
        emitReason = "snapshot";
      } else if (forcedInitial) {
        shouldEmit = true;
        emitReason = "initial";
      } else if (diffEmit.changedRatio >= cfg.diffThreshold && (t - lastEmitAtMs) >= cfg.minEmitGapMs) {
        shouldEmit = true;
        emitReason = "motion";
      } else if (wasMoving && diffPrev.changedRatio < 0.004 && diffEmit.changedRatio >= cfg.diffThreshold * 0.5 &&
                 (t - lastEmitAtMs) >= cfg.minEmitGapMs) {
        shouldEmit = true;
        emitReason = "settled";
      } else if (cfg.keepaliveMs > 0 && (t - lastEmitAtMs) >= cfg.keepaliveMs) {
        shouldEmit = true;
        emitReason = "keepalive";
      }

      wasMoving = diffPrev.changedRatio >= 0.015;
      std::memcpy(prevSampleGrid, grid, kGridTotal);
      hasPrevGrid = true;
      return shouldEmit;
    };

    bool gotFrame = false;
    if (useDxgi) {
      int waitTimeout = (forcedInitial || forcedSnap) ? 50 : std::min(targetIntervalMs, 100);
      AcquireStatus st = dxgi.acquireAndInspect(waitTimeout, roi, grab, decide);
      if (st == AcquireStatus::GotFrame) {
        dxgiConsecutiveErrors = 0;
        gotFrame = true;
        ++capturedCount;
      } else if (st == AcquireStatus::Timeout || (forcedSnap && st == AcquireStatus::NoVisualChange)) {
        dxgiConsecutiveErrors = 0;
        // Decay motion EMA during static periods so adaptive FPS smoothly drops back down.
        motionEma *= 0.6;
        wasMoving = false;
        if (forcedInitial || forcedSnap) {
          if (dxgi.readCachedRoi(roi, grab)) {
            shouldEmit = true;
            emitReason = forcedSnap ? "snapshot" : "initial";
            diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
            std::memcpy(prevSampleGrid, grab.grid, kGridTotal);
            hasPrevGrid = true;
            gotFrame = true;
          } else {
            // Very first frame on a completely static screen before DXGI receives a DWM present:
            // grab once via GDI so initial frame is guaranteed immediate (<15ms).
            gdi.refreshBounds();
            CaptureRect gdiRoi = resolveCaptureRoi(cfg, gdi.monX, gdi.monY, gdi.monW, gdi.monH);
            if (gdi.grab(gdiRoi, grab, [&](const uint8_t* g, double) {
                  shouldEmit = true;
                  emitReason = forcedSnap ? "snapshot" : "initial";
                  diffEmit = GridDiffStats{kGridTotal, 1.0, 1.0};
                  std::memcpy(prevSampleGrid, g, kGridTotal);
                  hasPrevGrid = true;
                  return true;
                })) {
              gotFrame = true;
            }
          }
        }
      } else if (st == AcquireStatus::NoVisualChange) {
        ++droppedStatic;
        motionEma *= 0.7;
      } else if (st == AcquireStatus::NeedReinit) {
        ++dxgiConsecutiveErrors;
        Sleep(100);
        bool reinitOk = dxgi.init();
        if (!reinitOk || dxgiConsecutiveErrors >= 3) {
          if (!reinitOk) dxgi.reset();
          useDxgi = false;
          gdi.refreshBounds();
          emitError("DXGI access lost repeatedly; switched to GDI adaptive capture fallback");
        }
      }
    } else {
      gdi.refreshBounds();
      roi = resolveCaptureRoi(cfg, gdi.monX, gdi.monY, gdi.monW, gdi.monH);
      {
        std::lock_guard<std::mutex> lock(g_roiMutex);
        g_activeRoi = roi;
      }
      if (gdi.grab(roi, grab, decide)) {
        gotFrame = true;
        ++capturedCount;
      }
      if (!forcedInitial && !forcedSnap) {
        Sleep(static_cast<DWORD>(targetIntervalMs));
      }
    }

    if (gotFrame && shouldEmit && !grab.roiBgra.empty()) {
      POINT cursor{};
      bool hasCursor = std::any_of(zoom.regions.begin(), zoom.regions.end(),
          [](const ZoomRegion& region) { return region.mode == "cursor"; }) && GetCursorPos(&cursor);
      std::vector<uint8_t> jpegBytes;
      int outW = 0, outH = 0;
      if (encoder.encode(
              grab.roiBgra.data(),
              grab.roiW,
              grab.roiH,
              grab.roiW * 4,
              cfg.maxWidth,
              cfg.jpegQuality,
              jpegBytes,
              outW,
              outH)) {
        std::memcpy(lastEmittedGrid, grab.grid, kGridTotal);
        hasEmittedGrid = true;
        {
          std::lock_guard<std::mutex> lock(g_roiMutex);
          g_activeFrameW = outW;
          g_activeFrameH = outH;
        }
        lastEmitAtMs = nowMs();
        ++seq;
        ++emittedCount;

        std::string b64 = base64Encode(jpegBytes.data(), jpegBytes.size());
        std::string thumbB64;
        if (cfg.thumbWidth > 0 && (lastEmitAtMs - lastThumbAtMs) >= std::max(50, cfg.thumbIntervalMs)) {
          std::vector<uint8_t> thumbJpeg;
          int tw = 0, th = 0;
          if (encoder.encode(grab.roiBgra.data(), grab.roiW, grab.roiH, grab.roiW * 4, cfg.thumbWidth, cfg.thumbQuality, thumbJpeg, tw, th)) {
            thumbB64 = base64Encode(thumbJpeg.data(), thumbJpeg.size());
            lastThumbAtMs = lastEmitAtMs;
          }
        }
        std::ostringstream oss;
        oss << std::fixed << std::setprecision(4)
            << "{\"event\":\"frame\",\"streamId\":\"" << jsonEscape(cfg.streamId) << "\",\"seq\":" << seq
            << ",\"tMs\":" << lastEmitAtMs
            << ",\"width\":" << outW
            << ",\"height\":" << outH
            << ",\"srcX\":" << grab.roiX
            << ",\"srcY\":" << grab.roiY
            << ",\"srcW\":" << grab.roiW
            << ",\"srcH\":" << grab.roiH
            << ",\"dirtyRatio\":" << grab.dirtyRatio
            << ",\"changedBlockRatio\":" << diffEmit.changedRatio
            << ",\"meanAbsDiff\":" << diffEmit.meanAbsDiff
            << ",\"changedBlocks\":" << diffEmit.changedBlocks
            << ",\"totalBlocks\":" << kGridTotal
            << ",\"motionRate\":" << motionEma
            << ",\"adaptiveFps\":" << std::setprecision(2) << adaptiveFps
            << ",\"jpegBytes\":" << jpegBytes.size()
            << ",\"reason\":\"" << emitReason
            << "\",\"thumbBase64\":\"" << thumbB64
            << "\",\"jpegBase64\":\"" << b64 << "\"";
        if (!zoom.id.empty()) {
          oss << ",\"zoom\":{\"zoomId\":\"" << jsonEscape(zoom.id) << "\",\"views\":[";
          for (size_t i = 0; i < zoom.regions.size(); ++i) {
            if (i) oss << ",";
            if (zoom.refW != outW || zoom.refH != outH) oss << "{\"error\":\"overview size changed\"}";
            else appendZoomView(oss, encoder, grab, zoom.regions[i], outW, outH, hasCursor ? &cursor : nullptr);
          }
          oss << "]}";
        }
        oss << "}";
        emitJsonLine(oss.str());
      }
    } else if (gotFrame && !shouldEmit) {
      ++droppedStatic;
    }

    // Pace DXGI loop during intense continuous animation so we don't spin faster than minIntervalMs
    if (useDxgi && gotFrame) {
      int64_t spent = nowMs() - loopNow;
      if (spent < cfg.minIntervalMs) {
        Sleep(static_cast<DWORD>(cfg.minIntervalMs - spent));
      }
    }

    int64_t tMetrics = nowMs();
    if (wantStream && (tMetrics - lastMetricsAtMs) >= 2000) {
      lastMetricsAtMs = tMetrics;
      std::ostringstream oss;
      oss << std::fixed << std::setprecision(4)
          << "{\"event\":\"metrics\",\"tMs\":" << tMetrics
          << ",\"backend\":\"" << (useDxgi ? "dxgi" : "gdi")
          << "\",\"captured\":" << capturedCount
          << ",\"droppedStatic\":" << droppedStatic
          << ",\"emitted\":" << emittedCount
          << ",\"motionRate\":" << motionEma
          << ",\"adaptiveFps\":" << std::setprecision(2) << adaptiveFps << "}";
      emitJsonLine(oss.str());
    }
  }

  if (readerThread.joinable()) readerThread.join();
  shutdownHumanInputWatch();
  dxgi.reset();
  encoder.reset();
  CoUninitialize();
  return 0;
}
