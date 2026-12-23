import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Role = "Clerk" | "Listener" | "Triage" | "Fixer" | "Doorman" | "Morning caller" | "Night shift";

/** Logs and reports are committed, so the home folder and the user name in it become "~". */
export function hideHome(text: string, home: string = homedir()): string {
  const forms = [home, home.replaceAll("\\", "/"), home.replaceAll("\\", "\\\\")];
  return forms.reduce((result, form) => result.replaceAll(form, "~"), text);
}

/** Local time with its offset, so the log reads naturally and is never ambiguous. */
export function localTimestamp(now: Date): string {
  const offset = -now.getTimezoneOffset();
  const pad = (value: number): string => String(Math.floor(value)).padStart(2, "0");
  const local = new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? "-" : "+"}${pad(Math.abs(offset) / 60)}:${pad(Math.abs(offset) % 60)}`;
}

/** Appends readable lines to runs/<run-id>/night-shift.log and echoes them to the terminal. */
export class NightLog {
  readonly path: string;
  readonly #echo: (line: string) => void;

  constructor(runDir: string, echo: (line: string) => void = (line) => console.log(line)) {
    mkdirSync(runDir, { recursive: true });
    this.path = join(runDir, "night-shift.log");
    this.#echo = echo;
  }

  say(role: Role, message: string): void {
    this.#write(`${role}: ${message}`);
  }

  handoff(from: Role, to: Role, message: string): void {
    this.#write(`${from} -> ${to}: ${message}`);
    const record = { at: new Date().toISOString(), from, to, message: hideHome(message) };
    appendFileSync(join(dirname(this.path), "handoffs.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  }

  #write(text: string): void {
    // One entry is one line, whatever a tool printed.
    const parts = hideHome(text).split(/[\r\n]/).map((part) => part.trim()).filter((part) => part !== "");
    const line = `${localTimestamp(new Date())}  ${parts.join(" | ")}`;
    appendFileSync(this.path, `${line}\n`, "utf8");
    this.#echo(line);
  }
}
