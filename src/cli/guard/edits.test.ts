import { describe, expect, it } from "vitest";
import { detectSourceRewrite, type EditEnvironment } from "./edits.js";

/**
 * The write-effect corpus. Every entry that BLOCKS must perform a real edit of
 * project TS/JS; every entry that ALLOWS must be something an agent legitimately
 * does. Over-blocking is as much a bug as under-blocking: an agent that cannot
 * write a new file learns to distrust the guard wholesale.
 */

/** No file exists — the default for command shapes that do not depend on disk. */
const emptyDisk: EditEnvironment = { cwd: "/repo", exists: () => false };

function diskWith(...files: string[]): EditEnvironment {
	const present = new Set(files);
	return { cwd: "/repo", exists: (p) => present.has(p) };
}

describe("detectSourceRewrite", () => {
	it("blocks in-place stream editors across sources", () => {
		for (const command of [
			"sed -i 's/oldName/newName/g' src/utils.ts src/app.ts",
			"sed -i '' 's/a/b/' lib/*.tsx",
			"perl -pi -e 's/foo/bar/' src/index.js src/main.js",
			"find src -name '*.ts' | xargs sed -i 's/a/b/'",
			"git ls-files 'src/*.ts' | xargs perl -pi -e 's/a/b/'",
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBe(
				"stream-editor",
			);
		}
	});

	// One file is an ordinary edit: the harness's edit tool and `sed -i` on it
	// carry the same risk, and blocking it only taught agents to ignore the hook.
	it("lets a rewrite of exactly one source file through", () => {
		for (const command of [
			"sed -i 's/oldName/newName/g' src/utils.ts",
			"sed -i '' 's/a/b/' lib/component.tsx",
			"perl -pi -e 's/foo/bar/' src/index.js",
			`python3 -c "import pathlib; p=pathlib.Path('f.ts'); p.write_text(p.read_text().replace('a','b'))"`,
			`node --eval "const s=fs.readFileSync('src/x.ts','utf8'); fs.writeFileSync('src/x.ts', s.replace('a','b'))"`,
			`python3 <<'EOF'\nimport pathlib\np = pathlib.Path('src/x.ts')\np.write_text(p.read_text().replace('a','b'))\nEOF`,
			`node -e "fs.writeFileSync('a.json', x); fs.writeFileSync('src/x.ts', fs.readFileSync('src/x.ts','utf8').replace('a','b'))"`,
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBeUndefined();
		}
	});

	// Defect report, 2026-07-29: after the sed denial, the identical edit
	// succeeded via python3 on the FIRST attempt. Blocking binaries selects for
	// the nearest undetected interpreter, so the rule is the effect instead.
	it("blocks read-substitute-write one-liners in any interpreter", () => {
		for (const command of [
			`python3 -c "import pathlib\nfor p in pathlib.Path('src').rglob('*.ts'): p.write_text(p.read_text().replace('a','b'))"`,
			`node -e "fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace(/a/g,'b'))"`,
			`node --eval "for (const f of ['src/x.ts','src/y.ts']) fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('a','b'))"`,
			`ruby -e "Dir.glob('**/*.ts').each { |f| File.write(f, File.read(f).gsub('x','y')) }"`,
			`php -r "foreach (['a.ts','b.ts'] as $f) file_put_contents($f, str_replace('x','y', file_get_contents($f)));"`,
			`bun -e "await Bun.write(p, (await Bun.file(p).text()).replace(a,b))"`,
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBe(
				"interpreter",
			);
		}
	});

	it("leaves interpreter one-liners that are not source rewrites alone", () => {
		for (const command of [
			// Read-only.
			`python3 -c "import pathlib; print(pathlib.Path('f.ts').read_text())"`,
			// Rewrites a file that is plainly not TS/JS.
			`python3 -c "import pathlib; p=pathlib.Path('package.json'); p.write_text(p.read_text().replace('a','b'))"`,
			`node -e "fs.writeFileSync('notes.md', fs.readFileSync('notes.md','utf8').replace('a','b'))"`,
			// Generating a file, not rewriting one.
			`node -e "fs.writeFileSync('src/generated.ts', template)"`,
			// Transforms and PRINTS — nothing is written back. Caught in review
			// (2026-07-29): a bare `.write(` in the write-API pattern made
			// process.stdout.write look like a file write.
			`node -e "process.stdout.write(fs.readFileSync('x.ts','utf8').replace(/a/g,'b'))"`,
			`python3 -c "import pathlib; print(pathlib.Path('f.ts').read_text().replace('a','b'))"`,
			// Not an eval at all.
			"node scripts/codemod.js",
			"python3 -m pytest",
			// Extracts FROM a source file INTO a non-source one. The command names
			// a .ts because it reads one; the file it rewrites is a .json.
			`node -e "fs.writeFileSync('data.json', fs.readFileSync('src/a.ts','utf8').replace(/x/g,'y'))"`,
			`python3 -c "open('out.json','w').write(open('src/a.ts').read().replace('x','y'))"`,
			// Several writes are fine when every destination is proven non-source.
			`node -e "const s=fs.readFileSync('src/a.ts','utf8'); fs.writeFileSync('names.json', s.replace(/x/g,'y')); fs.writeFileSync('raw.txt', s)"`,
			// Read-mode open() whose FILENAME merely ends in w/a — the mode has
			// to be its own argument, or these transforms-that-print get blocked
			// (caught in review, 2026-07-31).
			`python3 -c "print(open('Main.java').read().replace('x','y'))"`,
			`python3 -c "s=open('schema.prisma').read().replace('x','y'); print(s)"`,
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBeUndefined();
		}
	});

	// The eval flag does not have to be its own token, and a heredoc carries
	// the program with no eval flag at all — both are the same edit as
	// `sed -i`, sitting in plain sight in the command string.
	it("blocks attached eval flags and heredoc-fed interpreters", () => {
		for (const command of [
			`node --eval="for (const f of ['src/x.ts','src/y.ts']) fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('a','b'))"`,
			`python3 -c"for f in ['src/x.ts','src/y.ts']: open(f,'w').write(open(f).read().replace('a','b'))"`,
			`python3 <<'EOF'\nimport pathlib\nfor p in pathlib.Path('src').glob('*.ts'):\n  p.write_text(p.read_text().replace('a','b'))\nEOF`,
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBe(
				"interpreter",
			);
		}
	});

	// A `>` inside quotes is prose, not a redirect. Only the quote-aware
	// tokenizer can tell, and a raw-regex scan blocked the exact commit
	// message an agent writes after using this package's own rename tools
	// (caught in review, 2026-07-31).
	it("leaves quoted arrows and quoted paths alone", () => {
		const disk = diskWith("/repo/src/index.ts");
		for (const command of [
			`git commit -m "refactor: move foo -> src/index.ts"`,
			`gh pr create --body "renamed a.ts -> src/index.ts"`,
			`node -e "console.log(items.map(i => 'src/index.ts'))"`,
			`echo "output goes to > src/index.ts eventually"`,
		]) {
			expect(detectSourceRewrite(command, disk), command).toBeUndefined();
		}
	});

	// The narrowing above presents its harmless target; these make sure it cannot
	// be used to smuggle a second write past the check.
	it("still blocks when a non-source write is not the only write", () => {
		for (const command of [
			// The .json write is real, and would be the only literal target found —
			// but it is not the only write, and the other one rewrites a source file.
			`node -e "fs.writeFileSync('a.json', x); for (const f of ['src/x.ts','src/y.ts']) fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('a','b'))"`,
			// A variable-target write with a harmless non-source path elsewhere in
			// the command (caught in review, 2026-07-30): the .json must not vouch
			// for a destination the guard cannot see.
			`node -e "const f=require('./cfg.json').target; fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('a','b'))"`,
			`python3 -c "import sys, pathlib; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text().replace('a','b'))" out.json`,
		]) {
			expect(detectSourceRewrite(command, emptyDisk), command).toBe(
				"interpreter",
			);
		}
	});

	it("blocks redirects and tee that replace a source file which already exists", () => {
		const disk = diskWith("/repo/src/app.ts", "/repo/lib/util.js");
		for (const command of [
			"cat > src/app.ts <<'EOF'\nexport const a = 1;\nEOF",
			"echo 'export const a = 1' > src/app.ts",
			"printf '%s' \"$body\" >> src/app.ts",
			"cat template.ts | tee lib/util.js",
			"cat template.ts | tee -a lib/util.js",
		]) {
			expect(detectSourceRewrite(command, disk), command).toBe("overwrite");
		}
	});

	// The block message says this check is a policy decision, not a sandbox.
	// These are the shapes that prove it: a command string cannot reveal what an
	// arbitrary program writes. They are pinned so nobody reads the corpus above
	// as a coverage claim — if one of them ever becomes detectable, this test
	// should fail and be rewritten, not deleted.
	it("does not pretend to catch writes it cannot see from a command string", () => {
		const disk = diskWith("/repo/src/app.ts");
		for (const command of [
			"python3 scripts/codemod.py", // the same edit, one file away
			"bash scripts/rename.sh",
			"make refactor",
			"git apply rename.patch",
			"patch -p1 < rename.diff",
			"./bin/my-compiled-codemod",
		]) {
			expect(detectSourceRewrite(command, disk), command).toBeUndefined();
		}
	});

	it("allows writes that create something new or target generated output", () => {
		const disk = diskWith("/repo/src/app.ts");
		for (const command of [
			// The file does not exist yet: writing new code is not hand-editing code.
			"cat > src/brand-new.ts <<'EOF'\nexport const a = 1;\nEOF",
			// Build output, not project source.
			"esbuild src/app.ts > dist/bundle.js",
			"cp x.ts node_modules/pkg/index.js",
			// Redirects that are not file targets, or not source files.
			"pnpm test > /tmp/out.txt 2>&1",
			"sed 's/foo/bar/' src/app.ts > /tmp/out.txt",
			"grep -rn foo src/ 2>/dev/null",
			"node dist/index.js list >&2",
		]) {
			expect(detectSourceRewrite(command, disk), command).toBeUndefined();
		}
	});
});
