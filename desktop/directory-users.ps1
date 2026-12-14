param([Parameter(Mandatory)][string]$DataRoot)

# Best-effort diagnostics only. Query the two common working directories,
# without scanning the user's files or reading process command lines.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class DirectoryUsers {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationFile(SafeFileHandle file, IntPtr[] status,
        [Out] IntPtr[] buffer, int length, int infoClass);

    public static IEnumerable<int> Pids(string path) {
        // FILE_READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING,
        // FILE_FLAG_BACKUP_SEMANTICS (directory) | FILE_FLAG_OPEN_REPARSE_POINT.
        using (var dir = CreateFile(path, 128, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (dir.IsInvalid) yield break;
            var result = new IntPtr[512];
            // FileProcessIdsUsingFileInformation: count, then aligned PID array.
            if (NtQueryInformationFile(dir, new IntPtr[2], result,
                    result.Length * IntPtr.Size, 47) != 0) yield break;
            int count = unchecked((int)result[0].ToInt64());
            for (int i = 1; i <= count && i < result.Length; i++)
                yield return result[i].ToInt32();
        }
    }
}
'@

$ids = @(
    [DirectoryUsers]::Pids($DataRoot)
    [DirectoryUsers]::Pids((Join-Path $DataRoot 'workspace'))
)
foreach ($id in ($ids | Sort-Object -Unique)) {
    if ($id -eq $PID) { continue }
    $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($proc) { '{0} (PID {1})' -f $proc.ProcessName, $id }
}
