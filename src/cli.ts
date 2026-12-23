import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeFileAtomic } from "./atomic-file.ts";
import { Checks } from "./checks.ts";
import { loadConfig, parseConfig, type Config } from "./config.ts";
import { GhCli } from "./github.ts";
import { AlreadyRunningError, takeLock } from "./lock.ts";
import { NightLog } from "./log.ts";
import { writeMorningReport } from "./morning.ts";
import { Night, type Tools } from "./night.ts";
import { runProcess } from "./process.ts";
import { createSampleOrigin, SAMPLE_REPO, sampleConfig, sampleGitHub, sampleSonar } from "./sample.ts";
import { PublicSonar } from "./sonar.ts";
import { newRun, RunStore } from "./state.ts";
import { runTirion } from "./tirion.ts";
import { Crew, workTheNight } from "./workflow.ts";
import { WorktreePool } from "./worktrees.ts";

const USAGE = `unsnooze: an overnight crew for suppressed warnings

  node src/cli.ts run      start a night, or resume the one that stopped
  node src/cli.ts follow-up  go back to the crew's newest open pull requests and answer SonarQube
  node src/cli.ts sample   try the whole crew on a tiny local repo with the real Tirion; nothing is pushed
  node src/cli.ts report   write the morning report of the newest run again

Options
  --config <file>      a file in this folder or below it; default: unsnooze.config.json
  --hours <number>     how long a new run may take
  --only <owner/repo>  work on this target only
  --max-alarms <n>     try only this many alarms per target, for a rehearsal
  --new                start a new run even if the last one never finished
  --run <run-id>       which run to report on
`;

const MAX_RESTARTS = 5;
const RESTART_PAUSE_MS = 10_000;
const FOLLOW_UP_HOURS = 2;
const SELF = fileURLToPath(import.meta.url);

function toolsFor(config: Config, sampleOrigin: string | undefined): Tools {
  const pools = new Map<string, WorktreePool>();
  const pool: Tools["pool"] = (target) => {
    const known = pools.get(target.repo) ?? new WorktreePool(config.workDir, target, sampleOrigin);
    pools.set(target.repo, known);
    return known;
  };
  return {
    tirion: (request) => runTirion(request),
    github: sampleOrigin === undefined ? new GhCli() : sampleGitHub(),
    sonar: sampleOrigin === undefined ? new PublicSonar() : sampleSonar,
    pool,
    checks: (target, slot) => new Checks(target, pool(target).path(slot), join(pool(target).dir, `scratch-${slot}`)),
    now: () => Date.now(),
    sleep: async (ms) => {
      await sleep(ms);
    },
  };
}

/**
 * Waits for the supervisor to name the run folder. It is not a command-line argument, so nobody can
 * point the worker at another folder, or start it without the lock its supervisor holds.
 */
async function assignedRunDir(): Promise<string> {
  if (process.send === undefined) throw new Error("work is started by unsnooze itself; use run");
  const [runDir] = (await once(process, "message")) as unknown[];
  if (typeof runDir !== "string") throw new Error("the supervisor named no run");
  return runDir;
}

/** Works one run to its end. Runs in its own process so a crash leaves the supervisor standing. */
async function work(): Promise<void> {
  // Without its supervisor nobody holds the lock, so the worker must not go on.
  process.on("disconnect", () => process.exit(1));
  const assigned = await assignedRunDir();
  const store = RunStore.open(dirname(assigned), basename(assigned));
  const runDir = store.dir;
  const config = parseConfig(readFileSync(join(runDir, "config.json"), "utf8"), runDir);
  const log = new NightLog(runDir);
  const isSample = config.targets.every((target) => target.repo === SAMPLE_REPO);
  const origin = isSample ? await createSampleOrigin(dirname(config.workDir)) : undefined;
  const night = new Night(config, store, log, toolsFor(config, origin));
  if (store.state.targets.some((target) => target.status !== "waiting") || store.state.step !== null) night.noteResume();
  else log.say("Night shift", `run ${store.state.runId} starts, until ${new Date(store.state.deadlineAt).toLocaleString()}`);
  const report = (): Promise<string> => {
    store.state.finishedAt = new Date().toISOString();
    // The report first: if it cannot be written, the run is not over.
    const path = writeMorningReport(store);
    store.save();
    log.say("Morning caller", `wake-up call written: ${path}`);
    return Promise.resolve(path);
  };
  await workTheNight(night, new Crew(night, runDir, report));
}

function startWorker(runDir: string): Promise<number> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SELF, "work"], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.once("error", reject);
    child.once("exit", (code) => done(code ?? 1));
    // A worker that is already gone cannot be told. Its exit code says enough.
    child.send(runDir, () => undefined);
  });
}

async function supervise(runDir: string): Promise<number> {
  let stopped = false;
  // Ctrl+C reaches the worker too. The supervisor only has to not start it again.
  process.on("SIGINT", () => (stopped = true));
  process.on("SIGTERM", () => (stopped = true));
  const log = new NightLog(runDir);
  for (let restarts = 0; ; restarts += 1) {
    const code = await startWorker(runDir);
    if (code === 0) return 0;
    if (stopped) {
      log.say("Night shift", "stopped by hand; start unsnooze again to resume");
      return 130;
    }
    log.say("Night shift", `the worker stopped with exit code ${code}`);
    if (restarts >= MAX_RESTARTS) {
      const store = RunStore.open(dirname(runDir), basename(runDir));
      log.say("Night shift", `gave up after ${MAX_RESTARTS} restarts; report: ${writeMorningReport(store)}`);
      return 1;
    }
    await sleep(RESTART_PAUSE_MS);
  }
}

/** Finds out now, not at 04:00, that a program is missing or signed out. */
async function preflight(config: Config, isSample: boolean): Promise<string[]> {
  const programs = [
    ["git", "config", "user.name"],
    ["git", "config", "user.email"],
    ["tirion", "--version"],
    ...(isSample ? [] : [["gh", "auth", "status"]]),
  ];
  const problems: string[] = [];
  for (const argv of programs) {
    const result = await runProcess(argv, { cwd: process.cwd(), timeoutMs: 60_000 });
    if (result.code !== 0) problems.push(`${argv.join(" ")}: ${result.startError ?? (result.stderr.trim() || "failed")}`);
  }
  for (const { repo, node } of config.targets) {
    if (node !== undefined && !existsSync(node)) problems.push(`${repo} needs Node.js at ${node}, which does not exist`);
  }
  return problems;
}

async function run(config: Config, startNew: boolean, followUp = false): Promise<number> {
  // One lock for everything this user runs, the sample included.
  const lock = await takeLock();
  try {
    const unfinished = startNew ? undefined : RunStore.unfinished(config.runsDir);
    if (unfinished !== undefined && (unfinished.state.followUp === true) !== followUp) {
      const command = followUp ? "run" : "follow-up";
      console.error(`Not started: run ${unfinished.state.runId} never finished. Resume it with "${command}", or add --new to leave it behind.`);
      return 2;
    }
    if (unfinished !== undefined) return await supervise(unfinished.dir);
    const problems = await preflight(config, config.targets.every((target) => target.repo === SAMPLE_REPO));
    if (problems.length > 0) {
      console.error(`Not started:\n- ${problems.join("\n- ")}`);
      return 2;
    }
    const state = newRun(config.targets.map((target) => target.repo), new Date(), config.hours);
    if (followUp) state.followUp = true;
    // Saved before the state, so a run that exists always has its config.
    writeFileAtomic(join(config.runsDir, state.runId, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
    return await supervise(RunStore.create(config.runsDir, state).dir);
  } finally {
    await lock.release();
  }
}

function withOptions(config: Config, options: { hours?: string; only?: string; "max-alarms"?: string }): Config {
  const changed = {
    ...config,
    ...(options.hours === undefined ? {} : { hours: Number(options.hours) }),
    ...(options["max-alarms"] === undefined ? {} : { maxAlarms: Number(options["max-alarms"]) }),
    ...(options.only === undefined ? {} : { targets: config.targets.filter((target) => target.repo === options.only) }),
  };
  return parseConfig(JSON.stringify(changed), process.cwd());
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string", default: process.env.UNSNOOZE_CONFIG ?? "unsnooze.config.json" },
      hours: { type: "string" },
      only: { type: "string" },
      "max-alarms": { type: "string" },
      new: { type: "boolean", default: false },
      run: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command] = positionals;
  if (command === "work") {
    await work();
    return 0;
  }
  if (values.help || command === undefined) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const config = withOptions(loadConfig(values.config), values);
  switch (command) {
    case "run":
      return run(config, values.new);
    case "follow-up":
      return run({ ...config, stayOnDuty: false, hours: values.hours === undefined ? FOLLOW_UP_HOURS : config.hours }, values.new, true);
    case "sample":
      return run(sampleConfig(config), values.new);
    case "report": {
      const id = values.run ?? RunStore.list(config.runsDir)[0];
      if (id === undefined) throw new Error("there is no run to report on yet");
      console.log(writeMorningReport(RunStore.open(config.runsDir, id)));
      return 0;
    }
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof AlreadyRunningError || !(error instanceof Error) ? String(error) : (error.stack ?? error.message));
  process.exitCode = 1;
}
// The worker's channel to its supervisor would keep it alive. Exiting keeps the code set above.
if (process.connected) process.exit();
