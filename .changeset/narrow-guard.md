---
"@commoncurriculum/ts-surgeon": minor
---

Narrow the guard to the cases where it is right, so agents stop tuning it out:

- Remove the PostToolUse "next time, use ts-surgeon" line after searches. `hook --post` is now a silent no-op for older installs, and `init --claude-hook` removes the retired entry.
- Never answer a search that also covers non-TS/JS code (an `--include`/`-g`/`-t` filter naming another language, or an unfiltered search of a tree holding Elixir, Python, Ruby, Go, … files). The search runs as typed.
- Let the search through when a hunted name only resolves to an ambiguous candidate list, instead of replacing the grep's hits with a list that asks for `targetFilePath`.
- Block text rewrites (`sed -i`, `perl -i`, interpreter scripts) only when they span more than one TS/JS file. A one-file edit goes through, and the block message points to the harness's file-edit tool for those.
