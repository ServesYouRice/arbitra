import { createHash } from "node:crypto";
import type { ProjectCommand } from "./project-commands.js";

/**
 * The commands a saved plan names, none of them approved. arbitra runs no command of an Audit or Feature plan, and
 * marks each `requires_approval` (`model-pipeline.ts`); the saved folder carries that to whoever carries it out. One
 * person's yes can cover the whole list, so an agent need not ask before each check. Observed live (October 24, 2026):
 * asked before every command, an agent skipped the check its prompt asked for; told to ask only for some, it would have
 * run commands nobody had read.
 */
export const COMMANDS_FILE = "commands.json";
export const COMMAND_POLICY = "requires_approval";

export interface PlanCommand {
  readonly command: string;
  /** Where to run it, as a path in the project ("" for its root). */
  readonly directory: string;
  /** `project`: the project's own manifest declares it. `plan`: the planning model wrote it. */
  readonly source: "project" | "plan";
  /** The manifest that declares it, and what it runs there; null for one the planning model wrote. */
  readonly declaredIn: string | null;
  readonly runs: string | null;
  readonly purpose: string | null;
  readonly policy: typeof COMMAND_POLICY;
  /** The tasks whose checks name it. */
  readonly tasks: readonly string[];
}
export interface PlanCommandList {
  /** A short digest of the list's contents: an approval names it, so a changed list needs a new one. */
  readonly id: string;
  readonly commands: readonly PlanCommand[];
}

/** The plan's commands and the project's own, each once; null when the plan names none and the project declares none. */
export function planCommands(project: readonly ProjectCommand[], tasks: readonly { readonly id: string; readonly verification: { readonly commands: readonly { readonly command: string }[] } }[]): PlanCommandList | null {
  const commands = new Map<string, PlanCommand & { tasks: string[] }>();
  for (const { command, directory, sourcePath, source, purpose } of project) commands.set(`${directory}\0${command}`, { command, directory, source: "project", declaredIn: sourcePath, runs: source, purpose, policy: COMMAND_POLICY, tasks: [] });
  for (const task of tasks) {
    for (const { command } of task.verification.commands) {
      // A task's command has no folder of its own, so only the same command at the root is the project's.
      const known = commands.get(`\0${command}`);
      const entry = known ?? { command, directory: "", source: "plan" as const, declaredIn: null, runs: null, purpose: null, policy: COMMAND_POLICY, tasks: [] };
      if (known === undefined) commands.set(`\0${command}`, entry);
      if (!entry.tasks.includes(task.id)) entry.tasks.push(task.id);
    }
  }
  if (commands.size === 0) return null;
  const list = [...commands.values()];
  const id = createHash("sha256").update(JSON.stringify(list.map(({ command, directory, declaredIn, runs }) => [directory, command, declaredIn, runs]).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))).digest("hex").slice(0, 12);
  return { id, commands: list };
}

/** Where a command comes from, in words. */
export function commandOrigin({ source, declaredIn }: Pick<PlanCommand, "source" | "declaredIn">): string { return source === "project" ? `from \`${declaredIn ?? "a manifest"}\`` : "written by the planning model"; }

/** `commands.json`: the list as data, for a tool that keeps approvals. */
export function commandsFile(run: string, list: PlanCommandList): string {
  return `${JSON.stringify({ version: 1, run, list: list.id, policy: COMMAND_POLICY, approved: false,
    instructions: "No command here is approved. A person approves the list once, by its id, for one checkout; a command that is not on it, or whose manifest changed, needs a new approval.", commands: list.commands }, null, 2)}\n`;
}

const where = (directory: string): string => directory === "" ? "" : ` in \`${directory}\``;

/** The README's section: what the person is asked to approve, the project's own commands apart from the model's. */
export function commandsSection({ id, commands }: PlanCommandList): readonly string[] {
  const project = commands.filter(({ source }) => source === "project"); const plan = commands.filter(({ source }) => source === "plan");
  return ["## Commands to approve", "",
    `Every command here is \`${COMMAND_POLICY}\`: arbitra ran none of them, and nobody has approved them. Read the list, then tell your coding agent once whether it may run it. A yes covers list \`${id}\`, in this checkout only. A command that is not on it, or one whose manifest has changed since, needs a new yes. \`${COMMANDS_FILE}\` holds the same list.`, "",
    ...(project.length === 0 ? [] : ["The project's own, from its manifests:", "", ...project.map((entry) => `- ${entry.purpose ?? "run"}: \`${entry.command}\`${where(entry.directory)} (${commandOrigin(entry)}${entry.runs === null || entry.runs === "" ? "" : `: \`${entry.runs.replace(/\s+/gu, " ").replaceAll("`", "'").slice(0, 200)}\``})`), ""]),
    ...(plan.length === 0 ? [] : ["Written by the planning model, to run from the project's root:", "", ...plan.map(({ command, tasks }) => `- \`${command}\` (${tasks.slice(0, 6).join(", ")}${tasks.length > 6 ? ` and ${tasks.length - 6} more` : ""})`), ""])];
}

/** The rule the agent follows, in AGENTS.md: ask once for the list, and again for anything else. */
export function commandRule(list: PlanCommandList | null, scripts: readonly string[]): string {
  const own = `This folder's own ${scripts.map((name) => `\`${name}\``).join(" and ")} only read files and are not on the list.`;
  if (list === null) return `This plan names no command, and none is approved: ask the person you are working with before you run one. ${own}`;
  return `Every command in this plan is \`${COMMAND_POLICY}\`, and none is approved yet. Before you run the first one, show the person you are working with "Commands to approve" in README.md and ask once for the whole list, \`${list.id}\`; note their answer at the top of PROGRESS.md. A yes covers the commands on the list, in this checkout, also narrowed to the test files or test names a task needs. Ask again before any other command, and for a listed one whose manifest has changed. A check you were not allowed to run is not done: say so in the proof. ${own}`;
}

/** A prompt's commands, with where each comes from and its policy; the prompt may be pasted without the rest of the folder. */
export function promptCommands(list: PlanCommandList | null, commands: readonly { readonly command: string; readonly expectedExitCode: number }[]): string {
  if (commands.length === 0 || list === null) return "";
  const origin = (command: string) => list.commands.find((entry) => entry.command === command && (entry.directory === "" || entry.source === "plan"));
  return `Commands. Each is \`${COMMAND_POLICY}\`: run them yourself once the person you are working with has approved list \`${list.id}\` (README.md, "Commands to approve") in this checkout, and ask first if they have not:\n${
    commands.map(({ command, expectedExitCode }) => { const entry = origin(command); return `- \`${command}\` should exit ${expectedExitCode} · ${entry === undefined ? "written by the planning model" : commandOrigin(entry)} · \`${COMMAND_POLICY}\``; }).join("\n")}`;
}
