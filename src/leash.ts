/**
 * Runs one command for unsnooze and takes the whole process tree down when unsnooze asks, or when
 * unsnooze itself dies. Without this, a killed night shift would leave Tirion editing a worktree that
 * the resumed run is already using.
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";

const [command, ...args] = process.argv.slice(2);
if (command === undefined) throw new Error("leash: no command given");

const posix = process.platform !== "win32";
const child = spawn(command, args, { stdio: "inherit", detached: posix, windowsHide: true });

function endTree(): void {
  if (child.pid === undefined) return;
  if (!posix) {
    // By its full path: a program of the same name in a folder on PATH must never run instead.
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const killed = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    // Restricted accounts can be refused taskkill. Stopping the command itself is then the best left.
    if (killed.status !== 0) child.kill("SIGKILL");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

function report(message: object, exitCode: number): void {
  if (!process.connected || process.send === undefined) process.exit(exitCode);
  process.send(message, () => process.exit(exitCode));
}

process.on("disconnect", () => {
  endTree();
  process.exit(1);
});
process.on("message", (message) => {
  if (message === "kill") endTree();
});
child.on("error", (error) => report({ error: error.message }, 127));
child.on("exit", (code, signal) => {
  if (posix) endTree();
  report({ code, signal }, code ?? 1);
});
