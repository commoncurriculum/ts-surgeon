import { answerSearchViaTsgo } from "./cli/guard/answer-tsgo.js";
import { runHook } from "./cli/hook.js";
import { readStdinDefault } from "./cli/params.js";

/**
 * Entry point of the compiled guard binary (`ts-surgeon install`).
 *
 * The guard runs on every single tool call, so it must not pay for anything it
 * does not use: no tool registry, no ts-morph, no TypeScript compiler. It
 * reuses runHook so there is exactly one decision path shared with
 * `ts-surgeon hook`; only the entry differs. The expensive tier (an actual
 * find_references answer) runs tsgo as a child process, from answer-tsgo.ts.
 *
 * The work is wrapped in a function rather than left at the top level because
 * `bun build --compile` rejects top-level await.
 */

async function main(): Promise<number> {
	const command = process.argv[2];
	const err = { write: (chunk: string) => process.stderr.write(chunk) };
	return await runHook(
		command === "--post" ? ["--post"] : [],
		readStdinDefault,
		err,
		answerSearchViaTsgo,
	);
}

main()
	.then((exitCode) => {
		process.exitCode = exitCode;
	})
	.catch(() => {
		// The guard must never break the harness: anything unexpected allows.
		process.exitCode = 0;
	});
