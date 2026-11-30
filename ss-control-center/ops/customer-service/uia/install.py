#!/usr/bin/env python3
"""Install only the checked-in reader and its on-demand task through guarded WinRM."""
import base64
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cs_screen_worker import SCRIPTS, run, winrm_session
from cs_uia_reader import TASK, UIA_DIR, READER, LAUNCHER, _guarded_ps, file_digest

CHUNK_SIZE = 768


def install():
    digest = file_digest(READER)
    launcher_digest = file_digest(LAUNCHER)
    run(['python3', SCRIPTS/'ss_direct_preflight.py'])
    session = winrm_session()
    # Restrict the empty directory before uploading any bytes.
    _guarded_ps(session, f"""
if ((Test-Path -LiteralPath $dir) -or (Get-ScheduledTask -TaskPath '\\' -TaskName '{TASK}' -ErrorAction SilentlyContinue)) {{
    throw 'Reader task or directory already exists'
}}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
New-Item -ItemType Directory -Path $dir | Out-Null
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($identity.User)
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $identity.User,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
Set-Acl -LiteralPath $dir -AclObject $acl
""")
    for name in (READER, LAUNCHER):
        content = (UIA_DIR / name).read_bytes()
        for offset in range(0, len(content), CHUNK_SIZE):
            chunk = base64.b64encode(content[offset:offset+CHUNK_SIZE]).decode('ascii')
            _guarded_ps(session, f"""
$p=Join-Path $dir '{name}'
$bytes=[Convert]::FromBase64String('{chunk}')
$stream=[IO.File]::Open($p,[IO.FileMode]::Append)
try {{ $stream.Write($bytes,0,$bytes.Length) }} finally {{ $stream.Dispose() }}
""")
    installed = _guarded_ps(session, f"""
$script=Join-Path $dir '{READER}'
$launcher=Join-Path $dir '{LAUNCHER}'
$digest=(Get-FileHash -Algorithm SHA256 -LiteralPath $script).Hash
$launcherDigest=(Get-FileHash -Algorithm SHA256 -LiteralPath $launcher).Hash
if ($digest -cne '{digest}' -or $launcherDigest -cne '{launcher_digest}') {{ throw 'Reader checksum mismatch' }}
$token=$null;$issues=$null
[void][System.Management.Automation.Language.Parser]::ParseFile($script,[ref]$token,[ref]$issues)
if ($issues.Count) {{ throw 'Reader PowerShell parse error' }}
$who=[Security.Principal.WindowsIdentity]::GetCurrent()
$acl=Get-Acl -LiteralPath $dir
$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference -ne $who.User -or $rules[0].FileSystemRights -ne 'FullControl') {{
    throw 'Reader ACL verification failed'
}}
$principal=New-ScheduledTaskPrincipal -UserId $who.Name -LogonType Interactive
$action=New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\wscript.exe') -Argument (
    '"'+$launcher+'" //B //NoLogo')
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskPath '\\' -TaskName '{TASK}' -Principal $principal -Action $action -Settings $settings -Description ('SSCC UIA SHA256 '+$digest+' launcher '+$launcherDigest) | Out-Null
$t=Get-ScheduledTask -TaskPath '\\' -TaskName '{TASK}'
if ($t.State -ne 'Ready' -or @($t.Actions).Count -ne 1 -or $t.Principal.LogonType -ne 'Interactive' -or
    @($t.Triggers | Where-Object {{ $_ }}).Count -or $t.Settings.ExecutionTimeLimit -ne 'PT2M') {{
    throw 'Reader scheduled task verification failed'
}}
$digest+' '+$launcherDigest
""")
    if installed != digest + ' ' + launcher_digest:
        raise ValueError('UIA install did not confirm checksum')
    print('UIA task, ACL, parser and Windows SHA-256 verified ' + installed)


if __name__ == '__main__':
    try:
        install()
    except Exception as error:
        print(str(error) if isinstance(error, ValueError) else type(error).__name__, file=sys.stderr)
        sys.exit(1)
