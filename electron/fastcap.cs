using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

class FastCap {
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

    static int Main(string[] args) {
        try {
            if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
                SetProcessDPIAware();
            }
        } catch {
            try { SetProcessDPIAware(); } catch {}
        }

        if (args.Length < 5) return 1;
        int x = int.Parse(args[0]);
        int y = int.Parse(args[1]);
        int w = Math.Max(1, int.Parse(args[2]));
        int h = Math.Max(1, int.Parse(args[3]));
        string outPath = args[4];

        using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            bmp.Save(outPath, ImageFormat.Png);
        }
        return 0;
    }
}
