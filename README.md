# unsnooze

An overnight crew for suppressed warnings.

Every `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `NOSONAR` and skipped test is an alarm somebody snoozed. At night, unsnooze wakes them one at a time in a git worktree and runs the repo's own checks:

- **Nothing complains:** the suppression goes.
- **Something complains:** a triage agent decides whether to fix the real problem or leave the alarm snoozed.

Accepted changes become one draft pull request per repo. unsnooze reads the SonarQube quality gate, takes the pull request out of draft when the gate passes, and stops there. It has no merge command: a person merges.

## The crew

The roles are steps in an [Omega](https://github.com/future-agi/omega) workflow. Every handoff is logged, for example `Listener -> Triage: alarm 37 of 126 is ringing`.

| Role | Job | Model |
|---|---|---|
| Clerk | Scans the repo and numbers the alarms | None |
| Listener | Removes one suppression as a trial and runs the check that would notice | None |
| Triage | Decides fix or leave, from the code, the complaint and the file's open SonarQube issues | Tirion, read-only |
| Fixer | Makes every change that is committed | Tirion, without a shell |
| Doorman | Accepts or rejects the diff | None |
| Morning caller | Writes the report from saved state | None |

The doorman rejects a change that adds a suppression, silences the type checker another way, weakens or deletes a test, touches unrelated files, configuration or CI, or fails the checks. A fix that changes what the code does also needs a test that fails on the old code. Removals are compared character by character with what was expected.

## Setup

You need Node.js 22.18 or newer, git with a name and email set, the [GitHub CLI](https://cli.github.com) and [Tirion](https://www.tirioncode.com), on Windows or Linux.

1. Install: `npm ci --ignore-scripts`
2. Sign in: `gh auth login`, `gh auth setup-git`, and Tirion with your Claude plan.
3. Turn off extra usage in your Claude account. unsnooze treats any response billed past the plan as a limit, but it only learns about it after the response.
4. Fork each target, import it in SonarQube Cloud with Automatic Analysis on, and let the first analysis finish.
5. List the targets in `unsnooze.config.json`. Another file given with `--config` must be in the folder you start unsnooze from, or below it. Commands are argument arrays, and `node` in a target points to another Node.js when it needs one. That Node.js then comes first on PATH for the target's install and checks.
6. Get Node.js 26 for Uptime Kuma, which needs 26.2 or newer. It is not in this repo, so a fresh clone has to download it. To skip this step, leave Uptime Kuma out with `--only aamithkishoretj/excalidraw`.

   Windows, in PowerShell from the repo's folder:

   ```powershell
   New-Item -ItemType Directory work\node-26
   curl.exe -fL -o work\node-26.zip https://nodejs.org/dist/v26.15.1/node-v26.15.1-win-x64.zip
   tar.exe -xf work\node-26.zip -C work\node-26 --strip-components 1
   work\node-26\node.exe --version
   ```

   Linux on x64:

   ```sh
   mkdir -p work/node-26
   curl -fL -o work/node-26.tar.xz https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.xz
   tar -xf work/node-26.tar.xz -C work/node-26 --strip-components 1
   work/node-26/bin/node --version
   ```

   The last command should print `v26.15.1`. On Linux, also change `node` in the Uptime Kuma entry of `unsnooze.config.json` to `work/node-26/bin/node`. The checksums are in [SHASUMS256.txt](https://nodejs.org/dist/v26.15.1/SHASUMS256.txt).

The only account unsnooze may push to is fixed in `src/owner-guard.ts`. Change it there to use your own.

## Running it

```sh
# The real Tirion on a tiny local repo. Nothing is pushed.
node src/cli.ts sample

# A rehearsal that opens a real draft pull request.
node src/cli.ts run --only aamithkishoretj/excalidraw --max-alarms 4 --hours 1

# A full night.
node src/cli.ts run

# Go back to the crew's newest open pull requests and answer SonarQube.
node src/cli.ts follow-up

# Write the newest run's report again.
node src/cli.ts report
```

`npm run unsnooze` does the same and also reads `.env`. Keep the computer awake and plugged in, and start unsnooze in your own terminal, not inside an agent's session.

When every alarm has its answer before the hours are over, the crew stays on duty. Every 15 minutes it reads SonarQube on its pull requests, sends new issues on lines it changed through triage, fixer and doorman, and retries Tirion calls that failed. Each round is logged, also when it finds nothing. Set `stayOnDuty` to `false` in the config to go home early.

SonarQube may only answer after a night is over. `follow-up` finds the crew's newest open pull request on each fork and sends new issues, and repeated code that fails the gate, through triage, fixer and doorman. It pushes to the same branch and waits up to 15 minutes for SonarQube to read that commit, for at most three rounds. When the gate passes, the pull request leaves draft. Otherwise it stays a draft and the report names the failing conditions. The crew may put a suppression back only where it removed that suppression itself, character for character, and the report says why. A follow-up takes at most two hours unless `--hours` says otherwise.

Each run has a folder, `runs/<run-id>/`:

| File | What it holds |
|---|---|
| `night-shift.log` | Every step with its time |
| `handoffs.jsonl` | Every handoff between roles |
| `state.json` | The saved progress |
| `morning-report.html`, `morning-report.md` | The wake-up call |

The log, handoffs and `morning-report.md` of real runs are meant to be committed. Git ignores `state.json`, sample runs and `morning-report.html`, because every HTML report repeats the same page styling. The one exception is the 6-hour run's page, linked below.

## Runs so far

| Run | What it was | Result |
|---|---|---|
| [20261223-014917](runs/20261223-014917/morning-report.md) | **A rehearsal, not a full night:** 22 minutes, limited to 6 of Excalidraw's 126 alarms, with the process killed once on purpose | 2 suppressions replaced by proper types, 4 left snoozed, no bugs fixed |
| [20261223-034221](runs/20261223-034221/morning-report.md) | **The 6-hour unattended run:** 6 h 10 min on both forks, started by a timer at 03:42 | 174 alarms: 31 switched off, 1 bug fixed, 15 replaced by proper types, 127 left snoozed. The doorman turned away 20 attempts |
| [20261223-175354](runs/20261223-175354/morning-report.md) | **A follow-up, not part of the 6-hour run:** 28 minutes on that run's two pull requests, started by hand later the same day | 2 SonarQube issues fixed, 1 left for a person. Excalidraw's gate went from failed to passed; Uptime Kuma's still fails |

The 6-hour run's files are committed exactly as it wrote them: [log](runs/20261223-034221/night-shift.log), [handoffs](runs/20261223-034221/handoffs.jsonl), and the report as [Markdown](runs/20261223-034221/morning-report.md) and [HTML](runs/20261223-034221/morning-report.html). What to know when reading them:

- **SonarQube had not analyzed the projects during the run.** No quality gate was checked, and both pull requests stayed drafts.
- **Uptime Kuma's setup had help.** Its `better-sqlite3` module had been built for the wrong Node.js version and was rebuilt by hand before the run. unsnooze has since been fixed to install it correctly itself.
- **Only 17 of Uptime Kuma's 48 alarms could be tried.** The report gives the reason for each of the others.
- **The last 2.5 hours were duty rounds.** The alarms were done by 07:16. After that, the crew looked for new SonarQube results and failed calls every 15 minutes.

### How the crew answered SonarQube

SonarQube first analyzed the two pull requests after the 6-hour run had ended, and both failed the gate. A person then started `follow-up` by hand, and from there the crew worked alone: it read the findings, removed a wrong `async` from a test suite, moved repeated test steps into a helper, pushed both fixes and waited for the new analysis. [Excalidraw's pull request 2](https://github.com/aamithkishoretj/excalidraw/pull/2) passed after one round and was marked ready for review; the [log](runs/20261223-175354/night-shift.log) shows every step.

[Uptime Kuma's pull request 1](https://github.com/aamithkishoretj/uptime-kuma/pull/1) **still fails the gate** and stays a draft. SonarQube flags a test the crew wrote, because it runs code with `new Function` (S1523). Triage left it on purpose: the test only runs the repo's own `StatusPage.vue` script, and loading it another way would be a larger, riskier change. A person has to decide.

## When things go wrong

- **Crash, kill or power cut:** run the same command again. Progress is saved after every step, so it resumes at the step it was on, repeats no finished step and opens no second pull request. A crashed worker is restarted by itself, up to five times.
- **Claude plan limit:** it is logged and saved, work that needs no model goes on, and Tirion is tried again after the reset, or every 30 minutes when no reset time is given. A limit never counts as a failed fix.
- **No SonarQube analysis:** the night does not wait for it. The pull request stays a draft and the report says so under "Needs you".
- **Two at once:** a second unsnooze exits at once.

## Good to know

- `NOSONAR` comments are found and reported, but not acted on yet: only SonarQube can judge them.
- An alarm stays snoozed when no check in the repo could hear it, for example `@ts-ignore` in a repo without a type check.
- Checks and test files that already fail on untouched code cannot judge a change. The report names them.
- The target's git hooks are switched off, because the doorman runs the checks itself.
- Tokens and API keys in your environment are not passed to Tirion or to the targets' checks. Those programs do run as your user, so only list repos you trust.

## Development

`npm run check` runs the linter, the type check and the tests. The resume test kills a night at the start and end of every step, so it takes a few minutes.

## Built with

- [Omega](https://github.com/future-agi/omega) runs the crew's workflow.
- Tirion wrote this project, and makes every edit in the target repos.
- Claude Code did the research, planning and review, and answered Tirion's questions during the build.

## License

[MIT](LICENSE)
