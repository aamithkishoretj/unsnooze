import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  tool,
  ToolRegistry,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { writeFileAtomic } from "./atomic-file.ts";
import type { Night } from "./night.ts";

/**
 * The crew as Omega workflows, after cookbook recipe 39. A round gives every role one turn; the last
 * workflow publishes, reads the gates and writes the report. Omega saves a checkpoint after each role,
 * so a killed round resumes at the role it was on. Within a role, state.json knows the exact alarm.
 */

interface Saved {
  readonly workflowId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

type Turn = readonly [id: string, description: string, take: () => Promise<string>];

function roleTool([id, description, take]: Turn): ToolDefinition {
  return tool({
    name: id,
    description,
    inputSchema: {},
    annotations: { idempotent: true },
    execute: async () => ({ handoff: await take() }),
  });
}

export class Crew {
  readonly #night: Night;
  readonly #checkpointPath: string;
  readonly #writeReport: () => Promise<string>;

  constructor(night: Night, runDir: string, writeReport: () => Promise<string>) {
    this.#night = night;
    this.#checkpointPath = join(runDir, "omega-checkpoint.json");
    this.#writeReport = writeReport;
  }

  round(): Promise<void> {
    const night = this.#night;
    return this.#run("night-round", "Night round", [
      ["clerk", "Clerk: picks the target, scans it and numbers the alarms.", () => night.clerk()],
      ["listener", "Listener: removes one suppression at a time as a trial and runs the checks.", () => night.listener()],
      ["triage", "Triage: decides fix or leave for ringing alarms.", () => night.triage()],
      ["fixer", "Fixer: Tirion edits the fix worktree.", () => night.fixer()],
      ["doorman", "Doorman: accepts or rejects the diff, without a model.", () => night.doorman()],
      ["publish", "Pushes accepted commits and keeps the one pull request up to date.", () => night.publish()],
    ]);
  }

  duty(): Promise<void> {
    return this.#run("duty-round", "Duty round", [
      ["watch", "Reads SonarQube on the crew's pull requests and queues new issues and failed Tirion calls.", () => this.#night.watch()],
    ]);
  }

  morning(): Promise<void> {
    return this.#run("morning", "Morning", [
      ["wrap_up", "Publishes what is left and reads the quality gates.", () => this.#night.wrapUp()],
      ["morning_caller", "Morning caller: writes the report from saved state.", this.#writeReport],
    ]);
  }

  #saved(workflowId: string): AgentWorkflowCheckpoint | undefined {
    if (!existsSync(this.#checkpointPath)) return undefined;
    const saved = JSON.parse(readFileSync(this.#checkpointPath, "utf8")) as Saved;
    return saved.workflowId === workflowId && saved.checkpoint.nextNodeIds.length > 0 ? saved.checkpoint : undefined;
  }

  async #run(id: string, name: string, turns: readonly Turn[]): Promise<void> {
    const tools = new ToolRegistry();
    let failure: unknown;
    for (const [toolId, description, take] of turns) {
      const watched = async (): Promise<string> => {
        try {
          return await take();
        } catch (error) {
          failure = error;
          throw error;
        }
      };
      tools.register(roleTool([toolId, description, watched]));
    }
    const { workflow } = defineWorkflow({
      id,
      name,
      steps: [inputStep(), ...turns.map(([toolId]) => toolStep(toolId, toolId, { arguments: {} })), outputStep("done")],
    });
    const onEvent = (event: AgentWorkflowStreamEvent): void => {
      if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
      // A failed step's checkpoint is not kept: the one before it already points at that step.
      if (event.checkpoint.phase === "failed") return;
      const saved: Saved = { workflowId: id, checkpoint: event.checkpoint };
      writeFileAtomic(this.#checkpointPath, JSON.stringify(saved));
    };
    // Each role's turn is safe to repeat and state.json is the record, so Omega's own tool journal is off.
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent, journal: false });
    const checkpoint = this.#saved(id);
    const input = { input: {} };
    const output = checkpoint === undefined ? await runner.run(workflow, input) : await runner.resume(workflow, input, { checkpoint });
    if (output.status !== "succeeded") {
      throw failure instanceof Error ? failure : new Error(`the ${id} workflow ended as ${output.status}`);
    }
    rmSync(this.#checkpointPath, { force: true });
  }
}

/** Works through the night until the time or the alarms run out, then calls the morning. */
export async function workTheNight(night: Night, crew: Crew): Promise<void> {
  for (;;) {
    const next = night.next();
    if (next === "wrap-up") break;
    if (next === "wait") await night.wait();
    else if (next === "duty") await crew.duty();
    else await crew.round();
  }
  await crew.morning();
}
