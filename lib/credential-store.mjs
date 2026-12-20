// 谱面查看器上传令牌的系统凭据库封装。
//
// 令牌只存系统凭据库（macOS 登录钥匙串 / Windows 凭据管理器 / Linux libsecret），
// 代码里不写文件、不进 URL、不进日志或导出产物。写入后读取时只把令牌交给上传模块放在
// Authorization 请求头里。
//
// 对外接口（同步，内部 spawnSync 调系统命令行）：
//   store.get()        → 已保存的令牌字符串；没保存返回 null
//   store.set(token)   → 校验并保存（覆盖旧值）
//   store.clear()      → 删除（本来没有也不报错）
//   store.describe()   → 给人看的后端名字
import { spawnSync } from 'node:child_process';

export const UPLOAD_HOST = 'ub.thregren.world';
export const CREDENTIAL_SERVICE = 'world.thregren.yyj.upload';
export const CREDENTIAL_ACCOUNT = UPLOAD_HOST;

// 令牌必须是单行可见 ASCII（Bearer 头里直接放；含换行/空格会被 HTTP 头校验拒绝或截断）
export function validateToken(token) {
  const t = String(token == null ? '' : token).replace(/^\uFEFF/, '').trim();
  if (!t) throw new Error('上传令牌为空');
  if (t.length > 4096) throw new Error('上传令牌太长（超过 4096 字符）');
  if (!/^[\x21-\x7e]+$/.test(t)) throw new Error('上传令牌格式不对：应为一行可见 ASCII 字符，不含空格或换行');
  return t;
}

function firstLine(s) {
  return String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
}

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeoutMs || 30000,
    windowsHide: true,
    env: opts.env || process.env,
    input: opts.input,
    // 有 input 时必须建 stdin 管道，否则 spawnSync 的 input 不生效
    stdio: [opts.input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  return {
    status: r.status,
    stdout: r.stdout == null ? '' : String(r.stdout),
    stderr: r.stderr == null ? '' : String(r.stderr),
    error: r.error || null,
  };
}

function runError(r) {
  if (r && r.error && r.error.code === 'ETIMEDOUT') return '系统凭据命令超时';
  if (r && r.error && r.error.code === 'ENOENT') return '找不到系统凭据命令';
  return firstLine(r && r.stderr) || (r && r.error && r.error.message) || '系统凭据命令执行失败';
}

// ---------------------------------------------------------------- macOS 钥匙串
function macStore(run) {
  const base = ['-a', CREDENTIAL_ACCOUNT, '-s', CREDENTIAL_SERVICE];
  const isMissing = (r) => r.status === 44 || /could not be found|The specified item could not be found|SecKeychainSearchCopyNext/i.test(r.stderr || '');
  return {
    describe: () => 'macOS 登录钥匙串',
    get() {
      const r = run('/usr/bin/security', ['find-generic-password', ...base, '-w']);
      if (r.status === 0) return String(r.stdout || '').replace(/\r?\n$/, '');
      if (isMissing(r)) return null;
      throw new Error('读取系统钥匙串失败：' + runError(r));
    },
    set(token) {
      const r = run('/usr/bin/security', ['add-generic-password', '-U', ...base, '-w', token]);
      if (r.status !== 0) throw new Error('写入系统钥匙串失败：' + runError(r));
    },
    clear() {
      const r = run('/usr/bin/security', ['delete-generic-password', ...base]);
      if (r.status !== 0 && !isMissing(r)) throw new Error('清理系统钥匙串失败：' + runError(r));
    },
  };
}

// ---------------------------------------------------------------- Windows 凭据管理器
// 用 PowerShell 里的 P/Invoke 调 advapi32 的 CredWriteW/CredReadW/CredDeleteW（Windows 通用凭据）。
// 令牌通过 stdin 传给 PowerShell，不出现在命令行参数里；操作名/目标名走环境变量。
const PS_CRED_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class YyjCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags;
    public int Type;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
    [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
    [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWriteW(ref CREDENTIAL userCredential, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);
  public static bool Save(string target, string user, string secret) {
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1;
    c.TargetName = target;
    c.UserName = user;
    c.CredentialBlobSize = secret.Length * 2;
    c.CredentialBlob = Marshal.StringToCoTaskMemUni(secret);
    c.Persist = 2;
    try { return CredWriteW(ref c, 0); } finally { Marshal.FreeCoTaskMem(c.CredentialBlob); }
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize <= 0) return "";
      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
  public static bool Delete(string target) {
    return CredDeleteW(target, 1, 0);
  }
}
"@
$op = $env:YYJ_CRED_OP
$target = $env:YYJ_CRED_TARGET
$account = $env:YYJ_CRED_ACCOUNT
if ($op -eq 'set') {
  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  $secret = [Console]::In.ReadToEnd().TrimEnd([char]13, [char]10)
  if (-not [YyjCred]::Save($target, $account, $secret)) { [Console]::Error.WriteLine('CredWriteW failed'); exit 1 }
  exit 0
}
if ($op -eq 'get') {
  $v = [YyjCred]::Read($target)
  if ($null -eq $v) { exit 3 }
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::Out.Write($v)
  exit 0
}
if ($op -eq 'clear') {
  [void][YyjCred]::Delete($target)
  exit 0
}
[Console]::Error.WriteLine('unknown credential action')
exit 1
`;
const PS_CRED_ENCODED = Buffer.from(PS_CRED_SCRIPT, 'utf16le').toString('base64');

function winStore(run, baseEnv = process.env) {
  const invoke = (op, input) => run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', PS_CRED_ENCODED,
  ], {
    input,
    env: Object.assign({}, baseEnv, {
      YYJ_CRED_OP: op,
      YYJ_CRED_TARGET: CREDENTIAL_SERVICE,
      YYJ_CRED_ACCOUNT: CREDENTIAL_ACCOUNT,
    }),
    timeoutMs: 30000,
  });
  return {
    describe: () => 'Windows 凭据管理器',
    get() {
      const r = invoke('get');
      if (r.status === 3) return null;
      if (r.status !== 0) throw new Error('读取 Windows 凭据管理器失败：' + runError(r));
      return String(r.stdout || '').replace(/\r?\n$/, '');
    },
    set(token) {
      const r = invoke('set', token);
      if (r.status !== 0) throw new Error('写入 Windows 凭据管理器失败：' + runError(r));
    },
    clear() {
      const r = invoke('clear');
      if (r.status !== 0) throw new Error('清理 Windows 凭据管理器失败：' + runError(r));
    },
  };
}

// ---------------------------------------------------------------- Linux libsecret
function secretToolStore(run) {
  const attr = ['service', CREDENTIAL_SERVICE, 'account', CREDENTIAL_ACCOUNT];
  const missingTool = (r) => !!(r && r.error && r.error.code === 'ENOENT');
  const toolMissing = () => '没有找到 secret-tool，请安装 libsecret（如 apt install libsecret-tools / dnf install libsecret）';
  return {
    describe: () => 'Linux libsecret（secret-tool）',
    get() {
      const r = run('secret-tool', ['lookup', ...attr]);
      if (missingTool(r)) throw new Error(toolMissing());
      if (r.status === 0) return String(r.stdout || '').replace(/\r?\n$/, '');
      if (r.status === 1) return null;       // secret-tool lookup 没找到返回 1 且无输出
      throw new Error('读取 libsecret 失败：' + runError(r));
    },
    set(token) {
      const r = run('secret-tool', ['store', '--label=YYJ Upload Token', ...attr], { input: token });
      if (missingTool(r)) throw new Error(toolMissing());
      if (r.status !== 0) throw new Error('写入 libsecret 失败：' + runError(r));
    },
    clear() {
      const r = run('secret-tool', ['clear', ...attr]);
      if (missingTool(r)) throw new Error(toolMissing());
    },
  };
}

export function createCredentialStore({ platform = process.platform, run = defaultRun, env = process.env } = {}) {
  const backend = platform === 'darwin' ? macStore(run)
    : platform === 'win32' ? winStore(run, env)
      : secretToolStore(run);
  return {
    platform,
    describe: backend.describe,
    get() {
      const t = backend.get();
      return t == null ? null : t;
    },
    set(token) {
      backend.set(validateToken(token));
    },
    clear() {
      backend.clear();
    },
  };
}

// 默认单例（供 CLI / 上传模块直接使用）
export const credentialStore = createCredentialStore();
