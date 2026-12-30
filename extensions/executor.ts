import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type ExecutorDef =
	| { kind: "omp"; agent?: string }
	| { kind: "codex"; model?: string; profile?: string; sandbox?: string; windowsSandbox?: string }
	| { kind: "cli"; cmd: string[]; model?: string };

// 非交互 codex exec 在 Windows 上用 elevated 沙箱会卡在 codex-windows-sandbox-setup（需提权/UAC）；默认改用 unelevated。
const DEFAULT_WINDOWS_SANDBOX = "unelevated";

interface PhaseConfig {
	executor: string;
	executors: Record<string, ExecutorDef>;
}

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
const CONFIG_PATH = join(AGENT_DIR, "phase-models.json");
const PROMPT_DIR = join(AGENT_DIR, "phase-prompts");
const MAX_DIFF_CHARS = 20_000;
const DEFAULT_EXECUTOR = "codex";

const BUILTIN_EXECUTORS: Record<string, ExecutorDef> = {
	omp: { kind: "omp", agent: "executor" },
	codex: { kind: "codex" },
};

// 阶段1只读调研允许 bash（ssh/curl/git status 等）和 eval（浏览器等），只挡住会直接改文件的工具。
const GATED_TOOLS: Record<string, true> = {
	execute_task: true,
	task: true,
	write: true,
	edit: true,
	apply_patch: true,
};

const MAIN_MUTATING: Record<string, true> = {
	write: true,
	edit: true,
	apply_patch: true,
	bash: true,
	eval: true,
};

function loadPhaseConfig(): PhaseConfig {
	let stored: Partial<PhaseConfig> = {};
	try {
		stored = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) ?? {};
	} catch {
		stored = {};
	}
	const executors: Record<string, ExecutorDef> = { ...BUILTIN_EXECUTORS, ...(stored.executors ?? {}) };
	const executor = stored.executor && executors[stored.executor] ? stored.executor : DEFAULT_EXECUTOR;
	return { executor, executors };
}

function savePhaseConfig(config: PhaseConfig): void {
	const root: Record<string, unknown> = {};
	try {
		Object.assign(root, JSON.parse(readFileSync(CONFIG_PATH, "utf8")) ?? {});
	} catch {
		// 首次写入
	}
	root.executor = config.executor;
	root.executors = config.executors;
	mkdirSync(AGENT_DIR, { recursive: true });
	writeFileSync(CONFIG_PATH, `${JSON.stringify(root, null, 2)}\n`);
}

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
	killed: boolean;
}

// WindowsApps 里是商店应用的执行别名，提权/受限令牌的 sandbox 用户无法 CreateProcess 这些别名（pwsh）。
// 去掉这些 PATH 项，codex 会退回 System32 下的 Windows PowerShell，避免每条命令先失败一次再回退 cmd。
function stripWindowsAppsEntries(path: string): string {
	return path
		.split(";")
		.filter(entry => !entry.toLowerCase().replaceAll("/", "\\").includes("\\microsoft\\windowsapps"))
		.join(";");
}

function startWithFilteredPath(start: () => Promise<ExecResult>, filter: boolean): Promise<ExecResult> {
	if (!filter || !process.env.PATH) return start();
	const original = process.env.PATH;
	try {
		process.env.PATH = stripWindowsAppsEntries(original);
		// pi.exec 在返回 Promise 前已同步启动子进程；环境变量在启动时被快照，可立即恢复。
		return start();
	} finally {
		process.env.PATH = original;
	}
}

function describeExecutor(name: string, def: ExecutorDef): string {
	if (def.kind === "omp") return `${name}: omp（agent ${def.agent ?? "executor"}，模型 @execute）`;
	if (def.kind === "codex") {
		const sb = def.sandbox ?? "workspace-write";
		const ws = def.windowsSandbox ?? DEFAULT_WINDOWS_SANDBOX;
		return `${name}: codex（${def.profile ? `profile:${def.profile}` : (def.model ?? "codex 默认模型")}，sandbox ${sb}/${ws}）`;
	}
	return `${name}: cli（${def.model ?? "未设 model"}）：${def.cmd.join(" ")}`;
}

function loadPromptTemplates(): string {
	const parts: string[] = [];
	for (const file of ["understand.md", "execute.md"]) {
		try {
			const text = readFileSync(join(PROMPT_DIR, file), "utf8").trim();
			if (text) parts.push(text);
		} catch {
			// 模板缺失时跳过，允许用户自行增删
		}
	}
	return parts.join("\n\n");
}

function parseAskAnswers(text: string): Record<string, unknown> | undefined {
	const marker = "User answers:";
	const start = text.indexOf(marker);
	if (start < 0) return undefined;
	const braceStart = text.indexOf("{", start);
	if (braceStart < 0) return undefined;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = braceStart; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					const parsed = JSON.parse(text.slice(braceStart, i + 1));
					return parsed && typeof parsed === "object" ? parsed : undefined;
				} catch {
					return undefined;
				}
			}
		}
	}
	return undefined;
}

// 执行前记录 HEAD，执行后收集新提交与未提交改动；非 git 仓库返回 undefined。
async function readGitHead(pi: ExtensionAPI, workdir: string): Promise<string | undefined> {
	const inside = await pi.exec("git", ["-C", workdir, "rev-parse", "--is-inside-work-tree"]);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") return undefined;
	const head = await pi.exec("git", ["-C", workdir, "rev-parse", "--verify", "HEAD"]);
	return head.code === 0 ? head.stdout.trim() : "";
}

async function collectEvidence(pi: ExtensionAPI, workdir: string, baseHead: string): Promise<string> {
	if (baseHead === "" && (await pi.exec("git", ["-C", workdir, "rev-parse", "--is-inside-work-tree"])).stdout.trim() !== "true") {
		return "";
	}

	const parts: string[] = ["## Evidence (collected by omp)"];
	const head = await pi.exec("git", ["-C", workdir, "rev-parse", "--verify", "HEAD"]);
	const headSha = head.code === 0 ? head.stdout.trim() : "";
	if (headSha && headSha !== baseHead) {
		const range = baseHead ? `${baseHead}..HEAD` : "-n 1";
		const log = await pi.exec("git", ["-C", workdir, "log", "--no-color", "--format=%h %s", "--stat", range]);
		if (log.stdout.trim()) parts.push(`### git commits\n${log.stdout.trim()}`);
	}

	const status = await pi.exec("git", ["-C", workdir, "status", "--short"]);
	const stat = await pi.exec("git", ["-C", workdir, "diff", "--no-color", "--stat"]);
	const patch = await pi.exec("git", ["-C", workdir, "diff", "--no-color"]);
	if (status.stdout.trim()) parts.push(`### git status\n${status.stdout.trim()}`);
	if (stat.stdout.trim()) parts.push(`### git diff --stat\n${stat.stdout.trim()}`);
	const diff = patch.stdout.trim();
	if (diff) {
		const clipped =
			diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n… (truncated, ${diff.length} chars total)` : diff;
		parts.push(`### git diff\n${clipped}`);
	}
	if (parts.length === 1) parts.push("git 无新提交、无未提交改动：执行者没有留下任何文件改动。");
	return `\n\n${parts.join("\n\n")}`;
}

export default function executorPlugin(pi: ExtensionAPI) {
	const z = pi.zod;
	let confirmed = false;
	let workMode = false;

	const active = () => {
		const config = loadPhaseConfig();
		const name = config.executor;
		return { config, name, def: config.executors[name] };
	};

	pi.registerCommand("work", {
		description: "开关两阶段流程模式：/work（进入，随后输入需求）| /work <需求> | /work off（退出）",
		handler: async (args, ctx) => {
			const argument = (args ?? "").trim();
			if (argument === "off") {
				workMode = false;
				confirmed = false;
				ctx.ui.notify("已退出 work 模式，恢复日常聊天", "info");
				return;
			}
			if (argument === "" || argument === "on") {
				if (workMode) {
					ctx.ui.notify("已在 work 模式：直接输入需求即可；/work off 退出", "info");
				} else {
					workMode = true;
					confirmed = false;
					ctx.ui.notify("已进入 work 模式：下一条需求会先复述理解与方案并等待确认；/work off 退出", "info");
				}
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("会话正忙，等当前回合结束再用 /work <需求>", "warning");
				return;
			}
			workMode = true;
			confirmed = false;
			ctx.ui.notify("已进入 work 模式并提交需求；/work off 退出", "info");
			pi.sendUserMessage(argument);
		},
	});

	pi.registerCommand("executor", {
		description: "查看/切换阶段2执行者：/executor [<name>]",
		handler: async (args, ctx) => {
			const config = loadPhaseConfig();
			const name = (args ?? "").trim();
			if (!name) {
				const list = Object.entries(config.executors).map(
					([n, d]) => `${n === config.executor ? "*" : " "} ${describeExecutor(n, d)}`,
				);
				ctx.ui.notify(`阶段2执行者（* 为当前）：\n${list.join("\n")}`, "info");
				return;
			}
			if (!config.executors[name]) {
				ctx.ui.notify(
					`未定义的执行者 "${name}"。可用：${Object.keys(config.executors).join(", ")}；新的 CLI 执行者在 ~/.omp/agent/phase-models.json 的 executors 里添加。`,
					"warning",
				);
				return;
			}
			config.executor = name;
			savePhaseConfig(config);
			ctx.ui.notify(`阶段2执行者已切换为：${describeExecutor(name, config.executors[name])}（下一条需求开始生效）`, "info");
		},
	});

	pi.registerCommand("executor-model", {
		description: "查看/设置当前阶段2执行者的模型：/executor-model [<model> | profile:<name> | default]",
		handler: async (args, ctx) => {
			const config = loadPhaseConfig();
			const name = config.executor;
			const def = config.executors[name];
			const arg = (args ?? "").trim();
			if (!arg) {
				ctx.ui.notify(`当前阶段2执行者 ${describeExecutor(name, def)}`, "info");
				return;
			}
			if (def.kind === "omp") {
				ctx.ui.notify(
					`omp 执行者的模型由 ~/.omp/agent/agents/executor.md 的 model: "@execute" 决定：改 config.yml 的 modelRoles.execute（或 /agents 面板里的 executor）。`,
					"info",
				);
				return;
			}
			if (def.kind === "codex") {
				const { model: _model, profile: _profile, ...rest } = def;
				if (arg === "default") config.executors[name] = rest;
				else if (arg.startsWith("profile:")) config.executors[name] = { ...rest, profile: arg.slice(8).trim() };
				else config.executors[name] = { ...rest, model: arg };
			} else if (arg === "default") {
				config.executors[name] = { kind: "cli", cmd: def.cmd };
			} else {
				config.executors[name] = { kind: "cli", cmd: def.cmd, model: arg };
			}
			savePhaseConfig(config);
			ctx.ui.notify(`阶段2执行者已更新：${describeExecutor(name, config.executors[name])}`, "info");
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason !== "prompt") return;
		if (!workMode) return;
		confirmed = false;
		const { name, def } = active();
		const modelInfo =
			def.kind === "omp"
				? `agent ${def.agent ?? "executor"}，模型 @execute`
				: def.kind === "codex"
					? `${def.profile ? `profile:${def.profile}` : (def.model ?? "codex 默认模型")}，sandbox ${def.sandbox ?? "workspace-write"}/${def.windowsSandbox ?? DEFAULT_WINDOWS_SANDBOX}`
					: (def.model ?? "未设 model");
		const how =
			def.kind === "omp"
				? `确认后用 task 工具（agent: "${def.agent ?? "executor"}"）执行`
				: "确认后用 execute_task 工具执行";
		const statusLine = `阶段2执行者：${name}（${def.kind}，${modelInfo}）。${how}。`;
		const templates = loadPromptTemplates();
		return {
			message: {
				customType: "phase-config",
				content: [statusLine, templates].filter(Boolean).join("\n\n"),
				display: false,
				attribution: "agent",
			},
		};
	});

	pi.on("tool_result", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || !workMode || event.toolName !== "ask" || event.isError) return;
		const content: unknown[] = Array.isArray(event.content) ? event.content : [];
		let text = "";
		for (const block of content) {
			if (typeof block !== "object" || block === null) continue;
			if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
				text = block.text;
				break;
			}
		}
		if (!text || text.includes("No answer before the timeout")) return;
		const answers = parseAskAnswers(text);
		if (!answers || answers.phase !== "confirm") return;
		confirmed = answers.decision === "confirm";
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		if (!workMode) {
			if (event.toolName === "execute_task") {
				return {
					block: true,
					reason: "execute_task 只在 /work 模式可用；日常对话请直接用普通工具，或先 /work 进入模式。",
				};
			}
			return;
		}
		if (!confirmed) {
			if (GATED_TOOLS[event.toolName] !== true) return;
			return {
				block: true,
				reason:
					"尚未得到用户确认：先按阶段1模板用 ask 工具复述你的理解与做法，用户提交 decision=confirm 后才能执行。",
			};
		}
		const { def } = active();
		if (def.kind === "omp") {
			if (event.toolName === "execute_task") {
				return {
					block: true,
					reason: `当前阶段2执行者是 omp：请用 task 工具（agent: "${def.agent ?? "executor"}"）执行，不要调用 execute_task。`,
				};
			}
			if (MAIN_MUTATING[event.toolName] === true) {
				return {
					block: true,
					reason: `当前阶段2执行者是 omp：请用 task 工具（agent: "${def.agent ?? "executor"}"）完成实际工作，主会话不要自己改文件或跑命令。`,
				};
			}
			return;
		}
		if (event.toolName === "execute_task") return;
		if (MAIN_MUTATING[event.toolName] === true || event.toolName === "task") {
			return {
				block: true,
				reason: `当前阶段2执行者是外部执行器（${def.kind}）：请用 execute_task 工具执行，不要自己改文件、跑命令或派生子代理。`,
			};
		}
	});

	pi.registerTool({
		name: "execute_task",
		label: "Execute Task",
		description:
			"Run the stage-2 external executor configured in ~/.omp/agent/phase-models.json (codex or a CLI command) on a complete, self-contained task. " +
			"Put acceptance/verification commands in the task; the result appends omp-collected git commits/status/diff evidence.",
		parameters: z.object({
			task: z.string().describe("Complete, self-contained task for the executor"),
			sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
			cwd: z.string().optional(),
		}),
		approval: "exec",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { name, def } = active();
			if (def.kind === "omp") {
				throw new Error(`当前阶段2执行者是 omp：请改用 task 工具，agent: "${def.agent ?? "executor"}"。`);
			}
			const workdir = params.cwd ?? ctx.cwd;
			let argv: string[];
			if (def.kind === "codex") {
				const sandbox = params.sandbox ?? def.sandbox ?? "workspace-write";
				argv = ["codex", "exec", "--skip-git-repo-check", "--color", "never"];
				if (def.profile) argv.push("-p", def.profile);
				if (def.model) argv.push("-m", def.model);
				if (process.platform === "win32") {
					argv.push("-c", `windows.sandbox="${def.windowsSandbox ?? DEFAULT_WINDOWS_SANDBOX}"`);
				}
				argv.push("-C", workdir, "-s", sandbox, "--", params.task);
			} else {
				if (!Array.isArray(def.cmd) || def.cmd.length === 0 || !def.cmd[0]) {
					throw new Error(`执行器 "${name}" 的 cmd 未配置`);
				}
				const model = def.model ?? "";
				argv = def.cmd.map(a =>
					a.replaceAll("{task}", params.task).replaceAll("{model}", model).replaceAll("{cwd}", workdir),
				);
			}
			const baseHead = await readGitHead(pi, workdir);
			const pending = startWithFilteredPath(
				() => pi.exec(argv[0], argv.slice(1), { signal, cwd: workdir }),
				def.kind === "codex" && process.platform === "win32",
			);
			const result = await pending;
			if (result.killed) throw new Error(`${name} was cancelled`);
			if (result.code !== 0) {
				const detail = (result.stderr || result.stdout || "").slice(-4000);
				throw new Error(`${name} exited with code ${result.code}\n${detail}`);
			}
			const base = result.stdout.trim() || result.stderr.trim() || `(${name} produced no output)`;
			const evidence = baseHead === undefined ? "" : await collectEvidence(pi, workdir, baseHead);
			const modelLabel =
				def.kind === "codex" ? (def.profile ? `profile:${def.profile}` : (def.model ?? "codex-default")) : (def.model ?? "n/a");
			return {
				content: [{ type: "text", text: `${base}${evidence}` }],
				details: { executor: name, kind: def.kind, model: modelLabel, exit: result.code },
			};
		},
	});
}
