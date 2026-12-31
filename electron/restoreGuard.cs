// Windows only. No user path or payload is passed on the command line.
// A private replacement either commits via a filesystem transaction or fails.
// There is no fallback to a plaintext backup or an unguarded write.
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

static class RestoreGuard {
    const uint Read = 0x80000000, Write = 0x40000000, Delete = 0x10000;
    const uint OpenExisting = 3, CreateNew = 1, NoFollow = 0x00200000;
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint attrs, createdLow, createdHigh, accessedLow, accessedHigh, writeLow, writeHigh;
        public uint volume, sizeHigh, sizeLow, links, idHigh, idLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo {
        public long created, accessed, modified, changed;
        public uint attributes;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr sa,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileTransacted(string path, uint access, uint share, IntPtr sa,
        uint disposition, uint flags, IntPtr template, SafeFileHandle tx, IntPtr view, IntPtr ext);
    [DllImport("KtmW32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateTransaction(IntPtr sa, IntPtr uow, int opts, int level, int flags, int timeout, IntPtr desc);
    [DllImport("KtmW32.dll", SetLastError=true)]
    static extern bool CommitTransaction(SafeFileHandle tx);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int c, out BasicInfo info, int size);
    [DllImport("kernel32.dll", SetLastError=true, EntryPoint="GetFileInformationByHandleEx")]
    static extern bool GetStreams(SafeFileHandle h, int c, [Out] byte[] buffer, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, ref int flag, int size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle h, StringBuilder s, uint size, uint flags);

    static void Check(bool ok) {
        if (!ok) throw new IOException(Marshal.GetLastWin32Error().ToString());
    }

    static string Ns(long ticks) { return ((ticks - 116444736000000000L) * 100L).ToString(); }

    static void Verify(SafeFileHandle h, string path, string identity, string mtime, string ctime, bool folder) {
        FileInfo info;
        BasicInfo basic;
        Check(GetFileInformationByHandle(h, out info));
        Check(GetFileInformationByHandleEx(h, 0, out basic, Marshal.SizeOf(typeof(BasicInfo))));
        var final = new StringBuilder(32768);
        var n = GetFinalPathNameByHandle(h, final, (uint)final.Capacity, 0);
        var id = ((ulong)info.idHigh << 32) | info.idLow;
        var suffix = ":" + id + ":" + Ns(basic.created);
        // Electron can return dev=0 for lstat on a directory. The file itself
        // always uses the volume serial from fstat.
        if (n == 0 || n >= final.Capacity || !String.Equals(final.ToString(), path, StringComparison.OrdinalIgnoreCase) ||
            (info.attrs & 0x400) != 0 || (folder != ((info.attrs & 16) != 0)) ||
            (identity != info.volume + suffix && !(folder && identity == "0" + suffix))) throw new IOException("identity");
        if (folder) return;
        if (info.links != 1 || (info.attrs & 1) != 0 || info.sizeHigh != 0 || info.sizeLow > 4 * 1024 * 1024 ||
            Ns(basic.modified) != mtime || Ns(basic.changed) != ctime) throw new IOException("changed");
    }

    static void CheckBytes(FileStream file, string expected) {
        using (var sha = SHA256.Create()) {
            if (Convert.ToBase64String(sha.ComputeHash(file)) != expected) throw new IOException("content");
        }
    }

    static void Process(string line) {
        var parts = line.Split('|');
        if (parts.Length != 8) throw new IOException("protocol");
        string op = parts[0];
        string path = Encoding.UTF8.GetString(Convert.FromBase64String(parts[1]));
        if (path.Length < 4 || path[1] != ':' || path[2] != '\\' || path.IndexOf(':', 2) >= 0)
            throw new IOException("path");
        string parent = path.Substring(0, path.LastIndexOf('\\'));
        path = @"\\?\" + path;
        parent = @"\\?\" + parent;
        using (var directory = CreateFile(parent, 0x80, 3, IntPtr.Zero, OpenExisting, NoFollow | 0x02000000, IntPtr.Zero)) {
            Check(!directory.IsInvalid);
            Verify(directory, parent, parts[2], "", "", true);
            if (op == "remove") {
                // No sharing: reject even an existing writer that allows delete.
                using (var h = CreateFile(path, Read | Delete, 0, IntPtr.Zero, OpenExisting, NoFollow, IntPtr.Zero)) {
                    Check(!h.IsInvalid);
                    Verify(h, path, parts[3], parts[4], parts[5], false);
                    var streams = new byte[4096];
                    Check(GetStreams(h, 7, streams, streams.Length));
                    if (BitConverter.ToUInt32(streams, 0) != 0) throw new IOException("streams");
                    using (var file = new FileStream(h, FileAccess.Read)) {
                        CheckBytes(file, parts[6]);
                        int delete = 1;
                        Check(SetFileInformationByHandle(h, 4, ref delete, 4));
                    }
                }
                return;
            }
            if (op != "replace" && op != "create") throw new IOException("operation");
            var content = Convert.FromBase64String(parts[7]);
            if (content.Length > 4 * 1024 * 1024) throw new IOException("size");
            using (var tx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 15000, IntPtr.Zero)) {
                Check(!tx.IsInvalid);
                using (var h = CreateFileTransacted(path, Read | Write, 0, IntPtr.Zero,
                    op == "create" ? CreateNew : OpenExisting, NoFollow, IntPtr.Zero, tx, IntPtr.Zero, IntPtr.Zero)) {
                    Check(!h.IsInvalid);
                    if (op == "replace") Verify(h, path, parts[3], parts[4], parts[5], false);
                    using (var file = new FileStream(h, FileAccess.ReadWrite)) {
                        if (op == "replace") CheckBytes(file, parts[6]);
                        file.Position = 0;
                        file.Write(content, 0, content.Length);
                        file.SetLength(content.Length);
                        file.Flush(true);
                    }
                }
                Check(CommitTransaction(tx));
            }
        }
    }

    static void Main() {
        string line;
        while ((line = Console.ReadLine()) != null) {
            try { Process(line); Console.WriteLine("ok"); }
            catch (IOException ex) {
                int code;
                Console.WriteLine(Int32.TryParse(ex.Message, out code) ? code.ToString() : "conflict");
            }
            catch { Console.WriteLine("failed"); }
        }
    }
}
