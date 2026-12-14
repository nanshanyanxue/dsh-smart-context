// SPDX-License-Identifier: MIT
// Windows x64, .NET Framework. Read the same registry views as the original
// 64-bit PowerShell scan. Never execute a registry value or accept a path.
using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Text;
using System.Globalization;

internal static class WindowsUninstallScan
{
    const string Uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    const string Uninstall32 = @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall";

    // Match the legacy Windows PowerShell [string] conversion. An unrelated
    // application can store numeric or multi-string display metadata.
    static string Read(RegistryKey key, string name)
    {
        object value = key.GetValue(name);
        if (value == null) return "";
        if (value is string[]) return string.Join(" ", (string[])value);
        if (value is byte[]) return string.Join(" ", (byte[])value);
        return Convert.ToString(value, CultureInfo.InvariantCulture);
    }

    // Only four fixed string fields. Escape every JSON control character and
    // delimiter without loading a web framework in each short-lived process.
    static void Quoted(StringBuilder output, string value)
    {
        output.Append('"');
        foreach (char c in value)
        {
            if (c == '"' || c == '\\' || c < 32)
                output.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else output.Append(c);
        }
        output.Append('"');
    }

    static void Scan(RegistryKey hive, string path, StringBuilder rows)
    {
        using (RegistryKey root = hive.OpenSubKey(path, false))
        {
            if (root == null) return;
            var pending = new Stack<string>(root.GetSubKeyNames());
            while (pending.Count > 0)
            {
                string name = pending.Pop();
                using (RegistryKey key = root.OpenSubKey(name, false))
                {
                    if (key == null) throw new InvalidOperationException();
                    foreach (string child in key.GetSubKeyNames()) pending.Push(name + "\\" + child);
                    string display = Read(key, "DisplayName");
                    if (display.IndexOf("WorkBuddy", StringComparison.Ordinal) < 0) continue;
                    if (rows.Length != 0) rows.Append(',');
                    Quoted(rows.Append("{\"displayName\":"), display);
                    Quoted(rows.Append(",\"displayIcon\":"), Read(key, "DisplayIcon"));
                    Quoted(rows.Append(",\"installLocation\":"), Read(key, "InstallLocation"));
                    Quoted(rows.Append(",\"uninstallString\":"), Read(key, "UninstallString"));
                    rows.Append('}');
                    if (rows.Length > 1048576) throw new InvalidOperationException();
                }
            }
        }
    }

    static int Main(string[] args)
    {
        if (args.Length != 0 || !Environment.Is64BitProcess) return 2;
        try
        {
            var rows = new StringBuilder();
            Scan(Registry.CurrentUser, Uninstall, rows);
            Scan(Registry.LocalMachine, Uninstall, rows);
            Scan(Registry.LocalMachine, Uninstall32, rows);
            string json = "{\"checked\":3,\"rows\":[" + rows + "]}";
            if (Encoding.UTF8.GetByteCount(json) > 1048574) return 1;
            Console.OutputEncoding = new UTF8Encoding(false, true);
            Console.WriteLine(json);
            return 0;
        }
        catch { return 1; }
    }
}
