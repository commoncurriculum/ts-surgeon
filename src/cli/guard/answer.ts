import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { findNearestTsconfig } from "../paths.js";
import { hasFileExtension } from "./scope.js";

/**
 * Stage 5 of the guard pipeline: instead of arguing with an identifier hunt,
 * run find_references for every hunted symbol and hand the agent the real
 * references. One `batch` child process serves all symbols (the parsed
 * project is shared), bounded by a time budget; ok:false at any point means
 * "could not answer — let the original search run" (fail-open on reads).
 */

export interface SearchAnswerRequest {
	symbolNames: string[];
	searchRoot?: string;
	/** The harness session's working directory (from the hook payload). */
	cwd: string;
}

/** ok:false means "could not answer — let the original search run". */
export type SearchAnswer = { ok: true; text: string } | { ok: false };
export type SearchAnswerer = (
	req: SearchAnswerRequest,
) => SearchAnswer | Promise<SearchAnswer>;

interface AnswerLocation {
	filePath: string;
	line: number;
	column: number;
	text: string;
}

/** One declaration's answer, as find_references reports it. */
interface AnswerDeclaration {
	definition: AnswerLocation | null;
	references: AnswerLocation[];
}

export type PerSymbolResult =
	| {
			symbolName: string;
			status: "found";
			definition: AnswerLocation | null;
			references: AnswerLocation[];
	  }
	| {
			symbolName: string;
			status: "multiple";
			declarations: AnswerDeclaration[];
			/** Found but not reference-searched, because find_references caps at 5. */
			unsearched: AnswerLocation[];
	  }
	| { symbolName: string; status: "ambiguous"; message: string }
	| { symbolName: string; status: "not-found" };

/**
 * Zips a `batch --json` result array back onto the symbols that were asked
 * about. undefined = the output was not the expected shape (fail open).
 */
export function mapBatchResults(
	symbolNames: string[],
	parsed: unknown,
): PerSymbolResult[] | undefined {
	if (!Array.isArray(parsed) || parsed.length !== symbolNames.length) {
		return undefined;
	}
	return parsed.map((entry, i) => {
		const symbolName = symbolNames[i];
		const e = entry as {
			status?: unknown;
			data?: {
				definition?: AnswerLocation | null;
				references?: AnswerLocation[];
				declarations?: AnswerDeclaration[];
				unsearchedDeclarations?: AnswerLocation[];
			} | null;
			message?: unknown;
		};
		if (e.status === "success" && e.data != null) {
			// find_references stopped erroring on an ambiguous name and now answers
			// for every declaration. `data.definition`/`data.references` are the
			// FIRST declaration's, kept for single-declaration consumers — reading
			// only those would hand back one of N declarations with nothing saying
			// so, from a hook whose whole job is to beat the grep it replaced.
			const declarations = Array.isArray(e.data.declarations)
				? e.data.declarations
				: [];
			const unsearched = Array.isArray(e.data.unsearchedDeclarations)
				? e.data.unsearchedDeclarations
				: [];
			if (declarations.length + unsearched.length > 1) {
				return { symbolName, status: "multiple", declarations, unsearched };
			}
			return {
				symbolName,
				status: "found",
				definition: e.data.definition ?? null,
				references: Array.isArray(e.data.references) ? e.data.references : [],
			};
		}
		const message = typeof e.message === "string" ? e.message : "";
		// find_references no longer raises this — it answers for every declaration
		// instead (handled above). The variant stays because the tsgo answerer
		// still produces "ambiguous" from its own candidate list; do not delete it
		// along with this branch.
		if (message.includes("declarations in the project")) {
			// Strip the CLI envelope's framing (Error: prefix, Status/timing
			// footer) — only the candidate list matters here.
			const cleaned = message
				.replace(/^Error:\s*/, "")
				.split("\n")
				.filter((line) => !/^(Status:|Processing time:)/.test(line.trim()))
				.join("\n")
				.trim();
			return { symbolName, status: "ambiguous", message: cleaned };
		}
		return { symbolName, status: "not-found" };
	});
}

/**
 * Folds per-project answers (one PerSymbolResult list per referenced project)
 * back into one answer per symbol. A solution-style tsconfig includes no
 * sources of its own, so batching against it alone parsed an empty project and
 * answered "not-found" for every symbol — the guard failed open in exactly the
 * monorepo shape the CLI's default fan-out exists for (caught in review,
 * 2026-07-31). Declarations are keyed by definition position so a file shared
 * between two referenced projects answers once, with its reference lists
 * unioned; a declaration one project searched and another only listed as a
 * position counts as searched.
 */
export function mergeProjectSymbolResults(
	perProject: PerSymbolResult[][],
): PerSymbolResult[] {
	if (perProject.length === 1) {
		return perProject[0];
	}
	const symbolCount = perProject[0]?.length ?? 0;
	const merged: PerSymbolResult[] = [];
	for (let s = 0; s < symbolCount; s++) {
		merged.push(mergeOneSymbol(perProject.map((results) => results[s])));
	}
	return merged;
}

function mergeOneSymbol(results: PerSymbolResult[]): PerSymbolResult {
	const symbolName = results[0].symbolName;
	const byDefinition = new Map<
		string,
		{ declaration: AnswerDeclaration; referenceKeys: Set<string> }
	>();
	let anonymous = 0;
	const positionKey = (l: AnswerLocation) =>
		`${l.filePath}:${l.line}:${l.column}`;
	const addDeclaration = (declaration: AnswerDeclaration) => {
		const key = declaration.definition
			? positionKey(declaration.definition)
			: `(no definition #${anonymous++})`;
		let entry = byDefinition.get(key);
		if (entry === undefined) {
			entry = {
				declaration: { definition: declaration.definition, references: [] },
				referenceKeys: new Set(),
			};
			byDefinition.set(key, entry);
		}
		for (const reference of declaration.references ?? []) {
			const referenceKey = positionKey(reference);
			if (entry.referenceKeys.has(referenceKey)) continue;
			entry.referenceKeys.add(referenceKey);
			entry.declaration.references.push(reference);
		}
	};
	const unsearchedByKey = new Map<string, AnswerLocation>();
	for (const result of results) {
		if (result.status === "found") {
			addDeclaration({
				definition: result.definition,
				references: result.references,
			});
		} else if (result.status === "multiple") {
			for (const declaration of result.declarations) {
				addDeclaration(declaration);
			}
			for (const position of result.unsearched) {
				unsearchedByKey.set(positionKey(position), position);
			}
		}
	}
	for (const key of byDefinition.keys()) {
		unsearchedByKey.delete(key);
	}
	const declarations = [...byDefinition.values()].map(
		(entry) => entry.declaration,
	);
	const unsearched = [...unsearchedByKey.values()];
	if (declarations.length + unsearched.length > 1) {
		return { symbolName, status: "multiple", declarations, unsearched };
	}
	if (declarations.length === 1) {
		return {
			symbolName,
			status: "found",
			definition: declarations[0].definition,
			references: declarations[0].references,
		};
	}
	return (
		results.find((result) => result.status === "ambiguous") ?? {
			symbolName,
			status: "not-found",
		}
	);
}

/** Total reference lines shown; split across however many symbols were found. */
const REFERENCE_DISPLAY_CAP = 40;

/**
 * The guard's central bargain: intercept a search only when ts-surgeon has
 * something better to say. A name with no project declaration is not a
 * TypeScript symbol — a CSS-module class, a string literal, a name from an
 * untyped dependency — and text search is the right tool for it. Answering
 * anyway is how the guard strands an agent: it blocks the grep, asks for a
 * disambiguation, and leads nowhere.
 *
 * Every status that renders real content has to be listed here. When
 * find_references began answering ambiguous names instead of erroring, the new
 * "multiple" result was a complete answer that this predicate did not recognize,
 * so the hook would have thrown it away and let the grep run. Also pinned by
 * hook-answer.e2e.test.ts.
 */
export function isAnswerable(results: PerSymbolResult[]): boolean {
	// Every hunted name needs real references. An "ambiguous" result is only a
	// candidate list asking for a targetFilePath, and a name with no declaration
	// still has text hits the grep would have shown; answering either blocks the
	// search and hands back less than it would have found (observed
	// 2026-12-05: a two-file import pair came back as "2 declarations, pass
	// targetFilePath" in place of the grep's matches).
	return (
		results.length > 0 &&
		results.every((r) => r.status === "found" || r.status === "multiple")
	);
}

/** Renders per-symbol find_references output as the hook's answer. */
export function formatSearchAnswer(
	tsconfigPath: string,
	results: PerSymbolResult[],
): string {
	const names = results.map((r) => `'${r.symbolName}'`).join(", ");
	const plural = results.length > 1 ? "s" : "";
	const lines: string[] = [
		`ts-surgeon: this search hunts the identifier${plural} ${names}, so the hook ran find_references for you (AST-accurate: no comment/string false hits; aliased imports and re-exports included).`,
	];
	// "multiple" prints reference lists too, so it draws on the same display
	// budget — leaving it out would give a two-declaration answer the whole cap.
	const foundCount = results.filter(
		(r) => r.status === "found" || r.status === "multiple",
	).length;
	const perSymbolCap = Math.max(
		5,
		Math.floor(REFERENCE_DISPLAY_CAP / Math.max(1, foundCount)),
	);
	const loc = (l: AnswerLocation) =>
		`${l.filePath}:${l.line}:${l.column}  ${l.text}`;
	for (const result of results) {
		if (results.length > 1) {
			lines.push(`── ${result.symbolName}`);
		}
		if (result.status === "found") {
			lines.push(
				result.definition
					? `Definition: ${loc(result.definition)}`
					: "Definition: (not reported)",
			);
			if (result.references.length === 0) {
				lines.push(
					`References: none — nothing else in the project references '${result.symbolName}'.`,
				);
			} else {
				lines.push(`References (${result.references.length}):`);
				for (const ref of result.references.slice(0, perSymbolCap)) {
					lines.push(`  ${loc(ref)}`);
				}
				if (result.references.length > perSymbolCap) {
					lines.push(
						`  … and ${result.references.length - perSymbolCap} more; run the command below for the full list.`,
					);
				}
			}
		} else if (result.status === "multiple") {
			const total = result.declarations.length + result.unsearched.length;
			lines.push(
				`${total} declarations share this name — a text search would have conflated them:`,
			);
			// The cap is per declaration here, not per symbol: several declarations
			// each with references is exactly the case that would blow past it.
			const perDeclarationCap = Math.max(
				3,
				Math.floor(perSymbolCap / Math.max(1, result.declarations.length)),
			);
			result.declarations.forEach((declaration, index) => {
				lines.push(
					`  ${index + 1}. ${
						declaration.definition
							? loc(declaration.definition)
							: "(definition not reported)"
					}`,
				);
				const references = declaration.references ?? [];
				if (references.length === 0) {
					lines.push("     References: none");
					return;
				}
				lines.push(`     References (${references.length}):`);
				for (const ref of references.slice(0, perDeclarationCap)) {
					lines.push(`       ${loc(ref)}`);
				}
				if (references.length > perDeclarationCap) {
					lines.push(
						`       … and ${references.length - perDeclarationCap} more.`,
					);
				}
			});
			for (const position of result.unsearched) {
				lines.push(`  - ${loc(position)}  (not reference-searched)`);
			}
			lines.push(
				`  Pass --position to target one: call find_references --tsconfig-path ${tsconfigPath} --target-file-path <file> --position.line <n> --position.column <n>`,
			);
		} else if (result.status === "ambiguous") {
			lines.push(
				`Multiple declarations — a text search would have conflated them. ${result.message}`,
			);
		} else {
			lines.push(
				`No project declaration named '${result.symbolName}' — likely external (a library symbol) or text-only. Grep specific files by name if you need raw mentions; that is always allowed.`,
			);
		}
	}
	lines.push(
		"Run this lookup directly next time:",
		`  npx -y @commoncurriculum/ts-surgeon call find_references --tsconfig-path ${tsconfigPath} --symbol-name ${results[0]?.symbolName ?? "<name>"}`,
		"Free-text/regex searches and greps over explicitly named files are never intercepted.",
	);
	return lines.join("\n");
}

/**
 * Hard ceiling for the in-hook find_references child process. The grep being
 * intercepted would return in about a second, so an answer is only worth a
 * few seconds' wait — beyond that, stalling the agent and then failing open
 * is strictly worse than letting the grep run. Projects that load slowly but
 * are worth answering can raise TS_SURGEON_ANSWER_TIMEOUT_MS.
 */
const ANSWER_TIMEOUT_MS = Number(
	process.env.TS_SURGEON_ANSWER_TIMEOUT_MS ?? "10000",
);

/**
 * The JS runtime that runs the CLI child process. Under Node, process.execPath
 * is the node binary. Under Bun that is not reliable: inside a compiled
 * executable (opencode ships as one) process.execPath is the host app's own
 * binary, which ignores script arguments — spawning it would print the app's
 * banner instead of running the CLI. Resolve a real runtime from PATH via
 * Bun.which instead (node first: the CLI targets node). undefined → fail open.
 */
export function resolveCliRuntime(): string | undefined {
	if (typeof process.versions.bun !== "string") {
		return process.execPath;
	}
	const which = (globalThis as { Bun?: { which?(bin: string): string | null } })
		.Bun?.which;
	return which?.("node") ?? which?.("bun") ?? undefined;
}

/**
 * How the answerer reaches the full CLI for the expensive tier.
 *
 * Normally that is this package's own dist entry, run by the current runtime.
 * The compiled guard binary has no dist on disk — it is one executable — so it
 * falls back to npx, which is affordable here and only here: this path already
 * parses the whole project and costs seconds, so npx's own overhead is noise.
 * Deliberately unpinned, because reading the version means reading package.json
 * at runtime, which does not exist inside the binary either.
 */
function resolveBatchInvocation(
	batchArgs: string[],
): { command: string; args: string[] } | undefined {
	let cliEntry: string | undefined;
	try {
		cliEntry = fileURLToPath(new URL("../../index.js", import.meta.url));
	} catch {
		cliEntry = undefined;
	}
	if (cliEntry !== undefined && existsSync(cliEntry)) {
		const runtime = resolveCliRuntime();
		if (runtime !== undefined) {
			return { command: runtime, args: [cliEntry, ...batchArgs] };
		}
	}
	return {
		command: "npx",
		args: ["-y", "@commoncurriculum/ts-surgeon", ...batchArgs],
	};
}

/**
 * The real answerer: locate the nearest tsconfig above the searched path,
 * then run this package's own CLI (`batch` of find_references calls — one
 * parsed project serves every symbol) in a child process with a time budget.
 * The answer stands when at least one symbol resolved (or was ambiguous —
 * the candidate list is itself an answer); symbols with no project
 * declaration are reported as such. Zero resolvable symbols, no tsconfig, no
 * built CLI, crash, or timeout → ok:false, and the caller lets the search
 * run.
 */
export const answerSearchViaCli: SearchAnswerer = async (req) => {
	if (req.symbolNames.length === 0) {
		return { ok: false };
	}
	let rootDir = existsSync(req.cwd) ? req.cwd : process.cwd();
	if (req.searchRoot !== undefined) {
		// Reduce globs ("src/**/*.ts") and file paths to a directory to walk up
		// from; fall back to the session cwd when it does not exist.
		let dir = path.resolve(rootDir, req.searchRoot.split(/[*?[]/)[0]);
		if (hasFileExtension(dir)) {
			dir = path.dirname(dir);
		}
		while (dir !== path.dirname(dir) && !existsSync(dir)) {
			dir = path.dirname(dir);
		}
		if (existsSync(dir)) {
			rootDir = dir;
		}
	}
	const tsconfigPath = findNearestTsconfig(rootDir);
	if (tsconfigPath === undefined) {
		return { ok: false };
	}
	// A solution-style config includes no sources of its own; batching against
	// it alone parses an empty project. Fan the batch out across the referenced
	// projects, the same default the CLI applies. Imported dynamically so the
	// TypeScript compiler (which the reader needs for commented JSON) loads
	// only on this already-expensive path, never on the hook's fast path — and
	// a compiled guard that cannot resolve it keeps the single-config floor.
	let targets = [tsconfigPath];
	try {
		const { solutionReferences } = await import("../solution-references.js");
		const references = solutionReferences(tsconfigPath).filter((reference) =>
			existsSync(reference),
		);
		if (references.length > 0) {
			targets = references;
		}
	} catch {
		// Single-config behavior is the safe floor.
	}
	const ops = targets.flatMap((target) =>
		req.symbolNames.map((symbolName) => ({
			tool: "find_references",
			params: { tsconfigPath: target, symbolName },
		})),
	);
	const batchArgs = [
		"batch",
		"--continue-on-error",
		"--params",
		JSON.stringify(ops),
	];
	const invocation = resolveBatchInvocation(batchArgs);
	if (invocation === undefined) {
		return { ok: false };
	}
	let stdout: string;
	try {
		stdout = execFileSync(invocation.command, invocation.args, {
			encoding: "utf-8",
			timeout: ANSWER_TIMEOUT_MS,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
			// Run where the guarded project is, not wherever the harness happened
			// to start. It decides which node_modules npx resolves against, so the
			// wrong cwd can mean a surprise network install of a different version.
			cwd: rootDir,
		});
	} catch (error) {
		// batch exits 1 when any op errored but still prints the full array;
		// a timeout or crash leaves nothing parseable and fails open below.
		const out = (error as { stdout?: unknown }).stdout;
		if (typeof out !== "string" || out === "") {
			return { ok: false };
		}
		stdout = out;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return { ok: false };
	}
	if (!Array.isArray(parsed) || parsed.length !== ops.length) {
		return { ok: false };
	}
	// The batch ran the symbols once per target project, in op order; slice per
	// project, map each slice back onto the symbols, then merge across projects.
	const perProject: PerSymbolResult[][] = [];
	for (let i = 0; i < targets.length; i++) {
		const mapped = mapBatchResults(
			req.symbolNames,
			parsed.slice(
				i * req.symbolNames.length,
				(i + 1) * req.symbolNames.length,
			),
		);
		if (mapped === undefined) {
			return { ok: false };
		}
		perProject.push(mapped);
	}
	const results = mergeProjectSymbolResults(perProject);
	if (!isAnswerable(results)) {
		return { ok: false };
	}
	return { ok: true, text: formatSearchAnswer(tsconfigPath, results) };
};
