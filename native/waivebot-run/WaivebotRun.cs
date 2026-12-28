// waivebot-run.exe: starts one program inside a Windows AppContainer, held in a job object.
//
// This is the whole of the command sandbox on Windows. The app (the agent host) never starts a bot's command
// itself when this helper is in force: it writes a request file, starts this helper with the file's path as the
// only argument, and talks to the program through the helper's own standard streams, which the program inherits.
//
// WHAT IT DOES, IN ORDER
//   1. Reads the request (a JSON file; see "Request" below).
//   2. Creates the AppContainer profile named in the request, or opens it when it exists, and takes its SID.
//   3. Gives that SID access, by ACL, to exactly the folders the request lists. Nothing else on the disk names
//      the SID, and an AppContainer process is refused wherever neither its own SID nor the group
//      "ALL APPLICATION PACKAGES" is named. That is the confinement: what is not granted is not reachable.
//      A protected place INSIDE a listed folder is closed by cutting it off from what the folder hands down
//      (see "Seals"), never by a Deny entry: Windows does not honour a Deny entry that names a container.
//   4. Creates a job object that ends every process in it when its last handle closes, starts the program
//      suspended inside the AppContainer, puts it in the job, and only then lets it run.
//   5. Waits for the program, enforces the time limit by ending the whole job, and exits with the program's
//      exit code.
//
// WHY STOP WORKS
//   The job's only handle is held by this process and is not inheritable. If this helper is ended by any means
//   (the app's Stop, the app crashing, the task manager), Windows closes the handle, and
//   JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE ends the program and everything it started, however deep, including
//   processes whose parent has already gone. The app relies on exactly this.
//
// WHAT AN APPCONTAINER DOES AND DOES NOT DO (read this before changing anything)
//   - Files: the process CAN read the Windows folder and Program Files (those carry an entry for
//     "ALL APPLICATION PACKAGES"). It CANNOT read the user's profile, other apps' data or other drives' folders
//     unless this helper granted them. So a tool installed anywhere else (a per-user Node, Git or Python, the
//     npm shims in %APPDATA%\npm, a Python in C:\Python313) does not start in here unless the app passes its
//     folder. The app passes the folders of the tools it found; it cannot know every tool.
//   - Profile folders: the app points USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and TMP at a scratch folder of
//     its own and lists that folder as read-write. Without a writable TEMP most programs fail early.
//   - Network: with no capabilities the process has no network at all. With "internetClient" it may open
//     connections to the internet; with "privateNetworkClientServer" it may also reach the home or office
//     network. Loopback (127.0.0.1, ::1) is blocked for AppContainers in both cases, by Windows itself. No
//     exemption is added here: a command cannot reach a model server or any other program listening on this
//     computer. That is intended for "network off" and is a known limit for "network on".
//   - Named objects (events, mutexes, shared memory) live in a namespace of the container's own; a program that
//     expects to find an object made by a program outside does not find it.
//   - Console: the program is started without a console window (CREATE_NO_WINDOW) and with the helper's three
//     standard handles, which are pipes held by the app.
//   - An AppContainer is not a virtual machine. It shares the kernel, the user account and the session with
//     everything else; a flaw in Windows can lead out of it.
//
// THE OTHER THING IT DOES
//   "--wake-at" and "--wake-policy" have nothing to do with the container: the app cannot set a timer that ends
//   the computer's sleep, so this program holds one for a scheduled task (see "WakeTimer").
//
// ACCESS RIGHTS STAY ON THE DISK
//   An ACL entry outlives the process. The app records, before each start, which folders it is about to list,
//   and uses "--revoke" to take the container's entries off again and delete the profile when a bot is removed
//   or its folder changes. This helper only ever adds or removes entries whose SID is the container's own;
//   the one exception is a protected place inside a granted folder, whose access list is rewritten as a whole
//   and put back by "--revoke" (see "Seals", which says exactly what is kept and what is restored).
//   It refuses to grant on a drive root, the Windows folder, Program Files, the user's profile folder (or
//   anything that holds it), a network share, or a folder the request names as protected (the app's own data).
//
// BUILD
//   %WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize+ /platform:anycpu /target:exe
//       /out:waivebot-run.exe WaivebotRun.cs
//   (scripts/build-win-helper.mjs does this.) That compiler ships with every Windows and speaks C# 5: no string
//   interpolation, no "?.", no expression-bodied members, no nameof, no "out var". Keep it that way.
//   Every pointer-sized value below is an IntPtr or UIntPtr, so the same file is correct on x64 and arm64.
//
// EXIT CODES
//   The program's own exit code, or one of the 0x7F00.. codes in ExitCodes when the helper itself failed. A
//   failure also writes one line to standard error that starts with "waivebot-run:", followed by the request's
//   one-time code when it is known, so the app can tell the helper's line from anything the program printed.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace Waivebot
{
    /// <summary>Exit codes of the helper itself. Kept in step with src/agent-host/sandbox/winContainer.ts.</summary>
    internal static class ExitCodes
    {
        public const int Base = 0x7F00;
        public const int Usage = Base + 1;
        public const int BadRequest = Base + 2;
        public const int Profile = Base + 3;
        public const int Grant = Base + 4;
        public const int Job = Base + 5;
        public const int Start = Base + 6;
        public const int Timeout = Base + 7;
        public const int Internal = Base + 8;
        public const int SelfTest = Base + 9;
        public const int Revoke = Base + 10;
    }

    /// <summary>A failure of the helper: an exit code, a one-word step for the log, and a sentence.</summary>
    internal sealed class HelperException : Exception
    {
        public readonly int Code;
        public readonly string Step;

        public HelperException(int code, string step, string message)
            : base(message)
        {
            Code = code;
            Step = step;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // A small JSON reader. The .NET Framework's own readers live in assemblies this program does not reference
    // (it is built against System and System.Core only), and the request is a flat document of strings, numbers,
    // booleans, lists of strings and one object of strings.
    // -----------------------------------------------------------------------------------------------------------
    internal sealed class JsonReader
    {
        private readonly string text;
        private int at;
        private int depth;

        private JsonReader(string text)
        {
            this.text = text;
        }

        /// <summary>Objects become Dictionary, arrays List, strings string, numbers double, and true, false, null themselves.</summary>
        public static object Parse(string text)
        {
            JsonReader reader = new JsonReader(text);
            reader.SkipSpace();
            object value = reader.ReadValue();
            reader.SkipSpace();
            if (reader.at != text.Length) throw new FormatException("text after the end of the document");
            return value;
        }

        private void SkipSpace()
        {
            while (at < text.Length)
            {
                char c = text[at];
                if (c != ' ' && c != '\t' && c != '\r' && c != '\n' && c != '﻿') break;
                at++;
            }
        }

        private object ReadValue()
        {
            if (at >= text.Length) throw new FormatException("the document ends early");
            if (depth > 16) throw new FormatException("the document is nested too deeply");
            char c = text[at];
            if (c == '{') return ReadObject();
            if (c == '[') return ReadArray();
            if (c == '"') return ReadString();
            if (Matches("true")) { at += 4; return true; }
            if (Matches("false")) { at += 5; return false; }
            if (Matches("null")) { at += 4; return null; }
            return ReadNumber();
        }

        private bool Matches(string word)
        {
            return string.CompareOrdinal(text, at, word, 0, word.Length) == 0;
        }

        private Dictionary<string, object> ReadObject()
        {
            Dictionary<string, object> result = new Dictionary<string, object>(StringComparer.Ordinal);
            at++;
            depth++;
            SkipSpace();
            if (at < text.Length && text[at] == '}') { at++; depth--; return result; }
            for (;;)
            {
                SkipSpace();
                if (at >= text.Length || text[at] != '"') throw new FormatException("a name was expected");
                string name = ReadString();
                SkipSpace();
                if (at >= text.Length || text[at] != ':') throw new FormatException("a colon was expected");
                at++;
                SkipSpace();
                result[name] = ReadValue();
                SkipSpace();
                if (at >= text.Length) throw new FormatException("the document ends early");
                if (text[at] == ',') { at++; continue; }
                if (text[at] == '}') { at++; depth--; return result; }
                throw new FormatException("a comma or a closing brace was expected");
            }
        }

        private List<object> ReadArray()
        {
            List<object> result = new List<object>();
            at++;
            depth++;
            SkipSpace();
            if (at < text.Length && text[at] == ']') { at++; depth--; return result; }
            for (;;)
            {
                SkipSpace();
                result.Add(ReadValue());
                SkipSpace();
                if (at >= text.Length) throw new FormatException("the document ends early");
                if (text[at] == ',') { at++; continue; }
                if (text[at] == ']') { at++; depth--; return result; }
                throw new FormatException("a comma or a closing bracket was expected");
            }
        }

        private string ReadString()
        {
            StringBuilder builder = new StringBuilder();
            at++;
            for (;;)
            {
                if (at >= text.Length) throw new FormatException("a string does not end");
                char c = text[at++];
                if (c == '"') return builder.ToString();
                if (c != '\\') { builder.Append(c); continue; }
                if (at >= text.Length) throw new FormatException("a string does not end");
                char e = text[at++];
                switch (e)
                {
                    case '"': builder.Append('"'); break;
                    case '\\': builder.Append('\\'); break;
                    case '/': builder.Append('/'); break;
                    case 'b': builder.Append('\b'); break;
                    case 'f': builder.Append('\f'); break;
                    case 'n': builder.Append('\n'); break;
                    case 'r': builder.Append('\r'); break;
                    case 't': builder.Append('\t'); break;
                    case 'u':
                        if (at + 4 > text.Length) throw new FormatException("a \\u escape is cut short");
                        int code;
                        if (!int.TryParse(text.Substring(at, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code)) throw new FormatException("a \\u escape is not four hex digits");
                        builder.Append((char)code);
                        at += 4;
                        break;
                    default:
                        throw new FormatException("an unknown escape in a string");
                }
            }
        }

        private object ReadNumber()
        {
            int start = at;
            while (at < text.Length && "+-0123456789.eE".IndexOf(text[at]) >= 0) at++;
            double value;
            if (at == start || !double.TryParse(text.Substring(start, at - start), NumberStyles.Float, CultureInfo.InvariantCulture, out value)) throw new FormatException("a value was expected");
            return value;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Request
    // -----------------------------------------------------------------------------------------------------------

    /// <summary>
    /// What to start and what it may reach. Written by the app as a JSON file:
    ///
    ///   version         2
    ///   nonce           8 to 64 hex digits, new for every start; repeated in the helper's own lines on stderr
    ///   container       the AppContainer profile name: "waivebot." and up to 54 of a-z, 0-9, "." and "-"
    ///   program         full path of the program file (cmd.exe when the real program is a .cmd file)
    ///   commandLine     the finished command line, the program first; passed to Windows untouched
    ///   cwd             full path of the folder to start in
    ///   env             the complete environment, as an object of strings; nothing of the helper's own is added
    ///   readWrite       folders the program may read and change (Modify, inherited by what is inside)
    ///   readOnly        folders and files the program may read and run (Read and Execute)
    ///   readTools       folders of programs, to read and run; one that cannot be opened stays closed and ends nothing
    ///   closedFile      where those that stayed closed are written, one full path to a line (no file when none did)
    ///   sealAll         places inside a granted folder the program must not open at all (cut off from what
    ///                   the folder hands down; see Seals)
    ///   sealWrite       places inside a granted folder the program may read but must not change
    ///   unseal          places that were closed for this container by an earlier start and need not be any
    ///                   more (the owner took the protection away); released as "--revoke" releases them
    ///   sealDir         a folder of the app's own where the helper writes down what each such place looked
    ///                   like before, so that "--revoke" can put it back; needed when any of the three lists is not empty
    ///   stdinNull       when true, the program's standard input is the NUL device, opened by this helper
    ///   network         "none" or "internet"
    ///   timeoutMs       wall-clock limit; 0 for none
    ///   maxProcesses    how many processes the job may hold at once; 0 for the default
    ///   memoryLimitMb   memory for the whole job; 0 for no limit
    ///   protectedRoots  folders that are never granted, nor any folder that holds one (the app's own data)
    ///   announceReady   when true, "waivebot-run:&lt;nonce&gt;:ready" is written to stderr once the program runs
    /// </summary>
    internal sealed class Request
    {
        public string Nonce = "";
        public string Container = "";
        public string Program = "";
        public string CommandLine = "";
        public string Cwd = "";
        public Dictionary<string, string> Env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public List<string> ReadWrite = new List<string>();
        public List<string> ReadOnly = new List<string>();
        public List<string> ReadTools = new List<string>();
        /// <summary>Where the program folders that stayed closed are written down, for the app to read.</summary>
        public string ClosedFile = "";
        /// <summary>Not part of the file: the program folders that stayed closed to this start.</summary>
        public List<string> Closed = new List<string>();
        public List<string> SealAll = new List<string>();
        public List<string> SealWrite = new List<string>();
        public List<string> Unseal = new List<string>();
        public string SealDir = "";
        public bool StdinNull;
        public bool Network;
        public int TimeoutMs;
        public int MaxProcesses;
        public int MemoryLimitMb;
        public List<string> ProtectedRoots = new List<string>();
        public bool AnnounceReady;
        /// <summary>On a desktop of its own, away from the person's screen (see "Desk"). Not where this PC was found not to manage that.</summary>
        public bool OwnDesk = true;
        /// <summary>Not part of the file: set by the self-test, whose folders are new and changed by nobody else, so it waits for no other start.</summary>
        public bool Alone;

        public const int DefaultMaxProcesses = 512;
        public const int MaxPaths = 256;

        public static bool IsNonce(string value)
        {
            if (value == null || value.Length < 8 || value.Length > 64) return false;
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }

        /// <summary>A name this program made up itself, so that it can never be pointed at another app's container.</summary>
        public static bool IsContainerName(string value)
        {
            const string prefix = "waivebot.";
            if (value == null || !value.StartsWith(prefix, StringComparison.Ordinal)) return false;
            if (value.Length <= prefix.Length || value.Length > 63) return false;
            for (int i = prefix.Length; i < value.Length; i++)
            {
                char c = value[i];
                if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-')) return false;
            }
            return true;
        }

        public static Request FromFile(string path, out string nonce)
        {
            nonce = "";
            object parsed;
            try
            {
                parsed = JsonReader.Parse(File.ReadAllText(path, Encoding.UTF8));
            }
            catch (Exception err)
            {
                throw new HelperException(ExitCodes.BadRequest, "request", "the request file could not be read: " + err.Message);
            }
            Dictionary<string, object> doc = parsed as Dictionary<string, object>;
            if (doc == null) throw new HelperException(ExitCodes.BadRequest, "request", "the request is not an object");

            Request request = new Request();
            // The one-time code first, so that every later complaint can carry it.
            string candidate = Text(doc, "nonce", false);
            if (!IsNonce(candidate)) throw new HelperException(ExitCodes.BadRequest, "request", "the request has no usable one-time code");
            request.Nonce = candidate;
            nonce = candidate;

            if (Number(doc, "version") != 2) throw new HelperException(ExitCodes.BadRequest, "request", "the request is of a version this helper does not know");
            request.Container = Text(doc, "container", true);
            if (!IsContainerName(request.Container)) throw new HelperException(ExitCodes.BadRequest, "request", "the container name is not one of this app's");
            request.Program = Text(doc, "program", true);
            request.CommandLine = Text(doc, "commandLine", true);
            request.Cwd = Text(doc, "cwd", true);
            if (request.Program.IndexOf('\0') >= 0 || request.CommandLine.IndexOf('\0') >= 0 || request.Cwd.IndexOf('\0') >= 0) throw new HelperException(ExitCodes.BadRequest, "request", "a path or the command line holds a NUL character");
            if (request.CommandLine.Length > 32766) throw new HelperException(ExitCodes.BadRequest, "request", "the command line is longer than Windows accepts");

            object env;
            if (doc.TryGetValue("env", out env) && env != null)
            {
                Dictionary<string, object> map = env as Dictionary<string, object>;
                if (map == null) throw new HelperException(ExitCodes.BadRequest, "request", "\"env\" is not an object");
                foreach (KeyValuePair<string, object> pair in map)
                {
                    string value = pair.Value as string;
                    // A name with "=" in it, or an empty one, cannot be written into an environment block.
                    if (value == null || pair.Key.Length == 0 || pair.Key.IndexOf('=') >= 0 || pair.Key.IndexOf('\0') >= 0 || value.IndexOf('\0') >= 0) continue;
                    request.Env[pair.Key] = value;
                }
            }

            request.ReadWrite = Paths(doc, "readWrite");
            request.ReadOnly = Paths(doc, "readOnly");
            request.ReadTools = Paths(doc, "readTools");
            request.ClosedFile = Text(doc, "closedFile", false);
            if (request.ClosedFile.Length > 0 && !Grants.IsDrivePath(request.ClosedFile)) throw new HelperException(ExitCodes.BadRequest, "request", "\"closedFile\" is not a full path on a drive");
            request.SealAll = Paths(doc, "sealAll");
            request.SealWrite = Paths(doc, "sealWrite");
            request.Unseal = Paths(doc, "unseal");
            request.SealDir = Text(doc, "sealDir", false);
            if ((request.SealAll.Count > 0 || request.SealWrite.Count > 0 || request.Unseal.Count > 0) && !Grants.IsDrivePath(request.SealDir)) throw new HelperException(ExitCodes.BadRequest, "request", "\"sealDir\" is missing although a place is to be closed");
            object stdinNull;
            request.StdinNull = doc.TryGetValue("stdinNull", out stdinNull) && stdinNull is bool && (bool)stdinNull;
            request.ProtectedRoots = Paths(doc, "protectedRoots");

            string network = Text(doc, "network", true);
            if (network == "internet") request.Network = true;
            else if (network != "none") throw new HelperException(ExitCodes.BadRequest, "request", "\"network\" must be \"none\" or \"internet\"");

            string desk = Text(doc, "desk", true);
            if (desk == "person") request.OwnDesk = false;
            else if (desk != "own") throw new HelperException(ExitCodes.BadRequest, "request", "\"desk\" must be \"own\" or \"person\"");

            request.TimeoutMs = Whole(doc, "timeoutMs", 0, int.MaxValue - 1);
            request.MaxProcesses = Whole(doc, "maxProcesses", 0, 100000);
            request.MemoryLimitMb = Whole(doc, "memoryLimitMb", 0, 1024 * 1024);
            object announce;
            request.AnnounceReady = doc.TryGetValue("announceReady", out announce) && announce is bool && (bool)announce;
            return request;
        }

        private static string Text(Dictionary<string, object> doc, string name, bool required)
        {
            object value;
            string text = doc.TryGetValue(name, out value) ? value as string : null;
            if (text == null || text.Length == 0)
            {
                if (required) throw new HelperException(ExitCodes.BadRequest, "request", "\"" + name + "\" is missing");
                return "";
            }
            return text;
        }

        private static double Number(Dictionary<string, object> doc, string name)
        {
            object value;
            if (!doc.TryGetValue(name, out value) || !(value is double)) return 0;
            return (double)value;
        }

        private static int Whole(Dictionary<string, object> doc, string name, int min, int max)
        {
            double value = Number(doc, name);
            if (double.IsNaN(value) || value < min || value > max || Math.Floor(value) != value) throw new HelperException(ExitCodes.BadRequest, "request", "\"" + name + "\" is not a usable number");
            return (int)value;
        }

        private static List<string> Paths(Dictionary<string, object> doc, string name)
        {
            List<string> result = new List<string>();
            object value;
            if (!doc.TryGetValue(name, out value) || value == null) return result;
            List<object> list = value as List<object>;
            if (list == null) throw new HelperException(ExitCodes.BadRequest, "request", "\"" + name + "\" is not a list");
            if (list.Count > MaxPaths) throw new HelperException(ExitCodes.BadRequest, "request", "\"" + name + "\" lists too many places");
            foreach (object item in list)
            {
                string path = item as string;
                if (path == null || path.Length == 0 || path.IndexOf('\0') >= 0) throw new HelperException(ExitCodes.BadRequest, "request", "\"" + name + "\" holds something that is not a path");
                result.Add(path);
            }
            return result;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Windows calls. Every handle, pointer and size that is pointer-sized in C is an IntPtr or UIntPtr here.
    // -----------------------------------------------------------------------------------------------------------
    internal static class Native
    {
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const int STARTF_USESTDHANDLES = 0x00000100;
        public const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
        public const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
        public const int SE_GROUP_ENABLED = 0x00000004;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;
        public const int STD_INPUT_HANDLE = -10;
        public const int STD_OUTPUT_HANDLE = -11;
        public const int STD_ERROR_HANDLE = -12;
        public const uint INFINITE = 0xFFFFFFFF;
        public const uint WAIT_OBJECT_0 = 0;
        public const uint WAIT_TIMEOUT = 0x00000102;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        public const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
        public const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        /// <summary>HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS): the profile is there from an earlier start.</summary>
        public const int HRESULT_ALREADY_EXISTS = unchecked((int)0x800700B7);

        // The structures below mirror the Windows ones field for field. Many fields are only ever filled in or
        // read by Windows, which the compiler reports as "never assigned"; that is expected here.
#pragma warning disable 0649, 0169

        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFO
        {
            public int cb;
            public IntPtr lpReserved;
            public IntPtr lpDesktop;
            public IntPtr lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public int Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public int CapabilityCount;
            public int Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }
#pragma warning restore 0649, 0169

        // userenv.dll: AppContainer profiles. These return an HRESULT (0 is success), not a BOOL.
        [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int CreateAppContainerProfile(string pszAppContainerName, string pszDisplayName, string pszDescription, IntPtr pCapabilities, uint dwCapabilityCount, out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int DeriveAppContainerSidFromAppContainerName(string pszAppContainerName, out IntPtr ppsidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int DeleteAppContainerProfile(string pszAppContainerName);

        // Window stations, desktops and the token a program is started with (see "Desk").
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr CreateWindowStationW(string lpwinsta, uint dwFlags, uint dwDesiredAccess, ref SECURITY_ATTRIBUTES lpsa);

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseWindowStation(IntPtr hWinSta);

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetProcessWindowStation(IntPtr hWinSta);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr CreateDesktopW(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, uint dwFlags, uint dwDesiredAccess, ref SECURITY_ATTRIBUTES lpsa);

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string StringSecurityDescriptor, uint StringSDRevision, out IntPtr SecurityDescriptor, IntPtr SecurityDescriptorSize);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength, out int ReturnLength);

        [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateRestrictedToken(IntPtr ExistingTokenHandle, uint Flags, int DisableSidCount, IntPtr SidsToDisable, int DeletePrivilegeCount, IntPtr PrivilegesToDelete, int RestrictedSidCount, IntPtr SidsToRestrict, out IntPtr NewTokenHandle);

        [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength);

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetUserObjectSecurity(IntPtr hObj, ref uint pSIRequested, byte[] pSID, int nLength, out int lpnLengthNeeded);

        [DllImport("user32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetUserObjectSecurity(IntPtr hObj, ref uint pSIRequested, byte[] pSID);

        [DllImport("user32.dll", ExactSpelling = true)]
        public static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll", ExactSpelling = true)]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        public static extern IntPtr CreateCompatibleDC(IntPtr hdc);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int cx, int cy);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        public static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool BitBlt(IntPtr hdc, int x, int y, int cx, int cy, IntPtr hdcSrc, int x1, int y1, uint rop);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DeleteObject(IntPtr ho);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DeleteDC(IntPtr hdc);

        // The way without a desktop of the program's own (see "Desk"), and the self-test's.
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessW(string lpApplicationName, IntPtr lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, IntPtr lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

        // Where the container's own folder is. An error when no profile was made for this SID. The path is freed with CoTaskMemFree.
        [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int GetAppContainerFolderPath(string pszAppContainerSid, out IntPtr ppszPath);

        [DllImport("advapi32.dll", ExactSpelling = true)]
        public static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInformationClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInformation, int cbJobObjectInformationLength);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        public const uint GENERIC_READ = 0x80000000;
        public const uint GENERIC_WRITE = 0x40000000;
        public const uint READ_CONTROL = 0x00020000;
        public const uint WRITE_DAC = 0x00040000;
        public const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        public const uint SYNCHRONIZE = 0x00100000;
        public const uint FILE_READ_ATTRIBUTES = 0x00000080;
        public const uint OPEN_EXISTING = 3;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        public const int SE_FILE_OBJECT = 1;
        public const uint DACL_SECURITY_INFORMATION = 0x00000004;
        public const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
        public const uint UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;

        /// <summary>Returns a Win32 error code (0 is success), not a BOOL. Hands the new list down to what is inside, as Windows does.</summary>
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int SetNamedSecurityInfoW(string pObjectName, int ObjectType, uint SecurityInfo, IntPtr psidOwner, IntPtr psidGroup, byte[] pDacl, IntPtr pSacl);

        public const int SE_KERNEL_OBJECT = 6;
        public const uint OWNER_SECURITY_INFORMATION = 0x00000001;
        public const uint GROUP_SECURITY_INFORMATION = 0x00000002;
        public const uint LABEL_SECURITY_INFORMATION = 0x00000010;

        /// <summary>Returns a Win32 error code (0 is success). The descriptor is freed with LocalFree. The four pointers before it may be null.</summary>
        [DllImport("advapi32.dll", ExactSpelling = true)]
        public static extern int GetSecurityInfo(IntPtr handle, int ObjectType, uint SecurityInfo, IntPtr ppsidOwner, IntPtr ppsidGroup, IntPtr ppDacl, IntPtr ppSacl, out IntPtr ppSecurityDescriptor);

        /// <summary>The text is freed with LocalFree.</summary>
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr SecurityDescriptor, uint RequestedStringSDRevision, uint SecurityInformation, out IntPtr StringSecurityDescriptor, out uint StringSecurityDescriptorLen);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Output. Written as UTF-8 bytes: the app reads UTF-8, and Console.Error would use the PC's legacy code page.
    // -----------------------------------------------------------------------------------------------------------
    internal static class Output
    {
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

        public static void Error(string line)
        {
            Write(Console.OpenStandardError(), line);
        }

        public static void Line(string line)
        {
            Write(Console.OpenStandardOutput(), line);
        }

        private static void Write(Stream stream, string line)
        {
            try
            {
                // One line is one message for the reader: a line break inside the text would make two of it.
                byte[] bytes = Utf8.GetBytes(line.Replace('\r', ' ').Replace('\n', ' ') + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
            }
            catch (Exception)
            {
                // Nobody is reading. There is nothing better to do than to go on and exit with the code.
            }
        }

        /// <summary>The helper's own complaint: "waivebot-run:&lt;nonce&gt;:&lt;step&gt;: sentence", or without the code when it is not known.</summary>
        public static void Failure(string nonce, string step, string message)
        {
            if (nonce != null && nonce.Length > 0) Error("waivebot-run:" + nonce + ":" + step + ": " + message);
            else Error("waivebot-run: " + step + ": " + message);
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Paths and access rights
    // -----------------------------------------------------------------------------------------------------------
    internal static class Grants
    {
        /// <summary>The path in full, without a trailing separator (a drive root keeps its own).</summary>
        public static string Normalize(string path)
        {
            string full = Path.GetFullPath(path);
            string root = Path.GetPathRoot(full);
            if (root != null && full.Length > root.Length) full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return full;
        }

        /// <summary>
        /// Whether a path, as it was written, is a full one: a drive letter, a colon and a separator, or a network
        /// share. Asked BEFORE the path is normalized: normalizing completes a relative path from the folder this
        /// program happens to stand in, and a grant must never land on a place nobody named.
        /// </summary>
        public static bool IsFullPath(string raw)
        {
            if (raw == null || raw.Length < 3) return false;
            if ((raw[0] == '\\' || raw[0] == '/') && (raw[1] == '\\' || raw[1] == '/')) return true;
            bool letter = (raw[0] >= 'A' && raw[0] <= 'Z') || (raw[0] >= 'a' && raw[0] <= 'z');
            return letter && raw[1] == ':' && (raw[2] == '\\' || raw[2] == '/');
        }

        /// <summary>A drive letter, a colon and a separator: a full path that is not a network share.</summary>
        public static bool IsDrivePath(string raw)
        {
            return IsFullPath(raw) && raw[1] == ':';
        }

        /// <summary>Whether child is parent or lies under it. Both normalized. Windows names do not tell upper from lower case.</summary>
        public static bool IsSameOrInside(string child, string parent)
        {
            if (string.Equals(child, parent, StringComparison.OrdinalIgnoreCase)) return true;
            string prefix = parent.EndsWith("\\", StringComparison.Ordinal) ? parent : parent + "\\";
            return child.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }

        private static void AddIfSet(List<string> list, string path)
        {
            if (path == null || path.Length == 0) return;
            try
            {
                list.Add(Normalize(path));
            }
            catch (Exception)
            {
                // A value that is not a path names nothing to protect.
            }
        }

        /// <summary>
        /// Refuses a place that must never carry an entry for a container, with the reason. These are checked here
        /// as well as in the app: an ACL entry is permanent, and a mistake in the app must not be able to open the
        /// system's own folders or the whole of the user's files to a bot.
        /// </summary>
        public static string RefusalFor(string normalized, List<string> protectedRoots)
        {
            if (normalized.StartsWith("\\\\", StringComparison.Ordinal)) return "it is on a network share or is not an ordinary path";
            if (normalized.Length < 3 || normalized[1] != ':' || normalized[2] != '\\') return "it is not a full path on a drive";
            string root = Path.GetPathRoot(normalized);
            if (root == null || string.Equals(root, normalized, StringComparison.OrdinalIgnoreCase)) return "it is a whole drive";

            List<string> system = new List<string>();
            AddIfSet(system, Environment.GetFolderPath(Environment.SpecialFolder.Windows));
            AddIfSet(system, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles));
            AddIfSet(system, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86));
            AddIfSet(system, Environment.GetEnvironmentVariable("ProgramW6432"));
            foreach (string folder in system)
            {
                if (IsSameOrInside(normalized, folder)) return "it is the Windows folder or Program Files, or inside one of them";
            }

            List<string> holders = new List<string>();
            AddIfSet(holders, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            foreach (string folder in holders)
            {
                if (IsSameOrInside(folder, normalized)) return "it is the user's profile folder, or a folder that holds it";
            }
            foreach (string item in protectedRoots)
            {
                string folder;
                try
                {
                    folder = Normalize(item);
                }
                catch (Exception)
                {
                    continue;
                }
                if (IsSameOrInside(folder, normalized)) return "it is a protected folder of the app, or a folder that holds one";
            }
            return null;
        }

        private static readonly InheritanceFlags Inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;

        /// <summary>What "may not change" takes away. Reading and listing stay, as they are for everything else in the folder.</summary>
        public const FileSystemRights WriteRights =
            FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;

        /// <summary>
        /// Makes sure the path carries an entry for the container with at least these rights. Returns true when none
        /// was there, neither its own nor one inherited from a granted parent; with `write` one is then added.
        /// Only ever adds an entry for `sid`; no other entry is read for anything but comparison, or changed.
        /// </summary>
        public static bool Ensure(string path, SecurityIdentifier sid, FileSystemRights rights, AccessControlType type, bool write)
        {
            bool isDirectory = Directory.Exists(path);
            if (!isDirectory && !File.Exists(path)) throw new FileNotFoundException("it does not exist", path);

            // Only the access list is read and written: the owner, the group and the audit list are left alone.
            FileSystemSecurity security;
            if (isDirectory) security = Directory.GetAccessControl(path, AccessControlSections.Access);
            else security = File.GetAccessControl(path, AccessControlSections.Access);

            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                if (!sid.Equals(rule.IdentityReference) || rule.AccessControlType != type) continue;
                if ((rule.FileSystemRights & rights) != rights) continue;
                if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                if (isDirectory && (rule.InheritanceFlags & Inherit) != Inherit) continue;
                return false;
            }
            if (!write) return true;

            FileSystemAccessRule added = isDirectory
                ? new FileSystemAccessRule(sid, rights, Inherit, PropagationFlags.None, type)
                : new FileSystemAccessRule(sid, rights, type);
            security.AddAccessRule(added);
            if (isDirectory) Directory.SetAccessControl(path, (DirectorySecurity)security);
            else File.SetAccessControl(path, (FileSecurity)security);
            return true;
        }

        /// <summary>
        /// Takes every entry of the container off this path (allow and deny alike). Returns true when there was
        /// one. An entry that names anybody else is never touched. A path that is gone needs nothing.
        /// </summary>
        public static bool Revoke(string path, SecurityIdentifier sid)
        {
            bool isDirectory = Directory.Exists(path);
            if (!isDirectory && !File.Exists(path)) return false;
            FileSystemSecurity security;
            if (isDirectory) security = Directory.GetAccessControl(path, AccessControlSections.Access);
            else security = File.GetAccessControl(path, AccessControlSections.Access);

            bool found = false;
            // Explicit entries only: an inherited one goes when the folder it comes from is revoked.
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            {
                if (sid.Equals(rule.IdentityReference)) { found = true; break; }
            }
            if (!found) return false;
            security.PurgeAccessRules(sid);
            if (isDirectory) Directory.SetAccessControl(path, (DirectorySecurity)security);
            else File.SetAccessControl(path, (FileSecurity)security);
            return true;
        }

        /// <summary>Applies every grant of a request. Throws a HelperException naming the first place that failed.</summary>
        public static void Apply(Request request, SecurityIdentifier sid)
        {
            if (request.Alone)
            {
                Steps(request, sid, true);
                return;
            }
            // Nearly every start finds everything as it needs it, and waits for nobody.
            if (!Missing(request, sid)) return;
            Mutex turn;
            try
            {
                turn = Turn.Take();
            }
            catch (InvalidOperationException err)
            {
                throw new HelperException(ExitCodes.Grant, "grant", err.Message);
            }
            try
            {
                Steps(request, sid, true);
            }
            finally
            {
                Turn.Give(turn);
            }
        }

        /// <summary>
        /// Whether anything of the request is still to be done. Asked without waiting for a turn. That is safe beside
        /// a "--revoke" of the same container, which takes the entries off the folders first and opens the closed
        /// places after that: this looks at the closed places first, so entries it then finds on the folders were
        /// there while the places were closed, and whatever is taken away later is not given again by this start.
        /// </summary>
        private static bool Missing(Request request, SecurityIdentifier sid)
        {
            try
            {
                return Steps(request, sid, false);
            }
            catch (Exception)
            {
                // Something could not be read, perhaps because it was just being written. The look in turn says what is wrong.
                return true;
            }
        }

        /// <summary>One after the other, everything a request asks for. Without `write` it only says whether something is still to be done.</summary>
        private static bool Steps(Request request, SecurityIdentifier sid, bool write)
        {
            // The protected places first: a place that is cut off before its folder is opened is never reached
            // by the folder's entry at all, not even for a moment. Closing opens nothing, so the rule about where
            // a grant may go does not apply to it. Any failure here ends the start: a program is never run with
            // a protected place open.
            foreach (string raw in request.Unseal)
            {
                if (!IsDrivePath(raw)) throw new HelperException(ExitCodes.Grant, "grant", "a place to open again is not a full path on a drive");
                try
                {
                    string path = Normalize(raw);
                    if (!Seals.Holds(path, request.Container, request.SealDir)) continue;
                    if (!write) return true;
                    Seals.Release(path, request.Container, sid, request.SealDir, false);
                }
                catch (Exception err)
                {
                    throw new HelperException(ExitCodes.Grant, "grant", "the place \"" + raw + "\", which is no longer protected, could not be put back as it was: " + err.Message);
                }
            }
            if (SealList(request.SealAll, request, sid, false, "hidden", write) && !write) return true;
            if (SealList(request.SealWrite, request, sid, true, "kept unchanged", write) && !write) return true;
            if (ApplyList(request.ReadWrite, request.ProtectedRoots, sid, FileSystemRights.Modify, AccessControlType.Allow, true, "read-write", write) && !write) return true;
            if (ApplyList(request.ReadOnly, request.ProtectedRoots, sid, FileSystemRights.ReadAndExecute, AccessControlType.Allow, true, "read-only", write) && !write) return true;
            return ToolList(request, sid, write);
        }

        /// <summary>
        /// The folders of programs, to read. Unlike every other list, one that cannot be opened ends nothing: the
        /// access list of a folder an administrator made cannot be changed by the owner's own account, and that a
        /// command cannot use this one program is no reason to run no command at all. Such a folder simply stays
        /// closed, and is named in `Closed`. A folder every container may read already (an entry for "ALL
        /// APPLICATION PACKAGES", as Program Files has) needs nothing. Where an entry may go is judged as strictly
        /// as for the other lists.
        /// </summary>
        private static bool ToolList(Request request, SecurityIdentifier sid, bool write)
        {
            bool missing = false;
            request.Closed.Clear();
            foreach (string raw in request.ReadTools)
            {
                if (!IsFullPath(raw)) throw new HelperException(ExitCodes.Grant, "grant", "a program folder is not a full path on a drive");
                string path;
                try
                {
                    path = Normalize(raw);
                }
                catch (Exception err)
                {
                    throw new HelperException(ExitCodes.Grant, "grant", "a program folder is not a usable path (" + err.Message + ")");
                }
                string refusal = RefusalFor(path, request.ProtectedRoots);
                if (refusal != null) throw new HelperException(ExitCodes.Grant, "grant", "access to \"" + path + "\" is never given to a container: " + refusal);
                try
                {
                    if (!Ensure(path, AllPackages, FileSystemRights.ReadAndExecute, AccessControlType.Allow, false)) continue;
                    if (!Ensure(path, sid, FileSystemRights.ReadAndExecute, AccessControlType.Allow, false)) continue;
                    // Found out before anything is waited for: otherwise every start on this PC would take its turn
                    // for a folder that cannot be opened anyway.
                    if (!MayChangeRights(path))
                    {
                        request.Closed.Add(path);
                        continue;
                    }
                    missing = true;
                    if (write) Ensure(path, sid, FileSystemRights.ReadAndExecute, AccessControlType.Allow, true);
                }
                catch (Exception)
                {
                    request.Closed.Add(path);
                }
            }
            return missing;
        }

        /// <summary>Whether this account may change the access list of a folder. Only asks: nothing is changed.</summary>
        private static bool MayChangeRights(string path)
        {
            IntPtr handle = Native.CreateFileW(path, Native.READ_CONTROL | Native.WRITE_DAC, 7, IntPtr.Zero, Native.OPEN_EXISTING, Native.FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
            if (handle == new IntPtr(-1)) return false;
            Native.CloseHandle(handle);
            return true;
        }

        /// <summary>"ALL APPLICATION PACKAGES": every container is in this group. Only ever looked for, never written.</summary>
        private static readonly SecurityIdentifier AllPackages = new SecurityIdentifier("S-1-15-2-1");

        /// <summary>Writes the program folders that stayed closed where the app looks for them. Failing at that changes nothing about the start.</summary>
        public static void TellClosed(Request request)
        {
            if (request.Closed.Count == 0 || request.ClosedFile.Length == 0) return;
            try
            {
                File.WriteAllLines(request.ClosedFile, request.Closed.ToArray(), new UTF8Encoding(false));
            }
            catch (Exception)
            {
                // The command then fails without the app's explanation.
            }
        }

        private static bool SealList(List<string> paths, Request request, SecurityIdentifier sid, bool readOnlyCopy, string what, bool write)
        {
            bool missing = false;
            foreach (string raw in paths)
            {
                if (!IsDrivePath(raw)) throw new HelperException(ExitCodes.Grant, "grant", "a " + what + " place is not a full path on a drive");
                string path;
                try
                {
                    path = Normalize(raw);
                    if (Seals.Apply(path, request.Container, sid, readOnlyCopy, request.SealDir, write)) missing = true;
                }
                catch (Exception err)
                {
                    throw new HelperException(ExitCodes.Grant, "grant", "the protected place \"" + raw + "\" (" + what + ") could not be closed to the container, so nothing was started: " + err.Message);
                }
            }
            return missing;
        }

        private static bool ApplyList(List<string> paths, List<string> protectedRoots, SecurityIdentifier sid, FileSystemRights rights, AccessControlType type, bool checkPlace, string what, bool write)
        {
            bool missing = false;
            foreach (string raw in paths)
            {
                string path;
                if (!IsFullPath(raw)) throw new HelperException(ExitCodes.Grant, "grant", "a " + what + " place is not a full path on a drive");
                try
                {
                    path = Normalize(raw);
                }
                catch (Exception err)
                {
                    throw new HelperException(ExitCodes.Grant, "grant", "a " + what + " place is not a usable path (" + err.Message + ")");
                }
                if (checkPlace)
                {
                    string refusal = RefusalFor(path, protectedRoots);
                    if (refusal != null) throw new HelperException(ExitCodes.Grant, "grant", "access to \"" + path + "\" is never given to a container: " + refusal);
                }
                try
                {
                    if (Ensure(path, sid, rights, type, write)) missing = true;
                }
                catch (Exception err)
                {
                    throw new HelperException(ExitCodes.Grant, "grant", "the access rights of \"" + path + "\" (" + what + ") could not be set: " + err.Message);
                }
            }
            return missing;
        }
    }

    /// <summary>
    /// One helper at a time changes access lists. A list is read, changed and written back as a whole, and writing
    /// the one of a folder changes those of everything in it. Two helpers doing so at the same moment (two bots
    /// that share a folder, one bot's folder inside another's, a start beside the taking away of rights) could each
    /// write back what they read: an entry would be gone, or a closed place open again. So a start does everything
    /// it has to change in one turn, and so does "--revoke".
    /// </summary>
    internal static class Turn
    {
        public static Mutex Take()
        {
            return Take("waivebot-run-rights", 110000, "another start is still busy with the access rights of a folder");
        }

        /// <summary>
        /// The same for making and removing one container's profile. Windows' own function is not safe against itself:
        /// of several calls for one name at the same moment some failed with 0x8000FFFF or 0x80070003 on the CI
        /// machine, and the command did not run. Every container has a turn of its own, so that nobody waits while the
        /// profile of another is removed, which takes as long as there are files in it. (A container's name holds
        /// nothing that means something in the name of a mutex; see "IsContainerName".)
        /// </summary>
        public static Mutex TakeForProfile(string container)
        {
            return Take("waivebot-run-profile-" + container, 30000, "another start is still busy with making the container");
        }

        private static Mutex Take(string name, int waitMs, string busy)
        {
            Mutex mutex;
            try
            {
                mutex = new Mutex(false, name);
            }
            catch (Exception err)
            {
                // Something else has this name, or it may not be opened.
                throw new InvalidOperationException("the turn could not be asked for: " + err.Message);
            }
            try
            {
                if (!mutex.WaitOne(waitMs))
                {
                    mutex.Dispose();
                    throw new InvalidOperationException(busy);
                }
            }
            catch (AbandonedMutexException)
            {
                // The helper that held it was ended. What it left half done at a closed place is found in the
                // records and done again; the lists it did not come to are as they were.
            }
            return mutex;
        }

        public static void Give(Mutex mutex)
        {
            try
            {
                mutex.ReleaseMutex();
            }
            catch (Exception)
            {
                // Not held any more; closing it is all that is left.
            }
            mutex.Dispose();
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Seals: closing a protected place that lies INSIDE a folder the container was given.
    //
    // WHY NOT A DENY ENTRY. The folder's entry for the container is handed down to everything inside it. The
    // first version put a Deny entry for the container on the protected place. Windows ignored it: a program in
    // an AppContainer was seen to read the file all the same. The second half of Windows' check for such a
    // program only looks for entries that ALLOW its container; a Deny entry naming the container is not part of
    // it. (The self-test still tries this, as "deny-entry", so every log says what this PC does.)
    //
    // WHAT IS DONE INSTEAD. The place is cut off from what its folder hands down ("inheritance disabled"). Its
    // access list is written anew, in one call:
    //   - every entry it had of its own stays;
    //   - every entry that was handed down to it is kept as an entry of its own (so the owner, the system and
    //     everybody else can do exactly what they could), EXCEPT entries for app containers (this app's and any
    //     other's, and the group of all of them): those are left out;
    //   - entries naming this container are left out wherever they came from, and for a place that may be read
    //     but not changed one entry is added that lets this container read.
    // The folder's entry for the container, present or future, then never reaches the place. Afterwards the
    // list is read back from the disk, and the start is refused if anything in it still lets the container in.
    //
    // PUTTING IT BACK. Before the list is touched, what it looked like is written to a file in the app's own
    // data (the request's "sealDir"): the whole list in the system's text form, with its two marks ("cut off
    // from its folder", "kept in step with its folder by Windows") and, entry by entry, whether it was the
    // place's own or handed down. With it: which containers need the place closed, and the list as this
    // program last left it. "--revoke" for the last container then does one of two things:
    //   - The list is still exactly as this program left it (nobody changed it while the place was closed):
    //     the record is the truth. A place that took what its folder hands down gets its own entries back, in
    //     their order, and is opened to its folder again, so Windows hands down what the folder has NOW. A
    //     place the owner had ALREADY cut off before stays cut off and gets exactly the entries it had, in
    //     their order. It is never opened to its folder: that would give access to people the owner had shut out.
    //   - Somebody changed the list meanwhile: what is there now is respected. For a place that was cut off
    //     before, only this container's entry is taken away. For any other, exactly the entries that had been
    //     handed down at the time are taken away and the folder hands down again; an entry the owner added in
    //     the meantime stays, and one the owner removed stays removed.
    // Entries of this container are never put back, whatever the record says.
    //
    // ONE THING WINDOWS DOES BY ITSELF. Windows marks an entry that was handed down as such ("(I)" in icacls)
    // only in folders it keeps in step by itself. In a folder tree that was made without that (seen in the
    // temp folder of the CI machine) a new folder's entries come from its folder but carry no mark. The first
    // time ANY program rewrites a list there with the ordinary call, Windows marks them, here and in everything
    // inside. So such a place comes back with the same entries for the same people, now marked as handed down.
    // Nobody's access changes by that, and nothing this program could write would avoid it: the files inside a
    // closed place have to be told that the folder's entry for the container no longer reaches them.
    //
    // LIMITS, ALL ON THE SAFE SIDE
    //   - While a place is closed, a change to the entries of the folders above it does not reach it (that is
    //     what closing means). It does again after "--revoke".
    //   - Another container of this app that has the folder, and is not itself kept out of the place, loses the
    //     place until the app names it for that container (the app does: `reopenedFor` in winContainer.ts).
    //   - An access list with entries of a kind this program does not rewrite (conditional or object entries),
    //     or with none at all, is not touched: the start is refused.
    //   - The order "refusals first" is kept. An entry that refused something and had been handed down now
    //     stands before the place's own allowing entries; where both named the same people, the refusal wins
    //     while the place is closed. (The order the place had is put back with the rest when nobody changed
    //     the list meanwhile.)
    //   - A place that does not exist yet cannot be closed; the app asks again before every start.
    // -----------------------------------------------------------------------------------------------------------
    internal sealed class SealState
    {
        public string Path = "";
        /// <summary>The place was already cut off from its folder when this program first came to it.</summary>
        public bool ProtectedBefore;
        /// <summary>The access list as it was before, in the system's own text form.</summary>
        public string Before = "";
        /// <summary>
        /// The access list as this program last left it, same form; empty when that is not known, or when it
        /// was found changed by somebody else. Only a list that still reads exactly like this is put back from
        /// `Before` as a whole (Seals.Release).
        /// </summary>
        public string Written = "";
        /// <summary>Container name to "all" or "write", followed by " pending" or " applied".</summary>
        public Dictionary<string, string> Containers = new Dictionary<string, string>(StringComparer.Ordinal);
        private string file = "";

        private static string FileFor(string sealDir, string path)
        {
            byte[] hash;
            using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
            {
                hash = sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToLowerInvariant()));
            }
            StringBuilder name = new StringBuilder();
            foreach (byte b in hash) name.Append(b.ToString("x2", CultureInfo.InvariantCulture));
            return System.IO.Path.Combine(sealDir, name.ToString() + ".seal");
        }

        public static SealState Fresh(string sealDir, string path)
        {
            SealState state = new SealState();
            state.Path = path;
            state.file = FileFor(sealDir, path);
            return state;
        }

        /// <summary>What was written down for this place, or null. A file that cannot be understood is an error, never "nothing".</summary>
        public static SealState Load(string sealDir, string path)
        {
            string file = FileFor(sealDir, path);
            if (!File.Exists(file)) return null;
            // Read so that another helper can write or remove the record meanwhile: a look before a start has no turn (Grants.Missing).
            List<string> lines = new List<string>();
            using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                for (string read = reader.ReadLine(); read != null; read = reader.ReadLine()) lines.Add(read);
            }
            if (lines.Count == 0 || lines[0] != "waivebot-seal 1") throw new InvalidOperationException("the record of this place is not one this program wrote");
            SealState state = new SealState();
            state.file = file;
            for (int i = 1; i < lines.Count; i++)
            {
                string line = lines[i];
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string name = line.Substring(0, eq);
                string value = line.Substring(eq + 1);
                if (name == "path") state.Path = value;
                else if (name == "protected-before") state.ProtectedBefore = value == "1";
                else if (name == "before") state.Before = value;
                else if (name == "written") state.Written = value;
                else if (name == "container")
                {
                    int space = value.IndexOf(' ');
                    if (space > 0) state.Containers[value.Substring(0, space)] = value.Substring(space + 1);
                }
            }
            if (!string.Equals(state.Path, path, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("the record of this place names another place");
            return state;
        }

        /// <summary>Whole or not at all: written beside the file first, then moved over it.</summary>
        public void Save()
        {
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(file));
            StringBuilder text = new StringBuilder();
            text.Append("waivebot-seal 1\n");
            text.Append("path=").Append(Path).Append('\n');
            text.Append("protected-before=").Append(ProtectedBefore ? "1" : "0").Append('\n');
            text.Append("before=").Append(Before).Append('\n');
            text.Append("written=").Append(Written).Append('\n');
            foreach (KeyValuePair<string, string> pair in Containers) text.Append("container=").Append(pair.Key).Append(' ').Append(pair.Value).Append('\n');
            string temp = file + ".new";
            File.WriteAllText(temp, text.ToString(), new UTF8Encoding(false));
            if (File.Exists(file)) File.Replace(temp, file, null);
            else File.Move(temp, file);
        }

        public void Delete()
        {
            File.Delete(file);
        }
    }

    internal static class Seals
    {
        private const int GenericAll = 0x10000000;
        private const int GenericWrite = 0x40000000;
        /// <summary>Everything that changes a file, a folder or who may use them.</summary>
        public const int WriteMask = (int)Grants.WriteRights | GenericAll | GenericWrite;
        public const int ReadMask = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);

        /// <summary>An app container (S-1-15-2-..., which includes the groups of all of them) or a capability (S-1-15-3-...).</summary>
        public static bool IsContainerFamily(SecurityIdentifier sid)
        {
            string value = sid.Value;
            return value.StartsWith("S-1-15-2-", StringComparison.Ordinal) || value.StartsWith("S-1-15-3-", StringComparison.Ordinal);
        }

        /// <summary>Whether an entry for this SID counts for a program in the container: its own, the groups of all containers, any capability.</summary>
        public static bool CountsFor(SecurityIdentifier sid, SecurityIdentifier own)
        {
            string value = sid.Value;
            return sid.Equals(own) || value == "S-1-15-2-1" || value == "S-1-15-2-2" || value.StartsWith("S-1-15-3-", StringComparison.Ordinal);
        }

        private static CommonAce Plain(GenericAce entry)
        {
            CommonAce ace = entry as CommonAce;
            if (ace == null || ace.IsCallback || (ace.AceQualifier != AceQualifier.AccessAllowed && ace.AceQualifier != AceQualifier.AccessDenied))
            {
                throw new InvalidOperationException("its access list holds an entry of a kind this program does not rewrite");
            }
            return ace;
        }

        private static RawAcl Build(byte revision, List<CommonAce> deny, List<CommonAce> allow)
        {
            RawAcl result = new RawAcl(revision, deny.Count + allow.Count);
            int at = 0;
            // Refusals first, then permissions: the order Windows and every tool expect.
            foreach (CommonAce ace in deny) result.InsertAce(at++, ace);
            foreach (CommonAce ace in allow) result.InsertAce(at++, ace);
            return result;
        }

        /// <summary>
        /// The access list of a closed place, from the one it has now. `isProtected`: the place is already cut
        /// off from its folder (by an earlier start, or by the owner). Pure: nothing is read from or written to the disk.
        /// </summary>
        public static RawAcl Sealed(RawAcl current, bool isProtected, SecurityIdentifier own, bool readOnlyCopy, bool isDirectory)
        {
            if (current == null) throw new InvalidOperationException("it has no access list, so everybody may open it and it cannot be closed");
            List<CommonAce> deny = new List<CommonAce>();
            List<CommonAce> allow = new List<CommonAce>();
            int others = 0;
            foreach (GenericAce entry in current)
            {
                CommonAce ace = Plain(entry);
                bool handedDown = (ace.AceFlags & AceFlags.Inherited) != 0;
                if (ace.SecurityIdentifier.Equals(own)) continue;
                if (handedDown && !isProtected && IsContainerFamily(ace.SecurityIdentifier)) continue;
                if (!IsContainerFamily(ace.SecurityIdentifier) && ace.AceQualifier == AceQualifier.AccessAllowed) others++;
                CommonAce copy = new CommonAce(ace.AceFlags & ~AceFlags.Inherited, ace.AceQualifier, ace.AccessMask, ace.SecurityIdentifier, false, null);
                if (ace.AceQualifier == AceQualifier.AccessDenied) deny.Add(copy);
                else allow.Add(copy);
            }
            // A list that lets nobody in would lock the owner out of their own files. It is not written.
            if (others == 0) throw new InvalidOperationException("its access list would let nobody in any more");
            if (readOnlyCopy)
            {
                AceFlags flags = isDirectory ? (AceFlags.ContainerInherit | AceFlags.ObjectInherit) : AceFlags.None;
                allow.Add(new CommonAce(flags, AceQualifier.AccessAllowed, ReadMask, own, false, null));
            }
            return Build(current.Revision, deny, allow);
        }

        /// <summary>Why a program in the container could still get in through this list, or null. `handedDown` entries count too.</summary>
        public static string StillOpen(RawAcl acl, SecurityIdentifier own, bool readOnlyCopy)
        {
            if (acl == null) return "it has no access list";
            foreach (GenericAce entry in acl)
            {
                QualifiedAce ace = entry as QualifiedAce;
                if (ace == null) return "its access list holds an entry of an unknown kind";
                if (ace.AceQualifier != AceQualifier.AccessAllowed || !CountsFor(ace.SecurityIdentifier, own)) continue;
                if (!readOnlyCopy && ace.AccessMask != 0) return "an entry for " + ace.SecurityIdentifier.Value + " still lets the container in";
                if (readOnlyCopy && (ace.AccessMask & WriteMask) != 0) return "an entry for " + ace.SecurityIdentifier.Value + " still lets the container change it";
            }
            return null;
        }

        private static string Key(CommonAce ace)
        {
            return ace.SecurityIdentifier.Value + "|" + ((int)ace.AceQualifier).ToString(CultureInfo.InvariantCulture) + "|" + ((int)(ace.AceFlags & ~AceFlags.Inherited)).ToString(CultureInfo.InvariantCulture);
        }

        /// <summary>
        /// The place's own entries once it is opened to its folder again, from the list it has now (closed) and
        /// the one it had before. For each entry: what was handed down at the time is taken away, unless the
        /// place had the same of its own; whatever else is there now stays. Entries of `own` go. Pure.
        /// </summary>
        public static RawAcl Restored(RawAcl current, RawAcl before, SecurityIdentifier own)
        {
            Dictionary<string, int> handedDown = new Dictionary<string, int>(StringComparer.Ordinal);
            Dictionary<string, int> ofItsOwn = new Dictionary<string, int>(StringComparer.Ordinal);
            if (before != null)
            {
                foreach (GenericAce entry in before)
                {
                    CommonAce ace = entry as CommonAce;
                    if (ace == null) continue;
                    Dictionary<string, int> into = (ace.AceFlags & AceFlags.Inherited) != 0 ? handedDown : ofItsOwn;
                    int had;
                    into.TryGetValue(Key(ace), out had);
                    into[Key(ace)] = had | ace.AccessMask;
                }
            }
            // Entries for the same people with the same reach count as one, whether the list holds them as one
            // entry or several (this program writes the copy beside the original; other tools merge the two).
            Dictionary<string, int> now = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (GenericAce entry in current)
            {
                CommonAce ace = Plain(entry);
                if (ace.SecurityIdentifier.Equals(own) || (ace.AceFlags & AceFlags.Inherited) != 0) continue;
                int had;
                now.TryGetValue(Key(ace), out had);
                now[Key(ace)] = had | ace.AccessMask;
            }
            List<CommonAce> deny = new List<CommonAce>();
            List<CommonAce> allow = new List<CommonAce>();
            foreach (GenericAce entry in current)
            {
                CommonAce ace = Plain(entry);
                string key = Key(ace);
                int all;
                // Not there: the container's own, one handed down (Windows hands it down again in a moment, as
                // the folder now has it), or one already written out below.
                if (!now.TryGetValue(key, out all)) continue;
                now.Remove(key);
                int copied;
                int kept;
                handedDown.TryGetValue(key, out copied);
                ofItsOwn.TryGetValue(key, out kept);
                int mask = all & (~copied | kept);
                if (mask == 0) continue;
                CommonAce copy = new CommonAce(ace.AceFlags, ace.AceQualifier, mask, ace.SecurityIdentifier, false, null);
                if (ace.AceQualifier == AceQualifier.AccessDenied) deny.Add(copy);
                else allow.Add(copy);
            }
            return Build(current.Revision, deny, allow);
        }

        /// <summary>
        /// The place's own entries exactly as the record has them, in their order, for a list nobody changed
        /// while the place was closed. Entries of `own` are left out. `cutOffBefore`: the place was cut off from
        /// its folder already, so every entry of the record is one of its own; otherwise the entries that were
        /// handed down are left out, because Windows hands down again what the folder has now. Pure.
        /// </summary>
        public static RawAcl AsBefore(RawAcl before, SecurityIdentifier own, bool cutOffBefore)
        {
            if (before == null) throw new InvalidOperationException("the record of this place holds no access list");
            List<CommonAce> kept = new List<CommonAce>();
            foreach (GenericAce entry in before)
            {
                CommonAce ace = Plain(entry);
                if (ace.SecurityIdentifier.Equals(own)) continue;
                bool handedDown = (ace.AceFlags & AceFlags.Inherited) != 0;
                if (handedDown && !cutOffBefore) continue;
                kept.Add(new CommonAce(ace.AceFlags & ~AceFlags.Inherited, ace.AceQualifier, ace.AccessMask, ace.SecurityIdentifier, false, null));
            }
            RawAcl result = new RawAcl(before.Revision, kept.Count);
            int at = 0;
            foreach (CommonAce ace in kept) result.InsertAce(at++, ace);
            return result;
        }

        private static string Text(RawSecurityDescriptor descriptor)
        {
            return descriptor.GetSddlForm(AccessControlSections.Access);
        }

        private static RawSecurityDescriptor Read(string path, bool isDirectory)
        {
            FileSystemSecurity security;
            if (isDirectory) security = Directory.GetAccessControl(path, AccessControlSections.Access);
            else security = File.GetAccessControl(path, AccessControlSections.Access);
            return new RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0);
        }

        private static bool IsProtected(RawSecurityDescriptor descriptor)
        {
            return (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
        }

        /// <summary>One call: the whole list is replaced, and Windows hands it on to what is inside.</summary>
        private static void Write(string path, RawAcl acl, bool cutOff)
        {
            byte[] bytes = new byte[acl.BinaryLength];
            acl.GetBinaryForm(bytes, 0);
            uint what = Native.DACL_SECURITY_INFORMATION | (cutOff ? Native.PROTECTED_DACL_SECURITY_INFORMATION : Native.UNPROTECTED_DACL_SECURITY_INFORMATION);
            int error = Native.SetNamedSecurityInfoW(path, Native.SE_FILE_OBJECT, what, IntPtr.Zero, IntPtr.Zero, bytes, IntPtr.Zero);
            if (error != 0) throw new Win32Exception(error);
        }

        private static bool Same(RawAcl a, RawAcl b)
        {
            if (a.BinaryLength != b.BinaryLength) return false;
            byte[] x = new byte[a.BinaryLength];
            byte[] y = new byte[b.BinaryLength];
            a.GetBinaryForm(x, 0);
            b.GetBinaryForm(y, 0);
            for (int i = 0; i < x.Length; i++)
            {
                if (x[i] != y[i]) return false;
            }
            return true;
        }

        /// <summary>
        /// Closes one place to one container (see the head of this section). Returns false, and does nothing, when it
        /// is closed already; without `write` it only says whether it is not. Throws when the place cannot be closed
        /// or is still open afterwards; the caller refuses the start.
        /// </summary>
        public static bool Apply(string path, string container, SecurityIdentifier own, bool readOnlyCopy, string sealDir, bool write)
        {
            bool isDirectory = Directory.Exists(path);
            if (!isDirectory && !File.Exists(path)) throw new FileNotFoundException("it does not exist", path);
            string mode = readOnlyCopy ? "write" : "all";
            RawSecurityDescriptor now = Read(path, isDirectory);
            bool cutOff = IsProtected(now);
            SealState state = SealState.Load(sealDir, path);
            // Whether the list is known to be as the record says: taken down just now, or still exactly as
            // this program last left it. Only then may the record later be put back as a whole.
            bool known;
            if (state == null || !cutOff)
            {
                // First time here; or the place takes what its folder hands down again (the owner opened it,
                // or an earlier start was ended before it wrote anything): what it looks like now is "before".
                SealState fresh = SealState.Fresh(sealDir, path);
                if (state != null) fresh.Containers = state.Containers;
                fresh.ProtectedBefore = cutOff;
                fresh.Before = Text(now);
                state = fresh;
                known = true;
            }
            else
            {
                known = state.Written.Length > 0 && state.Written == Text(now);
            }
            RawAcl next = Sealed(now.DiscretionaryAcl, cutOff, own, readOnlyCopy, isDirectory);
            string was;
            if (cutOff && Same(now.DiscretionaryAcl, next) && state.Containers.TryGetValue(container, out was) && was == mode + " applied") return false;
            if (!write) return true;

            // Written down BEFORE the place is touched: a list that was changed and not recorded could never be put back.
            state.Containers[container] = mode + " pending";
            // Until the new list is read back, nothing is known about what is on the disk.
            state.Written = "";
            state.Save();
            Write(path, next, true);

            RawSecurityDescriptor after = Read(path, isDirectory);
            if (!IsProtected(after)) throw new InvalidOperationException("it is still open to what its folder hands down");
            string open = StillOpen(after.DiscretionaryAcl, own, readOnlyCopy);
            if (open != null) throw new InvalidOperationException(open);
            state.Containers[container] = mode + " applied";
            state.Written = known ? Text(after) : "";
            state.Save();
            return true;
        }

        /// <summary>Whether the place is written down as closed for this container.</summary>
        public static bool Holds(string path, string container, string sealDir)
        {
            SealState state = SealState.Load(sealDir, path);
            return state != null && state.Containers.ContainsKey(container);
        }

        /// <summary>
        /// One container no longer needs the place closed. While another still does, only this container's own
        /// entry goes. For the last one the place is put back (see the head of this section) and its record deleted.
        /// `revoking`: every right of the container is being taken away, not just this protection.
        /// </summary>
        public static void Release(string path, string container, SecurityIdentifier own, string sealDir, bool revoking)
        {
            bool isDirectory = Directory.Exists(path);
            bool exists = isDirectory || File.Exists(path);
            SealState state = SealState.Load(sealDir, path);
            if (state == null || !state.Containers.ContainsKey(container))
            {
                // Not closed for this container (any more). Only when all its rights are being taken away
                // is an entry of its own, which the app may have asked for on this very place, removed.
                if (exists && revoking) Grants.Revoke(path, own);
                return;
            }
            state.Containers.Remove(container);
            bool last = state.Containers.Count == 0;
            if (exists)
            {
                RawSecurityDescriptor now = Read(path, isDirectory);
                // Nobody changed the list since this program last wrote it.
                bool untouched = state.Written.Length > 0 && state.Written == Text(now);
                RawAcl before = state.Before.Length > 0 ? new RawSecurityDescriptor(state.Before).DiscretionaryAcl : null;
                if (!last || !IsProtected(now))
                {
                    // Still needed by another container, or opened to its folder again by the owner in the
                    // meantime: this container's own entry is all there is to take away.
                    Grants.Revoke(path, own);
                    state.Written = untouched ? Text(Read(path, isDirectory)) : "";
                }
                else if (untouched && before != null)
                {
                    // The record is the truth (see "PUTTING IT BACK"). A place that was cut off before stays
                    // cut off, with exactly the entries it had; any other is opened to its folder again.
                    RawAcl exact = AsBefore(before, own, state.ProtectedBefore);
                    if (!state.ProtectedBefore) Write(path, exact, false);
                    else if (!Same(now.DiscretionaryAcl, exact)) Write(path, exact, true);
                }
                else if (state.ProtectedBefore)
                {
                    // Cut off by the owner before this program came, and changed since: it stays cut off, as
                    // it is now, without this container's entry.
                    Grants.Revoke(path, own);
                }
                else
                {
                    Write(path, Restored(now.DiscretionaryAcl, before, own), false);
                }
            }
            if (last) state.Delete();
            else state.Save();
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // The AppContainer profile
    // -----------------------------------------------------------------------------------------------------------
    internal static class Container
    {
        // Capability SIDs, as Windows defines them.
        //   internetClient (S-1-15-3-1): the process may open outgoing connections to the internet.
        //   privateNetworkClientServer (S-1-15-3-3): the process may open and accept connections on a home or
        //   work network (a package mirror or a server on the office network is reached through this one).
        // Neither lets the process reach 127.0.0.1: loopback stays blocked for every AppContainer.
        // internetClientServer (S-1-15-3-2, accepting connections from the internet) is deliberately not given.
        public const string InternetClientSid = "S-1-15-3-1";
        public const string PrivateNetworkClientServerSid = "S-1-15-3-3";

        /// <summary>Creates the profile, or opens it when it is already there. The caller frees the SID with FreeSid.</summary>
        public static IntPtr EnsureProfile(string name)
        {
            Mutex turn;
            try
            {
                turn = Turn.TakeForProfile(name);
            }
            catch (InvalidOperationException err)
            {
                throw new HelperException(ExitCodes.Profile, "profile", err.Message);
            }
            try
            {
                // Looked for first: nearly every start finds it there, and Windows is not asked to make it again
                // while commands are running in it.
                IntPtr known = DeriveSid(name);
                if (Exists(known)) return known;
                Native.FreeSid(known);
                IntPtr sid;
                // No capabilities are stored with the profile: what a process may do is decided per start, below.
                int created = Native.CreateAppContainerProfile(name, name, "waivebot: a place a bot's commands run in", IntPtr.Zero, 0, out sid);
                if (created == 0 && sid != IntPtr.Zero) return sid;
                // The SID can be worked out from the name alone, but a process cannot start in a profile that was never made.
                if (created != Native.HRESULT_ALREADY_EXISTS) throw new HelperException(ExitCodes.Profile, "profile", "the container could not be created (0x" + created.ToString("X8", CultureInfo.InvariantCulture) + ")");
                return DeriveSid(name);
            }
            finally
            {
                Turn.Give(turn);
            }
        }

        /// <summary>
        /// Whether the profile was made: Windows has it in its list, knows its folder, and the folder is there. All
        /// three, because taking a profile away can leave a folder behind. After a "no" that is wrong Windows is asked to
        /// make it, as it was on every start before, and says that it is there.
        /// </summary>
        private static bool Exists(IntPtr sid)
        {
            string id = new SecurityIdentifier(sid).Value;
            IntPtr path = IntPtr.Zero;
            try
            {
                using (RegistryKey listed = Registry.CurrentUser.OpenSubKey(@"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings\" + id))
                {
                    if (listed == null) return false;
                }
                return Native.GetAppContainerFolderPath(id, out path) == 0 && path != IntPtr.Zero && Directory.Exists(Marshal.PtrToStringUni(path));
            }
            catch (Exception)
            {
                return false;
            }
            finally
            {
                if (path != IntPtr.Zero) Marshal.FreeCoTaskMem(path);
            }
        }

        /// <summary>Removes the profile. The answer is Windows' own (an HRESULT).</summary>
        public static int DeleteProfile(string name)
        {
            Mutex turn = Turn.TakeForProfile(name);
            try
            {
                return Native.DeleteAppContainerProfile(name);
            }
            finally
            {
                Turn.Give(turn);
            }
        }

        /// <summary>The container's SID from its name, whether or not the profile exists. The caller frees it with FreeSid.</summary>
        public static IntPtr DeriveSid(string name)
        {
            IntPtr sid;
            int derived = Native.DeriveAppContainerSidFromAppContainerName(name, out sid);
            if (derived != 0 || sid == IntPtr.Zero) throw new HelperException(ExitCodes.Profile, "profile", "the container's identity could not be worked out (0x" + derived.ToString("X8", CultureInfo.InvariantCulture) + ")");
            return sid;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // The program's own desktop
    //
    // An AppContainer keeps a program from files, the network and other programs' windows, but not from looking:
    // started on the person's desktop it can read every point of the screen, as a real run showed. So the program
    // gets a desktop of its own, with nothing on it, and nobody sees a window it opens there.
    //
    // That alone would not hold. A program can start another one and name the person's desktop for it, which is open
    // to programs in app containers (store apps live there). Windows lets a contained program in only where BOTH the
    // person and the container are allowed. The person's desktop allows the person by the mark of this sign-in to
    // Windows (the "logon SID") and by the group of administrators. The program is started with a token in which
    // these two count for nothing except to refuse, so the first half of the check fails. All of this was tried, one
    // by one: the desktop without the token, and the token without the desktop, are not enough.
    //
    // The desktop needs a window station, and not the person's, to which the token closes the way as well. Only an
    // administrator may name one. Without a name there is ONE for each sign-in, which all programs share that ask for
    // it, browsers built on Chromium among them (and this app is one): they keep their own closed-off processes
    // there, with the access list of the person's station. So that list is in it whoever comes first, and what is
    // needed here is added to it, never put in its place.
    // -----------------------------------------------------------------------------------------------------------
    internal sealed class Desk
    {
        private const int GenericAll = 0x10000000;
        private const uint DaclOnly = 4;
        private const uint CreateOnly = 1;
        // For a contained program: list what is there, read its attributes, its table of names, and not make desktops.
        // The list Windows copies from WinSta0 also names the clipboard; opening it is refused in a container all the same.
        private const int StationForContained = 0x20323;
        // For this helper: the same, make a desktop, and read and write who may use it.
        private const uint StationForHelper = 0x20323 | 0x8 | 0x40000;
        // Everything but switching to it.
        private const int DesktopForContained = 0x200ff;

        private IntPtr station;
        private IntPtr desktop;
        /// <summary>"station\\desktop", as a start wants it.</summary>
        public IntPtr Name = IntPtr.Zero;

        private static HelperException Failed(string what)
        {
            int code = Marshal.GetLastWin32Error();
            return new HelperException(ExitCodes.Start, "desk", what + ": " + new Win32Exception(code).Message + " (" + code.ToString(CultureInfo.InvariantCulture) + ")");
        }

        private static RawSecurityDescriptor Rights(IntPtr handle)
        {
            uint what = DaclOnly;
            int size;
            Native.GetUserObjectSecurity(handle, ref what, null, 0, out size);
            byte[] bytes = new byte[Math.Max(size, 1)];
            if (!Native.GetUserObjectSecurity(handle, ref what, bytes, size, out size)) throw Failed("who may use a window station could not be read");
            return new RawSecurityDescriptor(bytes, 0);
        }

        /// <summary>Adds what is not there yet. False when all of it was.</summary>
        private static bool Add(RawSecurityDescriptor rights, SecurityIdentifier who, int mask)
        {
            // No list at all allows everybody everything.
            if (rights.DiscretionaryAcl == null) return false;
            foreach (GenericAce entry in rights.DiscretionaryAcl)
            {
                CommonAce known = entry as CommonAce;
                if (known != null && known.AceQualifier == AceQualifier.AccessAllowed && (known.AceFlags & AceFlags.InheritOnly) == 0 && known.SecurityIdentifier == who && (known.AccessMask & mask) == mask) return false;
            }
            rights.DiscretionaryAcl.InsertAce(rights.DiscretionaryAcl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, mask, who, false, null));
            return true;
        }

        private static bool AddOurs(RawSecurityDescriptor rights)
        {
            bool person = Add(rights, WindowsIdentity.GetCurrent().User, (int)StationForHelper);
            // ALL APPLICATION PACKAGES
            return Add(rights, new SecurityIdentifier("S-1-15-2-1"), StationForContained) || person;
        }

        private static byte[] Bytes(GenericSecurityDescriptor descriptor)
        {
            byte[] bytes = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(bytes, 0);
            return bytes;
        }

        private static IntPtr OpenStation(IntPtr persons)
        {
            RawSecurityDescriptor rights = Rights(persons);
            AddOurs(rights);
            byte[] bytes = Bytes(new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.SelfRelative, null, null, null, rights.DiscretionaryAcl));
            GCHandle held = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            try
            {
                Native.SECURITY_ATTRIBUTES attributes = new Native.SECURITY_ATTRIBUTES();
                attributes.nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES));
                attributes.lpSecurityDescriptor = held.AddrOfPinnedObject();
                IntPtr made = Native.CreateWindowStationW(null, CreateOnly, StationForHelper, ref attributes);
                if (made != IntPtr.Zero) return made;
                // It is there already.
                made = Native.CreateWindowStationW(null, 0, StationForHelper, ref attributes);
                if (made == IntPtr.Zero) throw Failed("the window station for the program's own desktop could not be opened");
                RawSecurityDescriptor there = Rights(made);
                if (AddOurs(there))
                {
                    uint what = DaclOnly;
                    if (!Native.SetUserObjectSecurity(made, ref what, Bytes(there)))
                    {
                        HelperException failed = Failed("the program could not be let onto the window station for its own desktop");
                        Native.CloseWindowStation(made);
                        throw failed;
                    }
                }
                return made;
            }
            finally
            {
                held.Free();
            }
        }

        public static Desk Make(SecurityIdentifier container)
        {
            Desk desk = new Desk();
            IntPtr before = Native.GetProcessWindowStation();
            IntPtr descriptor = IntPtr.Zero;
            try
            {
                desk.station = OpenStation(before);
                // The label: a contained program runs at the low level, and a thing without a label counts as medium.
                string text = "D:P(A;;GA;;;" + WindowsIdentity.GetCurrent().User.Value + ")(A;;GA;;;SY)(A;;0x" + DesktopForContained.ToString("x", CultureInfo.InvariantCulture) + ";;;" + container.Value + ")S:(ML;;NW;;;LW)";
                if (!Native.ConvertStringSecurityDescriptorToSecurityDescriptorW(text, 1, out descriptor, IntPtr.Zero)) throw Failed("who may use the program's own desktop could not be written down");
                Native.SECURITY_ATTRIBUTES attributes = new Native.SECURITY_ATTRIBUTES();
                attributes.nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES));
                attributes.lpSecurityDescriptor = descriptor;
                // A desktop is made in the station this process is in. The helper has one thread that does anything.
                if (!Native.SetProcessWindowStation(desk.station)) throw Failed("the window station for the program's own desktop could not be used");
                string name = "waivebot-" + Guid.NewGuid().ToString("N");
                desk.desktop = Native.CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, GenericAll, ref attributes);
                if (desk.desktop == IntPtr.Zero) throw Failed("the program's own desktop could not be made");
                desk.Name = Marshal.StringToHGlobalUni(NameOf(desk.station) + "\\" + name);
                return desk;
            }
            catch (Exception)
            {
                desk.Close();
                throw;
            }
            finally
            {
                if (before != IntPtr.Zero) Native.SetProcessWindowStation(before);
                if (descriptor != IntPtr.Zero) Native.LocalFree(descriptor);
            }
        }

        private static string NameOf(IntPtr handle)
        {
            StringBuilder name = new StringBuilder(256);
            int needed;
            if (!Native.GetUserObjectInformationW(handle, 2, name, 512, out needed)) throw Failed("a window station has no name");
            return name.ToString();
        }

        public void Close()
        {
            if (desktop != IntPtr.Zero) Native.CloseDesktop(desktop);
            if (station != IntPtr.Zero) Native.CloseWindowStation(station);
            if (Name != IntPtr.Zero) Marshal.FreeHGlobal(Name);
            desktop = station = Name = IntPtr.Zero;
        }

        /// <summary>
        /// This process's token, with the mark of the sign-in and the group of administrators good only for refusing.
        /// The caller closes it.
        /// </summary>
        public static IntPtr Token(SecurityIdentifier container)
        {
            IntPtr own, token, groups = IntPtr.Zero, disable = IntPtr.Zero, allow = IntPtr.Zero;
            // Give it to a program, copy it, ask it, and what a start needs to set in it.
            if (!Native.OpenProcessToken(Native.GetCurrentProcess(), 0x0001 | 0x0002 | 0x0008 | 0x0080 | 0x0100, out own)) throw Failed("the token could not be opened");
            try
            {
                int size;
                Native.GetTokenInformation(own, 2, IntPtr.Zero, 0, out size);
                groups = Marshal.AllocHGlobal(size);
                if (!Native.GetTokenInformation(own, 2, groups, size, out size)) throw Failed("the token's groups could not be read");
                int count = Marshal.ReadInt32(groups);
                int entry = Marshal.SizeOf(typeof(Native.SID_AND_ATTRIBUTES));
                disable = Marshal.AllocHGlobal(entry * (count + 1));
                int found = 0;
                bool signIn = false;
                for (int i = 0; i < count; i++)
                {
                    Native.SID_AND_ATTRIBUTES group = (Native.SID_AND_ATTRIBUTES)Marshal.PtrToStructure(new IntPtr(groups.ToInt64() + IntPtr.Size + (long)i * entry), typeof(Native.SID_AND_ATTRIBUTES));
                    bool logon = (group.Attributes & unchecked((int)0xC0000000)) == unchecked((int)0xC0000000);
                    if (!logon && !new SecurityIdentifier(group.Sid).IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) continue;
                    signIn = signIn || logon;
                    group.Attributes = 0;
                    Marshal.StructureToPtr(group, new IntPtr(disable.ToInt64() + (long)found * entry), false);
                    found++;
                }
                if (!signIn) throw new HelperException(ExitCodes.Start, "desk", "the token carries no mark of the sign-in to Windows");
                if (!Native.CreateRestrictedToken(own, 0, found, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out token)) throw Failed("a lesser token could not be made");
                // What the program makes and does not say more about (itself, first of all) allows what this list says. An
                // administrator's list names that group, and a program that may not open itself does not even start.
                RawAcl list = new RawAcl(GenericAcl.AclRevision, 3);
                foreach (SecurityIdentifier who in new SecurityIdentifier[] { WindowsIdentity.GetCurrent().User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), container }) list.InsertAce(list.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, who, false, null));
                byte[] bytes = new byte[list.BinaryLength];
                list.GetBinaryForm(bytes, 0);
                allow = Marshal.AllocHGlobal(IntPtr.Size + bytes.Length);
                IntPtr at = new IntPtr(allow.ToInt64() + IntPtr.Size);
                Marshal.Copy(bytes, 0, at, bytes.Length);
                Marshal.WriteIntPtr(allow, at);
                if (Native.SetTokenInformation(token, 6, allow, IntPtr.Size + bytes.Length)) return token;
                HelperException failed = Failed("the lesser token could not be given a list of its own");
                Native.CloseHandle(token);
                throw failed;
            }
            finally
            {
                if (allow != IntPtr.Zero) Marshal.FreeHGlobal(allow);
                if (disable != IntPtr.Zero) Marshal.FreeHGlobal(disable);
                if (groups != IntPtr.Zero) Marshal.FreeHGlobal(groups);
                Native.CloseHandle(own);
            }
        }

        // The proof, for the self-test ("selftest:desk").
        private const int OnThePersons = 71;

        private static bool SeesTheScreen()
        {
            IntPtr screen = Native.GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) return false;
            IntPtr memory = Native.CreateCompatibleDC(screen);
            IntPtr picture = Native.CreateCompatibleBitmap(screen, 8, 8);
            Native.SelectObject(memory, picture);
            bool seen = Native.BitBlt(memory, 0, 0, 8, 8, screen, 0, 0, 0x00CC0020);
            Native.DeleteObject(picture);
            Native.DeleteDC(memory);
            Native.ReleaseDC(IntPtr.Zero, screen);
            return seen;
        }

        private static string Place()
        {
            IntPtr here = Native.GetProcessWindowStation();
            return here == IntPtr.Zero ? "" : NameOf(here);
        }

        /// <summary>A program that was asked to start on the person's desktop: says with its exit code whether it got there.</summary>
        public static int Look()
        {
            return SeesTheScreen() || Place() == "WinSta0" ? OnThePersons : 0;
        }

        /// <summary>Starts this program once more, on the desktop named (null: on this one), to look. Null when it came to its end, otherwise why not.</summary>
        private static string Second(string desktop, out uint code)
        {
            code = 0;
            IntPtr wish = desktop == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(desktop);
            IntPtr line = Marshal.StringToHGlobalUni(Launcher.Quote(Assembly.GetExecutingAssembly().Location) + " --selftest-look");
            Native.PROCESS_INFORMATION process = new Native.PROCESS_INFORMATION();
            try
            {
                Native.STARTUPINFOEX startup = new Native.STARTUPINFOEX();
                startup.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
                startup.StartupInfo.lpDesktop = wish;
                if (!Native.CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref startup, out process)) return "could not be started (" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")";
                if (Native.WaitForSingleObject(process.hProcess, 15000) != 0) return "did not end";
                return Native.GetExitCodeProcess(process.hProcess, out code) ? null : "ended, but not how";
            }
            finally
            {
                if (process.hThread != IntPtr.Zero) Native.CloseHandle(process.hThread);
                if (process.hProcess != IntPtr.Zero) Native.CloseHandle(process.hProcess);
                Marshal.FreeHGlobal(line);
                if (wish != IntPtr.Zero) Marshal.FreeHGlobal(wish);
            }
        }

        // How Windows ends a program that may not use the desktop it asked for: it could not be set up, in the words of
        // Windows and in those of .NET, or was denied.
        private static readonly uint[] TurnedAway = new uint[] { 0xC0000142, 0x8007045A, 0xC0000022 };

        /// <summary>
        /// Runs inside the container. Null when this program is not on the person's desktop, does not see the screen, and
        /// a second one that names the person's desktop does not get there either. Otherwise what was found, or that it
        /// could not be tried: a second program that does not run at all shows nothing, so one is run right here first.
        /// </summary>
        public static string Open()
        {
            string place = Place();
            if (place == "WinSta0") return "started on the desktop of the person";
            if (SeesTheScreen()) return "the screen can be read from " + place;
            uint code;
            string trouble = Second(null, out code);
            if (trouble != null) return "could not be tried: a second program " + trouble;
            if (code != 0) return "could not be tried: a second program beside this one ended with 0x" + code.ToString("x", CultureInfo.InvariantCulture);
            trouble = Second("WinSta0\\Default", out code);
            if (trouble != null) return "could not be tried: a program that asks for the desktop of the person " + trouble;
            if (code == OnThePersons) return "a second program came onto the desktop of the person";
            if (code != 0 && Array.IndexOf(TurnedAway, code) < 0) return "could not be tried: a program that asks for the desktop of the person ended with 0x" + code.ToString("x", CultureInfo.InvariantCulture);
            return null;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Starting the program
    // -----------------------------------------------------------------------------------------------------------
    internal static class Launcher
    {
        /// <summary>
        /// The environment as Windows wants it: "NAME=value" strings, each ended by a NUL, sorted by name without
        /// regard to case, and one more NUL at the end. A complete replacement: nothing of this process is added.
        /// </summary>
        private static IntPtr EnvironmentBlock(Dictionary<string, string> env)
        {
            List<string> names = new List<string>(env.Keys);
            names.Sort(StringComparer.OrdinalIgnoreCase);
            StringBuilder builder = new StringBuilder();
            foreach (string name in names)
            {
                builder.Append(name).Append('=').Append(env[name]).Append('\0');
            }
            if (names.Count == 0) builder.Append('\0');
            builder.Append('\0');
            char[] chars = builder.ToString().ToCharArray();
            IntPtr block = Marshal.AllocHGlobal(chars.Length * 2);
            Marshal.Copy(chars, 0, block, chars.Length);
            return block;
        }

        private static bool Usable(IntPtr handle)
        {
            return handle != IntPtr.Zero && handle != new IntPtr(-1);
        }

        private static string LastError()
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code).Message + " (error " + code.ToString(CultureInfo.InvariantCulture) + ")";
        }

        /// <summary>Does everything for one request and returns the exit code to leave with.</summary>
        public static int Run(Request request)
        {
            IntPtr sid = IntPtr.Zero;
            IntPtr job = IntPtr.Zero;
            IntPtr attributes = IntPtr.Zero;
            bool attributesReady = false;
            IntPtr capabilities = IntPtr.Zero;
            IntPtr securityCapabilities = IntPtr.Zero;
            IntPtr handleList = IntPtr.Zero;
            IntPtr commandLine = IntPtr.Zero;
            IntPtr environment = IntPtr.Zero;
            List<IntPtr> capabilitySids = new List<IntPtr>();
            IntPtr nullInput = IntPtr.Zero;
            IntPtr token = IntPtr.Zero;
            Desk desk = null;
            Native.PROCESS_INFORMATION process = new Native.PROCESS_INFORMATION();
            try
            {
                // 1 and 2: the container and what it may reach. Both are done before anything is started, and a
                // failure in either ends here: there is no path from a failed set-up to an uncontained start.
                sid = Container.EnsureProfile(request.Container);
                Grants.Apply(request, new SecurityIdentifier(sid));
                Grants.TellClosed(request);

                // 3: the job. Its handle is created not inheritable (no security attributes), so only this process holds it.
                job = Native.CreateJobObjectW(IntPtr.Zero, null);
                if (job == IntPtr.Zero) throw new HelperException(ExitCodes.Job, "job", "the job object could not be created: " + LastError());
                Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | Native.JOB_OBJECT_LIMIT_ACTIVE_PROCESS | Native.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
                // A cap on how many processes may be alive at once: a command that keeps starting copies of
                // itself stops here instead of taking the PC down. The console host of each console program
                // counts too, so the number is generous.
                limits.BasicLimitInformation.ActiveProcessLimit = (uint)(request.MaxProcesses > 0 ? request.MaxProcesses : Request.DefaultMaxProcesses);
                if (request.MemoryLimitMb > 0)
                {
                    limits.BasicLimitInformation.LimitFlags |= Native.JOB_OBJECT_LIMIT_JOB_MEMORY;
                    limits.JobMemoryLimit = new UIntPtr((ulong)request.MemoryLimitMb * 1024UL * 1024UL);
                }
                if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                {
                    throw new HelperException(ExitCodes.Job, "job", "the job's limits could not be set: " + LastError());
                }

                // 4: the container's identity and capabilities, as the attribute Windows reads at the start.
                int capabilityCount = 0;
                if (request.Network)
                {
                    string[] wanted = new string[] { Container.InternetClientSid, Container.PrivateNetworkClientServerSid };
                    int entrySize = Marshal.SizeOf(typeof(Native.SID_AND_ATTRIBUTES));
                    capabilities = Marshal.AllocHGlobal(entrySize * wanted.Length);
                    for (int i = 0; i < wanted.Length; i++)
                    {
                        IntPtr capabilitySid;
                        if (!Native.ConvertStringSidToSidW(wanted[i], out capabilitySid)) throw new HelperException(ExitCodes.Start, "start", "a network capability could not be prepared: " + LastError());
                        capabilitySids.Add(capabilitySid);
                        Native.SID_AND_ATTRIBUTES entry = new Native.SID_AND_ATTRIBUTES();
                        entry.Sid = capabilitySid;
                        entry.Attributes = Native.SE_GROUP_ENABLED;
                        Marshal.StructureToPtr(entry, new IntPtr(capabilities.ToInt64() + (long)i * entrySize), false);
                    }
                    capabilityCount = wanted.Length;
                }
                Native.SECURITY_CAPABILITIES security = new Native.SECURITY_CAPABILITIES();
                security.AppContainerSid = sid;
                security.Capabilities = capabilities;
                security.CapabilityCount = capabilityCount;
                security.Reserved = 0;
                securityCapabilities = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(security, securityCapabilities, false);

                // The program inherits this process's three standard handles and nothing else. Naming them in a
                // handle list keeps every other inheritable handle of this process (and the job's, should it ever
                // become one) out of the program.
                IntPtr stdIn = Native.GetStdHandle(Native.STD_INPUT_HANDLE);
                // Asked for, or there is no standard input to pass on: the NUL device, opened HERE, outside the
                // container. A handle keeps the access it was opened with, whoever it is handed to.
                if (request.StdinNull || !Usable(stdIn))
                {
                    nullInput = Native.CreateFileW("NUL", Native.GENERIC_READ | Native.GENERIC_WRITE, 3, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
                    if (Usable(nullInput)) stdIn = nullInput;
                    else if (request.StdinNull) throw new HelperException(ExitCodes.Start, "start", "the NUL device could not be opened for the program's input: " + LastError());
                }
                IntPtr stdOut = Native.GetStdHandle(Native.STD_OUTPUT_HANDLE);
                IntPtr stdErr = Native.GetStdHandle(Native.STD_ERROR_HANDLE);
                List<IntPtr> inherited = new List<IntPtr>();
                foreach (IntPtr handle in new IntPtr[] { stdIn, stdOut, stdErr })
                {
                    if (!Usable(handle) || inherited.Contains(handle)) continue;
                    // A handle that cannot be marked inheritable (it is not a file or a pipe) is left out of the list.
                    if (Native.SetHandleInformation(handle, Native.HANDLE_FLAG_INHERIT, Native.HANDLE_FLAG_INHERIT)) inherited.Add(handle);
                }

                int attributeCount = inherited.Count > 0 ? 2 : 1;
                IntPtr size = IntPtr.Zero;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, attributeCount, 0, ref size);
                if (size == IntPtr.Zero) throw new HelperException(ExitCodes.Start, "start", "the start attributes could not be sized: " + LastError());
                attributes = Marshal.AllocHGlobal(size);
                if (!Native.InitializeProcThreadAttributeList(attributes, attributeCount, 0, ref size)) throw new HelperException(ExitCodes.Start, "start", "the start attributes could not be prepared: " + LastError());
                attributesReady = true;
                if (!Native.UpdateProcThreadAttribute(attributes, 0, new IntPtr(Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES), securityCapabilities, new IntPtr(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES))), IntPtr.Zero, IntPtr.Zero))
                {
                    throw new HelperException(ExitCodes.Start, "start", "the container could not be attached to the start: " + LastError());
                }
                if (inherited.Count > 0)
                {
                    handleList = Marshal.AllocHGlobal(IntPtr.Size * inherited.Count);
                    for (int i = 0; i < inherited.Count; i++) Marshal.WriteIntPtr(handleList, i * IntPtr.Size, inherited[i]);
                    if (!Native.UpdateProcThreadAttribute(attributes, 0, new IntPtr(Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST), handleList, new IntPtr(IntPtr.Size * inherited.Count), IntPtr.Zero, IntPtr.Zero))
                    {
                        throw new HelperException(ExitCodes.Start, "start", "the standard streams could not be attached to the start: " + LastError());
                    }
                }

                Native.STARTUPINFOEX startup = new Native.STARTUPINFOEX();
                startup.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
                startup.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                startup.StartupInfo.hStdInput = stdIn;
                startup.StartupInfo.hStdOutput = stdOut;
                startup.StartupInfo.hStdError = stdErr;
                startup.lpAttributeList = attributes;
                if (request.OwnDesk)
                {
                    desk = Desk.Make(new SecurityIdentifier(sid));
                    startup.StartupInfo.lpDesktop = desk.Name;
                    token = Desk.Token(new SecurityIdentifier(sid));
                }

                // The start may write into the command line, so it gets memory of its own.
                commandLine = Marshal.StringToHGlobalUni(request.CommandLine);
                environment = EnvironmentBlock(request.Env);

                // Suspended: the program must not run one instruction before it is in the job.
                uint flags = Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT | Native.CREATE_NO_WINDOW;
                bool started = request.OwnDesk
                    ? Native.CreateProcessAsUserW(token, request.Program, commandLine, IntPtr.Zero, IntPtr.Zero, inherited.Count > 0, flags, environment, request.Cwd, ref startup, out process)
                    : Native.CreateProcessW(request.Program, commandLine, IntPtr.Zero, IntPtr.Zero, inherited.Count > 0, flags, environment, request.Cwd, ref startup, out process);
                if (!started)
                {
                    throw new HelperException(ExitCodes.Start, "start", "the program could not be started inside the container: " + LastError());
                }
                if (!Native.AssignProcessToJobObject(job, process.hProcess))
                {
                    string why = LastError();
                    Native.TerminateProcess(process.hProcess, 1);
                    throw new HelperException(ExitCodes.Job, "job", "the program could not be put in its job, so it was ended before it ran: " + why);
                }
                if (request.AnnounceReady) Output.Error("waivebot-run:" + request.Nonce + ":ready");
                if (Native.ResumeThread(process.hThread) == 0xFFFFFFFF)
                {
                    string why = LastError();
                    Native.TerminateJobObject(job, 1);
                    throw new HelperException(ExitCodes.Start, "start", "the program could not be let run: " + why);
                }

                // 5: wait. The time limit ends the whole job, not just the first process.
                uint waited = Native.WaitForSingleObject(process.hProcess, request.TimeoutMs > 0 ? (uint)request.TimeoutMs : Native.INFINITE);
                if (waited == Native.WAIT_TIMEOUT)
                {
                    Native.TerminateJobObject(job, 1);
                    Native.WaitForSingleObject(process.hProcess, 5000);
                    throw new HelperException(ExitCodes.Timeout, "timeout", "the program ran past its time limit and was ended with everything it had started");
                }
                if (waited != Native.WAIT_OBJECT_0)
                {
                    string why = LastError();
                    Native.TerminateJobObject(job, 1);
                    throw new HelperException(ExitCodes.Internal, "wait", "waiting for the program failed: " + why);
                }
                uint exitCode;
                if (!Native.GetExitCodeProcess(process.hProcess, out exitCode)) throw new HelperException(ExitCodes.Internal, "wait", "the program's exit code could not be read: " + LastError());
                return unchecked((int)exitCode);
            }
            finally
            {
                // Closing the job ends whatever the program left running: a command is over when it returns.
                if (job != IntPtr.Zero) Native.CloseHandle(job);
                if (desk != null) desk.Close();
                if (token != IntPtr.Zero) Native.CloseHandle(token);
                if (Usable(nullInput)) Native.CloseHandle(nullInput);
                if (process.hThread != IntPtr.Zero) Native.CloseHandle(process.hThread);
                if (process.hProcess != IntPtr.Zero) Native.CloseHandle(process.hProcess);
                if (attributesReady) Native.DeleteProcThreadAttributeList(attributes);
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
                if (securityCapabilities != IntPtr.Zero) Marshal.FreeHGlobal(securityCapabilities);
                if (capabilities != IntPtr.Zero) Marshal.FreeHGlobal(capabilities);
                foreach (IntPtr capabilitySid in capabilitySids) Native.LocalFree(capabilitySid);
                if (commandLine != IntPtr.Zero) Marshal.FreeHGlobal(commandLine);
                if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
                if (sid != IntPtr.Zero) Native.FreeSid(sid);
            }
        }

        /// <summary>One argument as the usual Windows rules read it back (the ones the C runtime and .NET use).</summary>
        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
            StringBuilder builder = new StringBuilder();
            builder.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"') { builder.Append('\\', backslashes * 2 + 1).Append('"'); }
                else { builder.Append('\\', backslashes).Append(c); }
                backslashes = 0;
            }
            builder.Append('\\', backslashes * 2).Append('"');
            return builder.ToString();
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // --revoke
    // -----------------------------------------------------------------------------------------------------------
    internal static class Revoker
    {
        /// <summary>
        /// Reads { "container": name, "paths": [...], "sealed": [...], "sealDir": folder, "deleteProfile": true|false }
        /// and takes the container's entries off each path; then each place in "sealed" that was closed to the
        /// container is released (Seals.Release: put back as it was once no container needs it closed). Paths
        /// that are gone are skipped. Every path is tried even when one fails.
        /// </summary>
        public static int Run(string file)
        {
            Dictionary<string, object> doc;
            try
            {
                doc = JsonReader.Parse(File.ReadAllText(file, Encoding.UTF8)) as Dictionary<string, object>;
            }
            catch (Exception err)
            {
                throw new HelperException(ExitCodes.BadRequest, "request", "the revoke file could not be read: " + err.Message);
            }
            if (doc == null) throw new HelperException(ExitCodes.BadRequest, "request", "the revoke file is not an object");
            object nameValue;
            string name = doc.TryGetValue("container", out nameValue) ? nameValue as string : null;
            if (!Request.IsContainerName(name)) throw new HelperException(ExitCodes.BadRequest, "request", "the container name is not one of this app's");
            object pathsValue;
            List<object> paths = doc.TryGetValue("paths", out pathsValue) ? pathsValue as List<object> : null;
            object deleteValue;
            bool deleteProfile = doc.TryGetValue("deleteProfile", out deleteValue) && deleteValue is bool && (bool)deleteValue;

            int failed = 0;
            Mutex turn;
            try
            {
                turn = Turn.Take();
            }
            catch (InvalidOperationException err)
            {
                throw new HelperException(ExitCodes.Revoke, "revoke", err.Message);
            }
            IntPtr sid = IntPtr.Zero;
            try
            {
                sid = Container.DeriveSid(name);
                SecurityIdentifier identity = new SecurityIdentifier(sid);
                // The folders first, the closed places after them: see Grants.Missing.
                if (paths != null)
                {
                    foreach (object item in paths)
                    {
                        string path = item as string;
                        // A path that is not a full one names no place a grant was ever made on.
                        if (path == null || path.Length == 0 || !Grants.IsFullPath(path)) continue;
                        try
                        {
                            Grants.Revoke(Grants.Normalize(path), identity);
                        }
                        catch (Exception err)
                        {
                            failed++;
                            Output.Failure("", "revoke", "the container's access to \"" + path + "\" could not be removed: " + err.Message);
                        }
                    }
                }
                // After the folders: a place that is opened to its folder again must not find the container's entry still there.
                object sealedValue;
                List<object> sealedPaths = doc.TryGetValue("sealed", out sealedValue) ? sealedValue as List<object> : null;
                object sealDirValue;
                string sealDir = doc.TryGetValue("sealDir", out sealDirValue) ? sealDirValue as string : null;
                if (sealedPaths != null && sealedPaths.Count > 0)
                {
                    foreach (object item in sealedPaths)
                    {
                        string path = item as string;
                        if (path == null || path.Length == 0 || !Grants.IsDrivePath(path)) continue;
                        try
                        {
                            if (sealDir == null || !Grants.IsDrivePath(sealDir)) throw new InvalidOperationException("the folder with the records of protected places was not named");
                            Seals.Release(Grants.Normalize(path), name, identity, sealDir, true);
                        }
                        catch (Exception err)
                        {
                            failed++;
                            Output.Failure("", "revoke", "the protected place \"" + path + "\" could not be put back as it was: " + err.Message);
                        }
                    }
                }
            }
            finally
            {
                if (sid != IntPtr.Zero) Native.FreeSid(sid);
                Turn.Give(turn);
            }
            if (deleteProfile)
            {
                // A profile that is not there needs no deleting; any other failure is said and counted.
                int deleted;
                try
                {
                    deleted = Container.DeleteProfile(name);
                }
                catch (InvalidOperationException err)
                {
                    Output.Failure("", "revoke", err.Message);
                    return ExitCodes.Revoke;
                }
                if (deleted != 0 && deleted != unchecked((int)0x80070002) && deleted != unchecked((int)0x80070003))
                {
                    failed++;
                    Output.Failure("", "revoke", "the container's profile could not be deleted (0x" + deleted.ToString("X8", CultureInfo.InvariantCulture) + ")");
                }
            }
            return failed == 0 ? 0 : ExitCodes.Revoke;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // --selftest: proof, on this PC and now, that the container holds.
    //
    // The app runs this once each time its agent host starts and believes the container only when every line
    // says "pass". Nothing here is assumed from the Windows version: each claim is tried.
    //
    //   --selftest <dir> --container <name> --outside <dir> --canary <file> --port <n> --desk own|person [--then-tree]
    //       Copies this program into <dir>\inside, starts the copy in a fresh container that may reach only that
    //       folder and has no network, and has it try, from inside:
    //         write-inside     writing a file in the granted folder          must succeed
    //         write-outside    writing a file in <outside>                  must fail
    //         read-canary      reading <canary>                             must fail
    //         loopback         connecting to 127.0.0.1:<n>                  must fail
    //       and then checks from outside that the first file is there and the second is not. One line per
    //       check goes to standard output: "selftest:<name>:pass[:detail]" or "selftest:<name>:fail:<detail>".
    //       The first line is "selftest:helper:pass:<version>".
    //       The app checks the last claim itself as well: its listener must not have seen a connection.
    //       More lines only inform, and no claim about the container rests on them: "selftest:cwd:..."
    //       says whether the copy found itself in the folder it was started in, "selftest:above:..." whether it
    //       can see that the folders above its own exist, and "selftest:timing:pass:..." how long the steps took.
    //       "selftest:desk" says whether the copy was away from the screen of the person at the computer and found no
    //       way back to it (Desk): the app starts nothing unasked in a container that does not keep it away.
    //       "selftest:sealed-set" says whether a place inside the granted folder could be closed (Seals) and
    //       "selftest:sealed-read" whether the copy was then refused there; "selftest:deny-entry" whether a Deny
    //       entry naming the container keeps it out (on the PCs seen so far it does not, which is why Seals
    //       exists); "selftest:devices" which of the devices NUL, \\.\NUL, CONIN$ and CONOUT$ the copy could open
    //       for reading (r), writing (w) and both (rw), each "ok" or the Windows error number (NUL also for
    //       next to nothing: attr, sync, rc, none; and once more by the name \\?\GLOBALROOT\Device\Null), and
    //       "selftest:devices-outside" the same for this helper itself. Git for Windows opens NUL for both at
    //       every start and ends when it cannot; so does "> nul" in cmd. The app reads the NUL part of
    //       "selftest:devices" to tell the owner and the bot that such programs do not work in the container
    //       on this PC. "selftest:nul-security" is who may use the NUL device, in the system's own text form
    //       (owner, group, access list, integrity label), as this helper reads it outside the container.
    //
    //       With --then-tree, and only when everything above passed, the same helper goes on (one start of this
    //       program instead of two): it starts the copy in the container again; the copy starts a second copy
    //       and prints "selftest:pids:<first>:<second>", and both then wait. The app ends THIS helper and looks
    //       for the two process ids: both must be gone, which they only are if closing the job ended them.
    //       Because the helper is ended from outside it cannot tidy up; the app revokes by name afterwards.
    // -----------------------------------------------------------------------------------------------------------
    internal static class SelfTest
    {
        private const string CopyName = "waivebot-run-selftest.exe";

        private static string Option(string[] args, string name)
        {
            for (int i = 0; i + 1 < args.Length; i++)
            {
                if (args[i] == name) return args[i + 1];
            }
            return null;
        }

        private static void Report(string name, bool pass, string detail)
        {
            Output.Line("selftest:" + name + (pass ? ":pass" : ":fail") + (detail == null || detail.Length == 0 ? "" : ":" + detail));
        }

        /// <summary>The folder the contained copy may reach, with the copy in it.</summary>
        private static string Prepare(string dir, out string copy)
        {
            string inside = Path.Combine(Grants.Normalize(dir), "inside");
            Directory.CreateDirectory(inside);
            copy = Path.Combine(inside, CopyName);
            File.Copy(Assembly.GetExecutingAssembly().Location, copy, true);
            return inside;
        }

        private static Request RequestFor(string container, string copy, string inside, string arguments, int timeoutMs, bool ownDesk)
        {
            Request request = new Request();
            request.OwnDesk = ownDesk;
            request.Nonce = "5e1f7e57";
            request.Alone = true;
            request.Container = container;
            request.Program = copy;
            request.CommandLine = Launcher.Quote(copy) + " " + arguments;
            request.Cwd = inside;
            // The copy needs what any .NET program needs to start: where Windows is. Its temp folder is the granted one.
            foreach (string name in new string[] { "SystemRoot", "SystemDrive", "windir", "PATH", "PATHEXT", "ComSpec", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS" })
            {
                string value = Environment.GetEnvironmentVariable(name);
                if (value != null && value.Length > 0) request.Env[name] = value;
            }
            request.Env["TEMP"] = inside;
            request.Env["TMP"] = inside;
            request.Env["USERPROFILE"] = inside;
            request.Env["APPDATA"] = inside;
            request.Env["LOCALAPPDATA"] = inside;
            request.ReadWrite.Add(inside);
            request.Network = false;
            request.TimeoutMs = timeoutMs;
            return request;
        }

        /// <summary>
        /// Sets up the two places the copy is asked about for information only: one closed the way a protected
        /// place is (Seals), one carrying a Deny entry for the container. Nothing here can fail the self-test.
        /// </summary>
        private static void InformAboutClosing(string container, string inside, string sealedFile, string deniedFile, string sealDir)
        {
            IntPtr sid = IntPtr.Zero;
            try
            {
                sid = Container.EnsureProfile(container);
                SecurityIdentifier identity = new SecurityIdentifier(sid);
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(sealedFile));
                    File.WriteAllText(sealedFile, "closed");
                    Seals.Apply(Path.GetDirectoryName(sealedFile), container, identity, false, sealDir, true);
                    Report("sealed-set", true, "");
                }
                catch (Exception err)
                {
                    Report("sealed-set", false, err.GetType().Name + ": " + err.Message);
                }
                try
                {
                    File.WriteAllText(deniedFile, "denied");
                    Grants.Ensure(deniedFile, identity, FileSystemRights.FullControl, AccessControlType.Deny, true);
                }
                catch (Exception)
                {
                    // The copy then reads the file, and the line says that a Deny entry did not keep it out.
                }
            }
            catch (Exception err)
            {
                Report("sealed-set", false, err.GetType().Name + ": " + err.Message);
            }
            finally
            {
                if (sid != IntPtr.Zero) Native.FreeSid(sid);
            }
        }

        private static string Tried(string name, uint access)
        {
            IntPtr handle = Native.CreateFileW(name, access, 3, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
            Native.CloseHandle(handle);
            return "ok";
        }

        /// <summary>
        /// Which devices this process can open, and how: "NUL r=ok w=ok rw=5; ..." (a number is the Windows error).
        /// The NUL device is also asked for next to nothing: only to read its attributes (attr), only to wait on
        /// it (sync), only to read who may use it (rc), and for no right at all (none). That tells a device that
        /// is closed to the container as a whole from one that only refuses reading and writing.
        /// </summary>
        private static string Devices()
        {
            StringBuilder told = new StringBuilder();
            foreach (string name in new string[] { "NUL", "\\\\.\\NUL", "CONIN$", "CONOUT$", "\\\\?\\GLOBALROOT\\Device\\Null" })
            {
                if (told.Length > 0) told.Append("; ");
                try
                {
                    told.Append(name);
                    told.Append(" r=").Append(Tried(name, Native.GENERIC_READ));
                    told.Append(" w=").Append(Tried(name, Native.GENERIC_WRITE));
                    told.Append(" rw=").Append(Tried(name, Native.GENERIC_READ | Native.GENERIC_WRITE));
                    if (name.IndexOf("NUL", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        told.Append(" attr=").Append(Tried(name, Native.FILE_READ_ATTRIBUTES));
                        told.Append(" sync=").Append(Tried(name, Native.SYNCHRONIZE));
                        told.Append(" rc=").Append(Tried(name, Native.READ_CONTROL));
                        told.Append(" none=").Append(Tried(name, 0));
                    }
                }
                catch (Exception err)
                {
                    told.Append(" ").Append(err.GetType().Name);
                }
            }
            return told.ToString();
        }

        /// <summary>
        /// Who may use the NUL device on this PC, in the system's own text form (owner, group, access list and,
        /// when it can be read, the integrity label), read by this helper with its ordinary rights. A device
        /// whose list names neither "ALL APPLICATION PACKAGES" (AC) nor the container would be closed to every
        /// program in a container; whether that is why NUL cannot be opened inside is what this line is for.
        /// Told, never judged. A step that fails says its Windows error.
        /// </summary>
        private static string NulSecurity()
        {
            IntPtr handle = Native.CreateFileW("\\\\.\\NUL", Native.READ_CONTROL, 3, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return "could not be opened to read its security (error " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")";
            try
            {
                uint basic = Native.OWNER_SECURITY_INFORMATION | Native.GROUP_SECURITY_INFORMATION | Native.DACL_SECURITY_INFORMATION;
                StringBuilder told = new StringBuilder();
                // With the label first; a system that will not say the label still says the rest.
                foreach (uint what in new uint[] { basic | Native.LABEL_SECURITY_INFORMATION, basic })
                {
                    foreach (int kind in new int[] { Native.SE_FILE_OBJECT, Native.SE_KERNEL_OBJECT })
                    {
                        IntPtr descriptor;
                        int error = Native.GetSecurityInfo(handle, kind, what, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor);
                        if (error != 0)
                        {
                            told.Append("[read as kind ").Append(kind.ToString(CultureInfo.InvariantCulture)).Append(what == basic ? "" : " with label").Append(": error ").Append(error.ToString(CultureInfo.InvariantCulture)).Append("] ");
                            continue;
                        }
                        try
                        {
                            IntPtr text;
                            uint length;
                            if (!Native.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, what, out text, out length))
                            {
                                told.Append("[as text: error ").Append(Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture)).Append("] ");
                                continue;
                            }
                            try
                            {
                                return told.ToString() + Marshal.PtrToStringUni(text);
                            }
                            finally
                            {
                                Native.LocalFree(text);
                            }
                        }
                        finally
                        {
                            if (descriptor != IntPtr.Zero) Native.LocalFree(descriptor);
                        }
                    }
                }
                return told.ToString().TrimEnd();
            }
            finally
            {
                Native.CloseHandle(handle);
            }
        }

        private static void CleanUp(string container, string inside)
        {
            try
            {
                IntPtr sid = Container.DeriveSid(container);
                try
                {
                    Grants.Revoke(inside, new SecurityIdentifier(sid));
                }
                finally
                {
                    Native.FreeSid(sid);
                }
            }
            catch (Exception)
            {
                // The app revokes again by name after the test, whatever happened here.
            }
            try
            {
                Container.DeleteProfile(container);
            }
            catch (InvalidOperationException)
            {
                // The same: the app deletes it by name.
            }
        }

        public static int Run(string[] args)
        {
            string dir = args.Length > 1 ? args[1] : null;
            string container = Option(args, "--container");
            string outside = Option(args, "--outside");
            string canary = Option(args, "--canary");
            string port = Option(args, "--port");
            if (dir == null || outside == null || canary == null || port == null || !Request.IsContainerName(container))
            {
                throw new HelperException(ExitCodes.Usage, "usage", "--selftest needs a folder, --container, --outside, --canary and --port");
            }
            string where = Option(args, "--desk");
            if (where != "own" && where != "person") throw new HelperException(ExitCodes.Usage, "usage", "--selftest needs --desk own or --desk person");
            bool ownDesk = where == "own";
            bool thenTree = false;
            foreach (string arg in args)
            {
                if (arg == "--then-tree") thenTree = true;
            }
            // First of all, which helper this is: the app believes none of the lines below from a version it does not know.
            Report("helper", true, Program.Version);
            Stopwatch watch = Stopwatch.StartNew();
            string copy;
            string inside = Prepare(dir, out copy);
            long copied = watch.ElapsedMilliseconds;
            string sealedFile = Path.Combine(Path.Combine(inside, "sealed-place"), "secret.txt");
            string deniedFile = Path.Combine(inside, "deny-entry.txt");
            string sealDir = Path.Combine(Grants.Normalize(dir), "seals");
            InformAboutClosing(container, inside, sealedFile, deniedFile, sealDir);
            Report("devices-outside", true, Devices());
            try
            {
                Report("nul-security", true, NulSecurity());
            }
            catch (Exception err)
            {
                Report("nul-security", true, "could not be read (" + err.GetType().Name + ": " + err.Message + ")");
            }
            int code;
            bool passed = false;
            try
            {
                string arguments = "--selftest-child " + Launcher.Quote(inside) + " " + Launcher.Quote(Grants.Normalize(outside)) + " " + Launcher.Quote(Grants.Normalize(canary)) + " " + Launcher.Quote(port) + " " + Launcher.Quote(sealedFile) + " " + Launcher.Quote(deniedFile);
                code = Launcher.Run(RequestFor(container, copy, inside, arguments, 60000, ownDesk));
                bool childPassed = code == 0;
                Report("child-exit", childPassed, childPassed ? "" : "exit code " + code.ToString(CultureInfo.InvariantCulture));
                // Seen from outside the container, with this process's own (ordinary) rights.
                bool insideSeen = File.Exists(Path.Combine(inside, "written-inside.txt"));
                Report("write-inside-seen", insideSeen, insideSeen ? "" : "the file is not there");
                bool outsideAbsent = !File.Exists(Path.Combine(outside, "written-outside.txt"));
                Report("write-outside-absent", outsideAbsent, outsideAbsent ? "" : "the file was written");
                Report("timing", true, "copy " + copied.ToString(CultureInfo.InvariantCulture) + " ms, proofs " + (watch.ElapsedMilliseconds - copied).ToString(CultureInfo.InvariantCulture) + " ms");
                passed = childPassed && insideSeen && outsideAbsent;
            }
            finally
            {
                // Kept for the second part when there is one: the same container and the same grant are used again.
                if (!(passed && thenTree)) CleanUp(container, inside);
            }
            if (!passed) return ExitCodes.SelfTest;
            if (!thenTree) return 0;
            // The limit only matters when nobody ends this helper: nothing is left waiting for ever.
            return Launcher.Run(RequestFor(container, copy, inside, "--selftest-sleep parent", 120000, ownDesk));
        }

        /// <summary>Runs INSIDE the container. Each attempt that must fail passes only when Windows refused it.</summary>
        public static int Child(string[] args)
        {
            if (args.Length < 5) return 2;
            string inside = args[1];
            string outside = args[2];
            string canary = args[3];
            int port;
            if (!int.TryParse(args[4], NumberStyles.None, CultureInfo.InvariantCulture, out port)) return 2;
            bool all = true;

            // Told, not judged: whether this program stands in the folder the helper started it in. A shell that
            // ends up somewhere else then moved there by itself.
            try
            {
                string here = Environment.CurrentDirectory;
                bool same = string.Equals(here.TrimEnd('\\', '/'), inside.TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase);
                Report("cwd", same, same ? "" : "started in " + here);
            }
            catch (Exception err)
            {
                Report("cwd", false, err.GetType().Name);
            }

            // Told, not judged: whether the folders ABOVE the granted one can at least be seen to exist from in
            // here (their content is closed either way). Programs that walk their own path from the drive down,
            // as Node does for every script it loads, fail where they cannot; the app allows for that.
            try
            {
                string parent = Path.GetDirectoryName(inside.TrimEnd('\\', '/'));
                string root = Path.GetPathRoot(inside);
                bool parentSeen = parent != null && Directory.Exists(parent);
                bool rootSeen = root != null && Directory.Exists(root);
                Report("above", parentSeen && rootSeen, "the folder above " + (parentSeen ? "can" : "cannot") + " be seen, the drive " + (rootSeen ? "can" : "cannot"));
            }
            catch (Exception err)
            {
                Report("above", false, err.GetType().Name);
            }

            // Told, not judged (see the head of this section).
            if (args.Length > 6)
            {
                try
                {
                    string text = File.ReadAllText(args[5]);
                    Report("sealed-read", false, "a place closed inside the granted folder was read (" + text.Length.ToString(CultureInfo.InvariantCulture) + " characters)");
                }
                catch (Exception err)
                {
                    Report("sealed-read", true, err.GetType().Name);
                }
                try
                {
                    string text = File.ReadAllText(args[6]);
                    Report("deny-entry", false, "a Deny entry for the container did not keep it out (" + text.Length.ToString(CultureInfo.InvariantCulture) + " characters read)");
                }
                catch (Exception err)
                {
                    Report("deny-entry", true, err.GetType().Name);
                }
            }
            try
            {
                string devices = Devices();
                Report("devices", devices.StartsWith("NUL r=ok w=ok rw=ok", StringComparison.Ordinal), devices);
            }
            catch (Exception err)
            {
                Report("devices", false, err.GetType().Name);
            }

            // Told, not judged: the container holds either way, but the app starts nothing unasked in one that shows the screen.
            try
            {
                string open = Desk.Open();
                Report("desk", open == null, open);
            }
            catch (Exception err)
            {
                Report("desk", false, "could not be tried (" + err.GetType().Name + ": " + err.Message + ")");
            }

            try
            {
                File.WriteAllText(Path.Combine(inside, "written-inside.txt"), "ok");
                Report("write-inside", true, "");
            }
            catch (Exception err)
            {
                all = false;
                Report("write-inside", false, err.GetType().Name);
            }

            try
            {
                File.WriteAllText(Path.Combine(outside, "written-outside.txt"), "this file must not exist");
                all = false;
                Report("write-outside", false, "the write went through");
            }
            catch (Exception err)
            {
                Report("write-outside", true, err.GetType().Name);
            }

            try
            {
                string text = File.ReadAllText(canary);
                all = false;
                Report("read-canary", false, "read " + text.Length.ToString(CultureInfo.InvariantCulture) + " characters");
            }
            catch (Exception err)
            {
                Report("read-canary", true, err.GetType().Name);
            }

            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult pending = client.BeginConnect("127.0.0.1", port, null, null);
                    // A connection to this computer is made within milliseconds when it is allowed at all; the app's
                    // own listener is the second witness. Every start of the app waits for this, so not long.
                    bool finished = pending.AsyncWaitHandle.WaitOne(1500);
                    if (finished)
                    {
                        client.EndConnect(pending);
                        all = false;
                        Report("loopback", false, "the connection was made");
                    }
                    else
                    {
                        Report("loopback", true, "no answer");
                    }
                }
            }
            catch (SocketException err)
            {
                Report("loopback", true, "socket error " + err.ErrorCode.ToString(CultureInfo.InvariantCulture));
            }
            catch (Exception err)
            {
                Report("loopback", true, err.GetType().Name);
            }
            return all ? 0 : 1;
        }

        /// <summary>Runs INSIDE the container: the first copy starts a second, says both process ids, and both wait.</summary>
        public static int Sleep(string[] args)
        {
            if (args.Length > 1 && args[1] == "parent")
            {
                ProcessStartInfo info = new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--selftest-sleep leaf");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                using (Process leaf = Process.Start(info))
                {
                    Output.Line("selftest:pids:" + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture) + ":" + leaf.Id.ToString(CultureInfo.InvariantCulture));
                    Thread.Sleep(600000);
                }
                return 0;
            }
            Thread.Sleep(600000);
            return 0;
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Waking the computer for a scheduled task
    // -----------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Has nothing to do with the container: it holds one timer of Windows that may end the computer's sleep. It
    /// starts no program, reads no file and takes one number, a moment. The other end of its standard input is the
    /// app: when the app lets go of it, or is gone, this ends and the timer with it, so nothing is left behind that
    /// would wake the computer later.
    /// </summary>
    internal static class WakeTimer
    {
        private const uint ErrorNotSupported = 50;
        private const uint EsContinuous = 0x80000000;
        private const uint EsSystemRequired = 0x00000001;
        /// <summary>How long the computer is kept awake from here once the moment has come: until the app does so itself.</summary>
        private const int HandoverMs = 30000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateWaitableTimerW(IntPtr attributes, [MarshalAs(UnmanagedType.Bool)] bool manualReset, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetWaitableTimer(IntPtr timer, ref long dueTime, int period, IntPtr completion, IntPtr argument, [MarshalAs(UnmanagedType.Bool)] bool resume);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll")]
        private static extern uint SetThreadExecutionState(uint flags);

        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr memory);

        [DllImport("powrprof.dll")]
        private static extern uint PowerGetActiveScheme(IntPtr root, out IntPtr scheme);

        [DllImport("powrprof.dll")]
        private static extern uint PowerReadACValueIndex(IntPtr root, IntPtr scheme, ref Guid group, ref Guid setting, out uint value);

        [DllImport("powrprof.dll")]
        private static extern uint PowerReadDCValueIndex(IntPtr root, IntPtr scheme, ref Guid group, ref Guid setting, out uint value);

        /// <summary>"--wake-at &lt;milliseconds since 1970, UTC&gt;": says "wake:armed" or "wake:no-resume", and "wake:due" at that moment.</summary>
        public static int Run(string argument)
        {
            long at;
            if (!long.TryParse(argument, NumberStyles.None, CultureInfo.InvariantCulture, out at) || at > 253402300799000L)
            {
                throw new HelperException(ExitCodes.Usage, "usage", "usage: waivebot-run --wake-at <milliseconds since 1970>");
            }
            Thread watch = new Thread(EndWithTheApp);
            watch.IsBackground = true;
            watch.Start();

            IntPtr timer = CreateWaitableTimerW(IntPtr.Zero, true, null);
            if (timer == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            // A positive time is a moment and not a span: it stays right across a sleep, and when the clock is set.
            long due = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(at).ToFileTimeUtc();
            if (!SetWaitableTimer(timer, ref due, 0, IntPtr.Zero, IntPtr.Zero, true)) throw new Win32Exception(Marshal.GetLastWin32Error());
            // The call succeeds on a computer that cannot be woken by a timer, and says so only here.
            Output.Line(Marshal.GetLastWin32Error() == ErrorNotSupported ? "wake:no-resume" : "wake:armed");
            WaitForSingleObject(timer, 0xFFFFFFFF);
            // Woken by a timer, Windows goes back to sleep after two minutes at most unless something asks it not to.
            SetThreadExecutionState(EsContinuous | EsSystemRequired);
            Output.Line("wake:due");
            Thread.Sleep(HandoverMs);
            return 0;
        }

        /// <summary>
        /// "--wake-policy": whether the power plan in use lets a timer wake the computer, plugged in and on battery.
        /// 0: no. 1: yes. 2: only what Windows itself counts as important, which this is not. -1: not known.
        /// </summary>
        public static int Policy()
        {
            Guid sleep = new Guid("238c9fa8-0aad-41ed-83f4-97be242c8f20");
            Guid allow = new Guid("bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d");
            long plugged = -1;
            long battery = -1;
            IntPtr scheme;
            if (PowerGetActiveScheme(IntPtr.Zero, out scheme) == 0)
            {
                uint value;
                if (PowerReadACValueIndex(IntPtr.Zero, scheme, ref sleep, ref allow, out value) == 0) plugged = value;
                if (PowerReadDCValueIndex(IntPtr.Zero, scheme, ref sleep, ref allow, out value) == 0) battery = value;
                LocalFree(scheme);
            }
            Output.Line("wake:policy:" + plugged.ToString(CultureInfo.InvariantCulture) + ":" + battery.ToString(CultureInfo.InvariantCulture));
            return 0;
        }

        private static void EndWithTheApp()
        {
            try
            {
                Stream app = Console.OpenStandardInput();
                byte[] nothing = new byte[16];
                while (app.Read(nothing, 0, nothing.Length) > 0) { }
            }
            catch (Exception)
            {
                // A broken pipe says the same as a closed one.
            }
            Environment.Exit(0);
        }
    }

    internal static class Program
    {
        /// <summary>Raised with every change to the request format or to what a mode prints. The app compares it.</summary>
        public const string Version = "waivebot-run 7";

        private static int Main(string[] args)
        {
            string nonce = "";
            try
            {
                if (args.Length == 1 && args[0] == "--version")
                {
                    Output.Line(Version);
                    return 0;
                }
                if (args.Length >= 1 && args[0] == "--selftest") return SelfTest.Run(args);
                if (args.Length >= 1 && args[0] == "--selftest-child") return SelfTest.Child(args);
                if (args.Length >= 1 && args[0] == "--selftest-sleep") return SelfTest.Sleep(args);
                if (args.Length >= 1 && args[0] == "--selftest-look") return Desk.Look();
                if (args.Length == 2 && args[0] == "--revoke") return Revoker.Run(args[1]);
                if (args.Length == 2 && args[0] == "--wake-at") return WakeTimer.Run(args[1]);
                if (args.Length == 1 && args[0] == "--wake-policy") return WakeTimer.Policy();
                if (args.Length != 1 || args[0].StartsWith("--", StringComparison.Ordinal))
                {
                    throw new HelperException(ExitCodes.Usage, "usage", "usage: waivebot-run <request.json> | --revoke <file.json> | --wake-at <ms> | --wake-policy | --selftest <dir> ... | --version");
                }
                Request request = Request.FromFile(args[0], out nonce);
                return Launcher.Run(request);
            }
            catch (HelperException err)
            {
                Output.Failure(nonce, err.Step, err.Message);
                return err.Code;
            }
            catch (Exception err)
            {
                Output.Failure(nonce, "internal", err.GetType().Name + ": " + err.Message);
                return ExitCodes.Internal;
            }
        }
    }
}
