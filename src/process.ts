import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Environment variables a subprocess may see. Everything else, tokens and API keys included, stays here. */
const PASSED_ENV = new Set(
  [
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "OS",
    "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
    "USER", "USERNAME", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "TIRION_HOME",
  ],
);

/** Never handed to a subprocess, not even when a caller asks. */
const NEVER_PASSED = new Set(["SONAR_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

/** Puts a folder in front of PATH, whatever the variable's spelling: Windows says "Path". */
function putFirstOnPath(env: Record<string, string>, folder: string, windows: boolean): void {
  const keys = Object.keys(env).filter((key) => (windows ? key.toUpperCase() : key) === "PATH");
  const current = env[keys.at(-1) ?? "PATH"];
  // Two spellings of one variable would leave it to Windows which one counts.
  for (const key of keys) delete env[key];
  env.PATH = current ? `${folder}${windows ? ";" : ":"}${current}` : folder;
}

export function subprocessEnv(
  extra: Readonly<Record<string, string>> = {},
  source: NodeJS.ProcessEnv = process.env,
  firstOnPath?: string,
  windows: boolean = process.platform === "win32",
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && PASSED_ENV.has(key.toUpperCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!NEVER_PASSED.has(key.toUpperCase())) env[key] = value;
  }
  if (firstOnPath !== undefined) putFirstOnPath(env, firstOnPath, windows);
  return env;
}

export interface RunOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Written to stdin, which is then closed. */
  readonly input?: string;
  /** Added on top of the allowlisted environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** A folder whose programs win over everything else on PATH. */
  readonly firstOnPath?: string | undefined;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** Set when the command could not be started at all. */
  readonly startError?: string;
}

const LEASH = fileURLToPath(new URL("./leash.ts", import.meta.url));
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
const KILL_GRACE_MS = 15_000;
const DRAIN_GRACE_MS = 5_000;

function collect(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    if (size < MAX_OUTPUT_BYTES) chunks.push(chunk);
    size += chunk.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

function isExitReport(message: unknown): message is { code?: number | null; error?: string } {
  return typeof message === "object" && message !== null && ("code" in message || "error" in message);
}

/**
 * Runs a command from an argument array, never through a shell. On a timeout the whole process tree is
 * stopped, on Windows and Linux alike.
 */
export function runProcess(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const child: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", LEASH, ...argv],
    { cwd: options.cwd, env: subprocessEnv(options.env, process.env, options.firstOnPath), stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true },
  );
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  return new Promise((resolve, reject) => {
    let timedOut = false;
    let code: number | null = null;
    let startError: string | undefined;
    let hardKill: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.connected) child.send("kill");
      hardKill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, options.timeoutMs);

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardKill);
      clearTimeout(drain);
      resolve({
        code: timedOut ? null : code,
        stdout: stdout(),
        stderr: stderr(),
        timedOut,
        durationMs: Date.now() - started,
        ...(startError === undefined ? {} : { startError }),
      });
    };

    child.on("message", (message) => {
      if (!isExitReport(message)) return;
      if (message.error !== undefined) startError = message.error;
      else code = message.code ?? null;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // A stray background process can hold the pipes open after the command ended. Do not wait for it.
    child.on("exit", () => {
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, DRAIN_GRACE_MS);
    });
    child.on("close", finish);
    // A command that exits without reading its input closes the pipe early. Its exit code tells the story.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}
