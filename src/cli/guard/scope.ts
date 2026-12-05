/**
 * Stage 4 of the guard pipeline: is this search aimed at project TS/JS
 * sources at all? Explicit --include/--glob/--type filters win; otherwise
 * the path arguments decide. "unknown" (bare directories, no paths) counts
 * as source — that is where project code lives.
 */

const SOURCE_EXTENSIONS = [
	"ts",
	"tsx",
	"mts",
	"cts",
	"js",
	"jsx",
	"mjs",
	"cjs",
];

/** `ts|tsx|…`, for regexes that need the source extensions inline. */
export const SOURCE_EXT_ALTERNATION = SOURCE_EXTENSIONS.join("|");

export const SOURCE_EXT_RE = new RegExp(`\\.(${SOURCE_EXT_ALTERNATION})\\b`);

const SOURCE_EXTS = new Set(SOURCE_EXTENSIONS);

export const RG_SOURCE_TYPES = new Set([
	"ts",
	"typescript",
	"js",
	"javascript",
]);

/** Directory names that never hold project TS/JS sources worth guarding. */
const NON_SOURCE_DIRS = new Set([
	"docs",
	"doc",
	"documentation",
	"logs",
	"log",
	"tmp",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"vendor",
	".git",
	"etc",
	"var",
	"usr",
	"opt",
	"proc",
	"sys",
	"dev",
]);

/**
 * True when ANY segment of the path is a directory project sources do not live
 * in. Unlike isNonSourcePath (which looks at the top segment and lets a `.ts`
 * extension win), this is about write targets: `dist/index.js` and
 * `build/out.ts` are generated artifacts, not code an agent should be steered
 * away from rewriting.
 */
export function hasGeneratedOrVendoredSegment(p: string): boolean {
	return p.split("/").some((segment) => NON_SOURCE_DIRS.has(segment));
}

export function hasFileExtension(p: string): boolean {
	return /\.[A-Za-z0-9]{1,8}$/.test(p) || SOURCE_EXT_RE.test(p);
}

export function isNonSourcePath(p: string): boolean {
	// Vendored code anywhere in the path wins, even for .ts files: greps into
	// node_modules are library spelunking (mined from real transcripts,
	// 2026-07-20) — the project's AST tools have nothing to say there.
	const segments = p.split("/");
	if (segments.includes("node_modules") || segments.includes(".git")) {
		return true;
	}
	if (SOURCE_EXT_RE.test(p)) {
		return false;
	}
	const top = p.replace(/^\.?\//, "").split("/")[0];
	return NON_SOURCE_DIRS.has(top) || hasFileExtension(p);
}

/** A path token that names one concrete file (an extension, no glob chars). */
export function isExplicitFile(p: string): boolean {
	return !/[*?[]/.test(p) && hasFileExtension(p);
}

/** Extensions a glob names: `*.ex` → [ex]; `*.{ts,ex}` → [ts, ex]. */
function globExtensions(glob: string): string[] {
	const braces = /\.\{([^}]*)\}$/.exec(glob);
	if (braces) {
		return braces[1].split(",").map((ext) => ext.trim().replace(/^\./, ""));
	}
	const single = /\.([A-Za-z0-9]{1,8})$/.exec(glob);
	return single ? [single[1]] : [];
}

/**
 * What an --include/--glob/--type filter lets through:
 * - "none": no filter, or one that names no extension (`src/**`), so the paths
 *   decide;
 * - "source-only": TS/JS and nothing else;
 * - "mixed": other files too, whose hits find_references cannot return.
 */
export function filterCoverage(inv: {
	includeGlobs: string[];
	rgTypes: string[];
}): "none" | "source-only" | "mixed" {
	const globExts = inv.includeGlobs.map(globExtensions);
	const selectsOther =
		globExts.some((exts) =>
			exts.some((ext) => !SOURCE_EXTS.has(ext.toLowerCase())),
		) ||
		// `--type-add 'tsx:*.tsx' -t tsx` names a custom type after its extension.
		inv.rgTypes.some((t) => !RG_SOURCE_TYPES.has(t) && !SOURCE_EXTS.has(t));
	if (selectsOther) {
		return "mixed";
	}
	const narrowed =
		(globExts.length > 0 || inv.rgTypes.length > 0) &&
		globExts.every((exts) => exts.length > 0);
	return narrowed ? "source-only" : "none";
}

export type SearchScope = "source" | "non-source" | "unknown";

export function resolveSearchScope(inv: {
	includeGlobs: string[];
	rgTypes: string[];
	paths: string[];
}): SearchScope {
	const filterSource =
		inv.includeGlobs.some((g) => SOURCE_EXT_RE.test(g)) ||
		inv.rgTypes.some((t) => RG_SOURCE_TYPES.has(t));
	// A glob only narrows scope away from sources when it names a concrete
	// non-source extension; wildcards like `*.*` or `src/**` cover sources too.
	const filterNeutral = inv.includeGlobs.some(
		(g) => !SOURCE_EXT_RE.test(g) && !/\.[A-Za-z0-9]{1,8}$/.test(g),
	);
	// Every searched path being non-source beats an --include='*.ts' filter:
	// a source-extension glob inside node_modules is still library spelunking
	// (mined from a real transcript, 2026-07-20).
	if (inv.paths.length > 0 && inv.paths.every(isNonSourcePath)) {
		return "non-source";
	}
	if (filterSource) {
		return "source";
	}
	if (
		(inv.includeGlobs.length > 0 || inv.rgTypes.length > 0) &&
		!filterNeutral
	) {
		return "non-source";
	}
	if (inv.paths.some((p) => SOURCE_EXT_RE.test(p))) {
		return "source";
	}
	return "unknown";
}
