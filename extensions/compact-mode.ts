import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

/**
 * /lite — toggle compact transcript output (global config, applied live).
 *
 * On: tool calls collapse to one status row, thinking blocks hidden.
 * Off: full tool cards and thinking blocks.
 */
export default function compactMode(pi: ExtensionAPI) {
	const toolActivity = lookup("display.toolActivity");
	const hideThinking = lookup("hideThinkingBlock");
	if (!toolActivity || !hideThinking) return;

	const scope = pi.pi.settings;

	async function apply(compact: boolean) {
		const pairs: [string, string][] = [
			["display.toolActivity", compact ? "concise" : "detailed"],
			["hideThinkingBlock", compact ? "true" : "false"],
		];
		for (const [key, value] of pairs) {
			const result = await pi.exec("omp", ["config", "set", key, value]);
			if (result.code !== 0) throw new Error(result.stderr.trim() || `omp config set ${key} failed`);
		}
	}

	pi.registerCommand("lite", {
		description: "Toggle compact output (concise tool activity, hidden thinking). Args: on|off|status",
		handler: async (args, ctx) => {
			const mode = (args ?? "").trim().toLowerCase();
			const compact =
				toolActivity.get(scope) === "concise" && hideThinking.get(scope) === true;
			if (mode === "status") {
				ctx.ui.notify(compact ? "精简模式：开启" : "精简模式：关闭", "info");
				return;
			}
			let next: boolean;
			if (mode === "on" || mode === "开") next = true;
			else if (mode === "off" || mode === "关") next = false;
			else if (mode === "") next = !compact;
			else {
				ctx.ui.notify("用法：/lite [on|off|status]", "warning");
				return;
			}
			try {
				await apply(next);
			} catch (error) {
				ctx.ui.notify(`精简模式切换失败：${(error as Error).message}`, "error");
				return;
			}
			ctx.ui.notify(next ? "精简模式：开启" : "精简模式：关闭", "info");
		},
	});
}
