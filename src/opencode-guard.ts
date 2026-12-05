import {
	evaluateBashCommand,
	evaluateGrepToolInput,
	INERT_PREFIX_NOTE,
	isOperatorAllowed,
	type SearchAnswerer,
} from "./cli/hook.js";

export const createTsSurgeonGuard =
	(answerSearch: SearchAnswerer) => async () => {
		return {
			"tool.execute.before": async (
				input: { tool: string; callID?: string },
				output: { args?: Record<string, unknown> },
			): Promise<void> => {
				if (input.tool !== "bash" && input.tool !== "grep") {
					return;
				}
				const toolInput = output.args;
				if (toolInput === undefined || isOperatorAllowed()) {
					return;
				}
				const command = toolInput.command;
				if (input.tool === "bash" && typeof command !== "string") return;
				const verdict =
					input.tool === "bash"
						? evaluateBashCommand(command as string)
						: evaluateGrepToolInput(toolInput);
				if (verdict.kind === "block") {
					throw new Error(verdict.reason);
				}
				if (verdict.kind === "answer-search") {
					const answer = await answerSearch({
						symbolNames: verdict.symbolNames,
						searchRoot: verdict.searchRoot,
						cwd: process.cwd(),
					});
					if (answer.ok) {
						// Throwing blocks the call; the answer text is the block message.
						throw new Error(
							typeof command === "string" &&
								command.includes("TS_SURGEON_ALLOW")
								? `${INERT_PREFIX_NOTE}\n${answer.text}`
								: answer.text,
						);
					}
					// Fail open: the search could not be answered, so let it run.
				}
			},
		};
	};
