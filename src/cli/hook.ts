import { answerSearchViaCli, type SearchAnswerer } from "./guard/answer.js";
import {
	detectSourceRewrite,
	type EditEnvironment,
	realEditEnvironment,
} from "./guard/edits.js";
import {
	DYNAMIC_SEARCH_BLOCK_MESSAGE,
	editBlockMessage,
	isOperatorAllowed,
	withInertPrefixNote,
} from "./guard/messages.js";
import { analyzePatterns, SHELL_EXPANSION_RE } from "./guard/pattern-intent.js";
import {
	filterSelectsNonSource,
	filterSelectsOnlySource,
	isExplicitFile,
	resolveSearchScope,
} from "./guard/scope.js";
import {
	rootsContainOtherCode,
	rootsContainSources,
} from "./guard/source-presence.js";
import {
	invocationFromGrepTool,
	parseSearchInvocation,
	type SearchInvocation,
} from "./guard/search-invocation.js";
import { splitSimpleCommands } from "./guard/shell.js";
import { CliUsageError, type StdinReader } from "./params.js";

/**
 * PreToolUse guard for coding-agent harnesses (Claude Code hooks and
 * compatible). The harness pipes the pending tool call as JSON to
 * `ts-surgeon hook`; the guard runs a pipeline —
 *
 *   shell split (guard/shell) → search invocation model
 *   (guard/search-invocation) → pattern intent (guard/pattern-intent) →
 *   scope (guard/scope) → policy (this file) → answer (guard/answer)
 *
 * — with three outcomes:
 *
 * - Hand-rolled TS/JS codemods (text rewrites spanning more than one source
 *   file) and runtime-dynamic recursive search loops are blocked (exit 2 with
 *   a message on stderr naming the ts-surgeon tool to use instead).
 * - Recursive identifier searches over TS/JS only are ANSWERED: the hook runs
 *   find_references for every hunted symbol and returns the real references
 *   in the exit-2 message. When the answer cannot be produced, or the search
 *   also covers code find_references cannot see, the search runs as written.
 * - Everything else — including anything the hook cannot parse — is allowed
 *   (exit 0): the guard must never break the harness.
 */

export {
	ALLOW_MARKER,
	INERT_PREFIX_NOTE,
	isOperatorAllowed,
} from "./guard/messages.js";
export {
	answerSearchViaCli,
	formatSearchAnswer,
	mapBatchResults,
	type PerSymbolResult,
	type SearchAnswer,
	type SearchAnswerer,
	type SearchAnswerRequest,
} from "./guard/answer.js";
// compile.ts is deliberately NOT re-exported here: it reads package.json for
// the version, which does not exist inside the compiled guard, and hook.ts is
// on the guard's import graph.
export { installClaudeHook, installOpencodeHook } from "./guard/install.js";

export type HookEvaluation =
	| { kind: "allow" }
	| { kind: "block"; reason: string }
	| { kind: "answer-search"; symbolNames: string[]; searchRoot?: string };

/**
 * Everything the policy needs to know about the world outside the command
 * string: where it runs, which files exist, and what a searched directory
 * holds. Injected so every rule stays testable without a fixture tree, and so
 * the harness's reported cwd (not the guard process's) is what paths resolve
 * against.
 */
export interface GuardEnvironment extends EditEnvironment {
	hasSources: (paths: string[]) => boolean;
	/** True when the searched roots hold code find_references cannot see. */
	hasOtherCode: (paths: string[]) => boolean;
}

export function realGuardEnvironment(
	cwd: string = process.cwd(),
): GuardEnvironment {
	return {
		...realEditEnvironment(cwd),
		hasSources: (paths) => rootsContainSources(paths, cwd),
		hasOtherCode: (paths) => rootsContainOtherCode(paths, cwd),
	};
}

type SignificantSearch =
	| { kind: "dynamic-source" }
	| { kind: "identifiers"; symbolNames: string[]; searchRoot?: string };

/**
 * The shared policy core: what does ONE search invocation mean? Skips (→
 * undefined) everything the guard has no opinion about — non-recursive
 * greps, explicit-file reads, non-source scopes, runtime-computed roots,
 * inverted matches, searches that also cover non-TS code — then classifies
 * the pattern intent.
 */
function classifySearch(
	inv: SearchInvocation,
	env: GuardEnvironment,
): SignificantSearch | undefined {
	if (inv.patterns.length === 0) {
		return undefined;
	}
	// Non-recursive greps read stdin or named files — always fine. So are
	// recursive tools pointed at explicitly named files (agents reflexively
	// add -rn even when reading context out of two known files, and run
	// `git grep -- a.ts b.ts`; observed 2026-07-19/20) — but not globs like
	// src/**/*.ts, which are project-wide.
	const explicitFilesOnly =
		inv.paths.length > 0 && inv.paths.every(isExplicitFile);
	const multiFile =
		inv.viaWrapper ||
		((inv.recursiveFlag || inv.tool === "rg" || inv.tool === "git-grep") &&
			!explicitFilesOnly);
	if (!multiFile) {
		return undefined;
	}
	const scope = resolveSearchScope(inv);
	if (scope === "non-source") {
		return undefined;
	}
	if (!env.hasSources(inv.paths)) {
		// The searched directories exist and hold no TS/JS: this project's code
		// is in another language, and ts-surgeon has nothing to say about it.
		return undefined;
	}
	if (inv.paths.some((p) => SHELL_EXPANSION_RE.test(p))) {
		// A runtime-computed search root (`grep name $(...)`, `grep name $DIR`)
		// cannot be scoped — answering from the wrong project would be worse
		// than letting the search run (mined 2026-07-20: a $() root that
		// resolved into node_modules).
		return undefined;
	}
	if (inv.invert) {
		// -v/-L hunt the ABSENCE of the pattern — not a reference lookup.
		return undefined;
	}
	if (filterSelectsNonSource(inv)) {
		// `--include=*.ex` alongside `*.ts`: the search asks for hits
		// find_references cannot return.
		return undefined;
	}
	if (!filterSelectsOnlySource(inv) && env.hasOtherCode(inv.paths)) {
		// An unfiltered search over a polyglot tree hunts the other
		// languages' uses too.
		return undefined;
	}
	const intent = analyzePatterns(inv.patterns, inv.syntax);
	if (intent.kind === "dynamic") {
		// A runtime-computed pattern (loop variable, substitution) is the
		// canonical evasion — but only when the search demonstrably targets
		// sources; a dynamic grep over unknown paths is too common to block.
		return scope === "source" ? { kind: "dynamic-source" } : undefined;
	}
	if (intent.kind === "identifiers") {
		return {
			kind: "identifiers",
			symbolNames: intent.symbols,
			searchRoot: inv.paths[0],
		};
	}
	return undefined;
}

/**
 * Finds the first search in a Bash command the guard has an opinion about;
 * every grep/rg/git grep is inspected, including inside loops and command
 * substitutions.
 */
function findSignificantSearch(
	command: string,
	env: GuardEnvironment,
): SignificantSearch | undefined {
	for (const tokens of splitSimpleCommands(command)) {
		const inv = parseSearchInvocation(tokens);
		if (inv === undefined) {
			continue;
		}
		const found = classifySearch(inv, env);
		if (found !== undefined) {
			return found;
		}
	}
	return undefined;
}

/**
 * Evaluates a Bash command: hand-rolled codemods over TS/JS sources (whatever
 * writes them — see guard/edits.ts) and runtime-dynamic search loops are
 * blocked; recursive identifier searches come back as "answer-search" so the
 * hook can run find_references on the agent's behalf.
 */
export function evaluateBashCommand(
	command: string,
	env: GuardEnvironment = realGuardEnvironment(),
): HookEvaluation {
	const rewrite = detectSourceRewrite(command, env);
	if (rewrite !== undefined) {
		return {
			kind: "block",
			reason: withInertPrefixNote(command, editBlockMessage(rewrite)),
		};
	}
	const found = findSignificantSearch(command, env);
	if (found?.kind === "dynamic-source") {
		return {
			kind: "block",
			reason: withInertPrefixNote(command, DYNAMIC_SEARCH_BLOCK_MESSAGE),
		};
	}
	if (found?.kind === "identifiers") {
		return {
			kind: "answer-search",
			symbolNames: found.symbolNames,
			searchRoot: found.searchRoot,
		};
	}
	return { kind: "allow" };
}

/**
 * Same policy for a harness's native Grep tool: the call is modeled as an rg
 * invocation and flows through the shared classifier. Identifier lookups
 * over sources are answered; everything else is allowed (the Grep tool never
 * hard-blocks — a dynamic-looking pattern there is regex text, not a shell
 * loop).
 */
export function evaluateGrepToolInput(
	input: {
		pattern?: unknown;
		path?: unknown;
		glob?: unknown;
		include?: unknown;
		type?: unknown;
	},
	env: GuardEnvironment = realGuardEnvironment(),
): HookEvaluation {
	const inv = invocationFromGrepTool(input);
	const found = inv === undefined ? undefined : classifySearch(inv, env);
	if (found?.kind === "identifiers") {
		return {
			kind: "answer-search",
			symbolNames: found.symbolNames,
			searchRoot: found.searchRoot,
		};
	}
	return { kind: "allow" };
}

// ── Hook entry point ────────────────────────────────────────────────────────

interface Writer {
	write(chunk: string): unknown;
}

interface HookPayload {
	tool_name?: unknown;
	tool_input?: Record<string, unknown>;
	cwd?: unknown;
}

function readHookPayload(readStdin: StdinReader): HookPayload | undefined {
	let payload: unknown;
	try {
		payload = JSON.parse(readStdin());
	} catch {
		return undefined;
	}
	if (payload === null || typeof payload !== "object") {
		return undefined;
	}
	return payload as HookPayload;
}

/**
 * `ts-surgeon hook` — reads the harness's PreToolUse JSON payload from stdin
 * ({ tool_name, tool_input, cwd }) and exits 2 with a stderr message to block
 * or answer, 0 to allow. Handles Bash commands and the harness's native Grep
 * tool. `--strict` and `--post` are accepted as deprecated no-ops: `--post`
 * was the PostToolUse teaching hook, which older installs still call.
 */
export async function runHook(
	rest: string[],
	readStdin: StdinReader,
	err: Writer,
	answerSearch: SearchAnswerer = answerSearchViaCli,
): Promise<number> {
	for (const arg of rest) {
		if (arg !== "--strict" && arg !== "--post") {
			throw new CliUsageError(`Unknown option for hook: '${arg}'`);
		}
	}
	if (rest.includes("--post")) {
		return 0;
	}
	if (isOperatorAllowed()) {
		// The operator disabled the guard for this session.
		return 0;
	}
	if (process.stdin.isTTY) {
		// Not being driven by a harness; nothing to check.
		return 0;
	}
	const payload = readHookPayload(readStdin);
	if (payload === undefined) {
		return 0;
	}
	const { tool_name, tool_input, cwd } = payload;
	// Paths in the command are relative to where the HARNESS ran it, not to
	// wherever the guard process happens to sit.
	const env = realGuardEnvironment(
		typeof cwd === "string" ? cwd : process.cwd(),
	);
	let evaluation: HookEvaluation = { kind: "allow" };
	if (tool_name === "Bash" && typeof tool_input?.command === "string") {
		evaluation = evaluateBashCommand(tool_input.command, env);
	} else if (tool_name === "Grep" && tool_input) {
		evaluation = evaluateGrepToolInput(tool_input, env);
	}
	if (evaluation.kind === "block") {
		err.write(`${evaluation.reason}\n`);
		return 2;
	}
	if (evaluation.kind === "answer-search") {
		const answer = await answerSearch({
			symbolNames: evaluation.symbolNames,
			searchRoot: evaluation.searchRoot,
			cwd: typeof cwd === "string" ? cwd : process.cwd(),
		});
		if (!answer.ok) {
			// Fail open: the search could not be answered, so let it run.
			return 0;
		}
		const command =
			tool_name === "Bash" && typeof tool_input?.command === "string"
				? tool_input.command
				: "";
		err.write(`${withInertPrefixNote(command, answer.text)}\n`);
		return 2;
	}
	return 0;
}
