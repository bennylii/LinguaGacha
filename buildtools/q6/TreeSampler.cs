using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Q6TreeSampler
{
    private const int SystemProcessInformation = 5;
    private const int StatusInfoLengthMismatch = unchecked((int)0xC0000004);
    private const int MainInterval = 50;
    private const int TreeInterval = 100;

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString
    {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperations, WriteOperations, OtherOperations, Read, Write, Other;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryCounters
    {
        public uint Size, PageFaults;
        public UIntPtr PeakWorking, Working, QuotaPeakPaged, QuotaPaged, QuotaPeakNonPaged,
            QuotaNonPaged, Pagefile, PeakPagefile, Private;
    }

    [DllImport("ntdll.dll")] private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returnLength);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool K32GetProcessMemoryInfo(IntPtr process, ref MemoryCounters counters, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetProcessIoCounters(IntPtr process, out IoCounters counters);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder buffer, ref int size);

    private sealed class SnapshotEntry
    {
        public int Parent;
        public long Birth;
        public string Exe;
    }

    private sealed class Counters
    {
        public long Birth, Private, Working, Cpu;
        public ulong Read, Write;
        public string ImagePath;
    }

    public static void Run(int root, string exe, long launched, string output, string stop)
    {
        using (var process = Process.GetProcessById(root))
        {
            string actual = process.MainModule.FileName;
            if (!String.Equals(Path.GetFullPath(exe), actual, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Sampler root executable does not match the binding");
            long birth = Birth(process);
            // Windows creation/wall time and the driver clock have millisecond granularity.
            if (birth < launched - 100 || birth > Now() + 100)
                throw new InvalidOperationException("Sampler root is not from this launch");
            Capture(root, birth, output, stop);
        }
    }

    private static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
    private static long Birth(Process process) { return new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds(); }

    private static Dictionary<int, SnapshotEntry> Snapshot()
    {
        // Use NtQuerySystemInformation(SystemProcessInformation) so every snapshot entry carries
        // its kernel CreateTime without requiring OpenProcess. This prevents PID reuse (e.g. a
        // new Electron child reusing a boot-time smss.exe PID that is still referenced as PPID
        // by protected csrss.exe) from tripping OpenProcess ACCESS_DENIED and poisoning `complete`.
        int pidOffset = IntPtr.Size == 8 ? 0x50 : 0x44;
        int ppidOffset = IntPtr.Size == 8 ? 0x58 : 0x48;
        int length = 1 << 20;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            int returned;
            int status;
            while ((status = NtQuerySystemInformation(SystemProcessInformation, buffer, length, out returned)) == StatusInfoLengthMismatch)
            {
                Marshal.FreeHGlobal(buffer);
                length = Math.Max(length * 2, returned + 65536);
                buffer = Marshal.AllocHGlobal(length);
            }
            if (status != 0) throw new InvalidOperationException("NtQuerySystemInformation failed: 0x" + status.ToString("X8"));
            var processes = new Dictionary<int, SnapshotEntry>();
            IntPtr cursor = buffer;
            while (true)
            {
                int nextOffset = Marshal.ReadInt32(cursor, 0);
                long createTime = Marshal.ReadInt64(cursor, 0x20);
                var image = (UnicodeString)Marshal.PtrToStructure(IntPtr.Add(cursor, 0x38), typeof(UnicodeString));
                int pid = unchecked((int)Marshal.ReadIntPtr(cursor, pidOffset).ToInt64());
                int ppid = unchecked((int)Marshal.ReadIntPtr(cursor, ppidOffset).ToInt64());
                string exe = image.Length > 0 && image.Buffer != IntPtr.Zero
                    ? Marshal.PtrToStringUni(image.Buffer, image.Length / 2)
                    : "";
                long birth = createTime > 116444736000000000L
                    ? (createTime - 116444736000000000L) / 10000L
                    : 0L;
                processes[pid] = new SnapshotEntry { Parent = ppid, Birth = birth, Exe = exe };
                if (nextOffset == 0) break;
                cursor = IntPtr.Add(cursor, nextOffset);
            }
            return processes;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool IsImeCandidateExe(string exe)
    {
        // Only inspect full image path for the known Windows Sogou IME background daemon
        // injected into arbitrary GUI processes on this host; never skip app/worker processes.
        return String.Equals(exe, "SGTool.exe", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsHostImeDaemon(string exe, string imagePath)
    {
        return IsImeCandidateExe(exe) &&
            !String.IsNullOrEmpty(imagePath) &&
            imagePath.IndexOf("\\SogouInput\\", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static Counters Read(int pid, bool queryImage = false)
    {
        // Process.PrivateMemorySize64 may refresh the full machine process list for every PID.
        // Read PROCESS_MEMORY_COUNTERS_EX.PrivateUsage directly using one handle per identity.
        var handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (handle == IntPtr.Zero) return null;
        try
        {
            long created, exited, kernel, user;
            IoCounters io;
            var memory = new MemoryCounters { Size = (uint)Marshal.SizeOf(typeof(MemoryCounters)) };
            if (!GetProcessTimes(handle, out created, out exited, out kernel, out user) || exited != 0 ||
                !K32GetProcessMemoryInfo(handle, ref memory, memory.Size) || !GetProcessIoCounters(handle, out io)) return null;
            string imagePath = null;
            if (queryImage)
            {
                var buffer = new StringBuilder(1024);
                int size = buffer.Capacity;
                if (QueryFullProcessImageNameW(handle, 0, buffer, ref size)) imagePath = buffer.ToString();
            }
            return new Counters { Birth = (created - 116444736000000000L) / 10000L,
                Private = (long)memory.Private.ToUInt64(), Working = (long)memory.Working.ToUInt64(),
                Cpu = (kernel + user) / 10000L, Read = io.Read, Write = io.Write, ImagePath = imagePath };
        }
        finally { CloseHandle(handle); }
    }

    private static void Capture(int root, long birth, string output, string stop)
    {
        using (var writer = new StreamWriter(new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.Read)))
        {
            writer.WriteLine("stream,scheduled_ms,at_ms,cost_ms,complete,private_bytes,working_bytes,cpu_ms,read_bytes,write_bytes,identities");
            writer.Flush();
            var known = new Dictionary<int, long> { { root, birth } };
            var ignoredImeDaemons = new HashSet<string>(StringComparer.Ordinal);
            // Fixed deadlines preserve holes instead of disguising stalls as a longer interval.
            var clock = Stopwatch.StartNew();
            long epoch = Now();
            long next = 0;
            bool root_gone = false;
            while (!File.Exists(stop))
            {
                var elapsed = clock.ElapsedMilliseconds;
                if (elapsed < next) { Thread.Sleep((int)Math.Min(10, next - elapsed)); continue; }
                next = elapsed / MainInterval * MainInterval;
                long at = epoch + elapsed;
                var main = Read(root);
                root_gone |= main != null && main.Birth != birth;
                var mains = new Dictionary<int, Counters>();
                if (!root_gone && main != null) mains[root] = main;
                Write(writer, "main", epoch + next, at, clock.ElapsedMilliseconds - elapsed, mains.Count == 1, mains);
                if (next % TreeInterval == 0)
                {
                    var tree = new Dictionary<int, Counters>(mains);
                    var all = Snapshot();
                    SnapshotEntry rootEntry;
                    root_gone |= !all.TryGetValue(root, out rootEntry) || rootEntry.Birth != birth;
                    bool complete = mains.Count == 1 && !root_gone;
                    // A discovered descendant keeps its identity after its parent exits. PID reuse
                    // never resurrects a previously discovered member with the old creation time.
                    foreach (var member in known)
                    {
                        SnapshotEntry memberEntry;
                        if (member.Key == root || !all.TryGetValue(member.Key, out memberEntry)) continue;
                        if (memberEntry.Birth != member.Value) continue;
                        var counts = Read(member.Key);
                        if (counts == null) complete = false;
                        else if (counts.Birth == member.Value) tree[member.Key] = counts;
                    }
                    var attempted = new HashSet<int>(tree.Keys);
                    attempted.Add(root);
                    bool added;
                    do
                    {
                        added = false;
                        foreach (var link in all)
                        {
                            Counters parent;
                            if (!tree.TryGetValue(link.Value.Parent, out parent) || !attempted.Add(link.Key)) continue;
                            if (link.Value.Birth < parent.Birth) continue;
                            bool checkImage = IsImeCandidateExe(link.Value.Exe);
                            var counts = Read(link.Key, checkImage);
                            if (counts == null) complete = false;
                            else if (counts.Birth >= parent.Birth)
                            {
                                if (checkImage && IsHostImeDaemon(link.Value.Exe, counts.ImagePath))
                                {
                                    string id = link.Key + ":" + counts.Birth;
                                    if (ignoredImeDaemons.Add(id))
                                    {
                                        Console.Error.WriteLine("[sampler] ignored host IME daemon " + id + " image=" + counts.ImagePath);
                                    }
                                    continue;
                                }
                                tree[link.Key] = counts;
                                known[link.Key] = counts.Birth;
                                added = true;
                            }
                        }
                    } while (added);
                    Write(writer, "tree", epoch + next, at, clock.ElapsedMilliseconds - elapsed, complete, tree);
                }
                writer.Flush();
                next += MainInterval;
            }
        }
    }

    private static void Write(StreamWriter writer, string stream, long scheduled, long at, long cost, bool complete, Dictionary<int, Counters> tick)
    {
        long memory = 0, working = 0, cpu = 0;
        ulong read = 0, write = 0;
        var identities = new List<string>();
        foreach (var entry in tick)
        {
            var value = entry.Value;
            memory += value.Private;
            working += value.Working;
            cpu += value.Cpu;
            read += value.Read;
            write += value.Write;
            identities.Add(entry.Key + ":" + value.Birth);
        }
        identities.Sort(StringComparer.Ordinal);
        writer.WriteLine(String.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3},{4},{5},{6},{7},{8},{9},{10}",
            stream, scheduled, at, cost, complete ? 1 : 0, memory, working, cpu, read, write, String.Join(";", identities)));
    }
}
