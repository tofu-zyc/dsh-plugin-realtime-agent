using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class MicCapture {
  const int WAVE_MAPPER = -1;
  const int WAVE_FORMAT_PCM = 1;
  const int CALLBACK_FUNCTION = 0x00030000;
  const int WIM_DATA = 0x3C0;

  [StructLayout(LayoutKind.Sequential)]
  struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

  [DllImport("winmm.dll")] static extern uint waveInOpen(out IntPtr hwi, int uDeviceID, ref WAVEFORMATEX lpFormat, WaveInProc dwCallback, IntPtr dwInstance, int fdwOpen);
  [DllImport("winmm.dll")] static extern uint waveInPrepareHeader(IntPtr hwi, IntPtr lpWaveHdr, int uSize);
  [DllImport("winmm.dll")] static extern uint waveInUnprepareHeader(IntPtr hwi, IntPtr lpWaveHdr, int uSize);
  [DllImport("winmm.dll")] static extern uint waveInAddBuffer(IntPtr hwi, IntPtr lpWaveHdr, int uSize);
  [DllImport("winmm.dll")] static extern uint waveInStart(IntPtr hwi);
  [DllImport("winmm.dll")] static extern uint waveInStop(IntPtr hwi);
  [DllImport("winmm.dll")] static extern uint waveInReset(IntPtr hwi);
  [DllImport("winmm.dll")] static extern uint waveInClose(IntPtr hwi);

  static readonly object OutLock = new object();
  static IntPtr hWaveIn;
  static WaveInProc callbackDelegate;

  static void Emit(string line) {
    lock (OutLock) {
      Console.Out.WriteLine(line);
      Console.Out.Flush();
    }
  }

  static void OnWaveIn(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
    if (uMsg != WIM_DATA) return;
    int headerSize = Marshal.SizeOf(typeof(WAVEHDR));
    WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
    int len = (int)hdr.dwBytesRecorded;
    if (len > 0) {
      byte[] buffer = new byte[len];
      Marshal.Copy(hdr.lpData, buffer, 0, len);
      Emit("{\"type\":\"pcm\",\"data\":\"" + Convert.ToBase64String(buffer) + "\"}");
    }
    waveInAddBuffer(hwi, dwParam1, headerSize);
  }

  static int Main() {
    try {
      WAVEFORMATEX format = new WAVEFORMATEX();
      format.wFormatTag = WAVE_FORMAT_PCM;
      format.nChannels = 1;
      format.nSamplesPerSec = 16000;
      format.wBitsPerSample = 16;
      format.nBlockAlign = 2;
      format.nAvgBytesPerSec = 32000;
      format.cbSize = 0;
      callbackDelegate = new WaveInProc(OnWaveIn);
      uint result = waveInOpen(out hWaveIn, WAVE_MAPPER, ref format, callbackDelegate, IntPtr.Zero, CALLBACK_FUNCTION);
      if (result != 0) {
        Emit("{\"type\":\"error\",\"message\":\"waveInOpen failed " + result + "\"}");
        return 1;
      }
      const int bufferCount = 6;
      const int bufferBytes = 1600;
      int headerSize = Marshal.SizeOf(typeof(WAVEHDR));
      IntPtr[] headers = new IntPtr[bufferCount];
      IntPtr[] data = new IntPtr[bufferCount];
      for (int i = 0; i < bufferCount; i++) {
        data[i] = Marshal.AllocHGlobal(bufferBytes);
        WAVEHDR hdr = new WAVEHDR();
        hdr.lpData = data[i];
        hdr.dwBufferLength = (uint)bufferBytes;
        headers[i] = Marshal.AllocHGlobal(headerSize);
        Marshal.StructureToPtr(hdr, headers[i], false);
        waveInPrepareHeader(hWaveIn, headers[i], headerSize);
        waveInAddBuffer(hWaveIn, headers[i], headerSize);
      }
      waveInStart(hWaveIn);
      Emit("{\"type\":\"ready\"}");
      ManualResetEvent done = new ManualResetEvent(false);
      Thread reader = new Thread(delegate() {
        try { while (Console.ReadLine() != null) { } } catch { }
        done.Set();
      });
      reader.IsBackground = true;
      reader.Start();
      done.WaitOne();
      waveInStop(hWaveIn);
      waveInReset(hWaveIn);
      for (int i = 0; i < bufferCount; i++) {
        waveInUnprepareHeader(hWaveIn, headers[i], headerSize);
        Marshal.FreeHGlobal(headers[i]);
        Marshal.FreeHGlobal(data[i]);
      }
      waveInClose(hWaveIn);
      return 0;
    } catch (Exception ex) {
      Emit("{\"type\":\"error\",\"message\":\"" + ex.Message.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}");
      return 1;
    }
  }
}
