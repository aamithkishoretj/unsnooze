import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { homedir } from "node:os";

export class AlreadyRunningError extends Error {
  override readonly name = "AlreadyRunningError";
  constructor() {
    super("another unsnooze is already running");
  }
}

export interface Lock {
  release(): Promise<void>;
}

function lockAddress(name: string): string {
  const id = `unsnooze-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
  // The operating system drops both kinds when the process dies, so a crash never leaves a stale lock.
  return process.platform === "win32" ? `\\\\.\\pipe\\${id}` : `\0${id}`;
}

/** Takes the one-instance lock, or throws AlreadyRunningError. */
export function takeLock(name: string = homedir()): Promise<Lock> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      // Windows answers EACCES when the pipe belongs to a process with other rights.
      reject(error.code === "EADDRINUSE" || error.code === "EACCES" ? new AlreadyRunningError() : error);
    });
    server.listen(lockAddress(name), () => {
      server.unref();
      resolve({ release: () => new Promise((done) => server.close(() => done())) });
    });
  });
}
