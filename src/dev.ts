// Projects: git working trees under the person's project folders, their worktrees and their
// rebuildable build output. Git decides what's safe: only clean, pushed work is ever offered.
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { exists, pool, type Env } from "./env";
import { duBytes } from "./readers";
import type { Item } from "./model";

/** Build output a project can make again, and how. */
export const BUILD_DIRS: { name: string; sibling?: string; contains?: string; label: string; rebuild: string }[] = [
	{ name: "node_modules", sibling: "package.json", label: "Node packages", rebuild: "bun install (or npm/pnpm install)" },
	{ name: ".venv", contains: "pyvenv.cfg", label: "Python environment", rebuild: "uv sync" },
	{ name: "venv", contains: "pyvenv.cfg", label: "Python environment", rebuild: "uv sync / pip install" },
	{ name: "target", sibling: "Cargo.toml", label: "Rust build", rebuild: "cargo build" },
	{ name: ".next", sibling: "package.json", label: "Next.js build", rebuild: "the next build" },
	{ name: ".turbo", label: "Turborepo cache", rebuild: "the next build" },
	{ name: ".nuxt", label: "Nuxt build", rebuild: "the next build" },
	{ name: ".svelte-kit", label: "SvelteKit build", rebuild: "the next build" },
	{ name: ".parcel-cache", label: "Parcel cache", rebuild: "the next build" },
	{ name: "build.noindex", label: "Build output", rebuild: "the next build" },
	{ name: "DerivedData", label: "Xcode build", rebuild: "the next Xcode build" },
	{ name: ".gradle", sibling: "settings.gradle", label: "Gradle cache", rebuild: "the next build" },
];

/** Apps that create worktrees and track them: removing one behind their back breaks their record. */
export const WORKTREE_APPS: { name: string; test: (path: string) => boolean }[] = [
	{ name: "T3 Code", test: (p) => /\/worktrees\/[^/]+\/t3-[0-9a-f]{6,}/.test(p) },
	{ name: "Orca", test: (p) => p.includes("/orca/workspaces/") },
	{ name: "Conductor", test: (p) => p.includes("/conductor/workspaces/") },
	{ name: "Claude Code", test: (p) => p.includes("/.claude/worktrees/") },
];

const SKIP = new Set(["node_modules", ".git", ".venv", "venv", "target", "Library", ".Trash", "build", "dist"]);

export type TreeInfo = {
	path: string;
	repo: string;
	main: boolean;
	branch: string;
	clean: boolean;
	changes: number;
	pushed: boolean;
	merged: boolean;
	gone: boolean;
	stashes: number;
	lastActive: number;
	bytes: number;
};

const git = async (env: Env, cwd: string, args: string[]) => env.exec(["/usr/bin/git", "-C", cwd, ...args], { timeout: 30_000, env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });

/** Git working trees under the roots (not inside other trees). */
export async function findTrees(roots: string[], maxDepth = 4): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string, depth: number) => {
		if (await exists(join(dir, ".git"))) {
			out.push(dir);
			return;
		}
		if (depth >= maxDepth) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) await walk(join(dir, e.name), depth + 1);
	};
	for (const r of roots) await walk(r, 0);
	return [...new Set(out)].sort();
}

/** What git says about one working tree. Read-only: no fetch, no optional locks. */
export async function treeInfo(env: Env, path: string): Promise<TreeInfo | undefined> {
	let gitPath = join(path, ".git");
	let main = true;
	let repo = path;
	let gitDir = gitPath;
	try {
		const st = await lstat(gitPath);
		if (st.isFile()) {
			main = false;
			const m = (await readFile(gitPath, "utf8")).match(/gitdir:\s*(.+)/);
			gitDir = m ? m[1]!.trim() : gitPath;
			// <repo>/.git/worktrees/<name>
			repo = gitDir.includes("/.git/worktrees/") ? gitDir.slice(0, gitDir.indexOf("/.git/worktrees/")) : dirname(gitDir);
		}
	} catch {
		return undefined;
	}
	const status = await git(env, path, ["status", "--porcelain"]);
	if (status.code !== 0) return undefined;
	const changes = status.stdout.split("\n").filter(Boolean).length;
	const branch = (await git(env, path, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
	const contains = await git(env, path, ["branch", "-r", "--contains", "HEAD"]);
	const pushed = contains.code === 0 && contains.stdout.trim().length > 0;
	const head = (await git(env, path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).stdout.trim() || "origin/main";
	const merged = (await git(env, path, ["merge-base", "--is-ancestor", "HEAD", head])).code === 0;
	const track = branch && branch !== "HEAD" ? (await git(env, path, ["for-each-ref", "--format=%(upstream:track)", `refs/heads/${branch}`])).stdout.trim() : "";
	const stashList = (await git(env, path, ["stash", "list"])).stdout;
	const stashes = stashList.split("\n").filter((l) => branch && (l.includes(`On ${branch}:`) || l.includes(`WIP on ${branch}:`))).length;
	const commitTime = Number((await git(env, path, ["log", "-1", "--format=%ct"])).stdout.trim()) * 1000 || 0;
	let indexTime = 0;
	try {
		indexTime = (await stat(join(gitDir, "index"))).mtimeMs;
	} catch {}
	return { path, repo, main, branch, clean: changes === 0, changes, pushed, merged, gone: track === "[gone]", stashes, lastActive: Math.max(commitTime, indexTime), bytes: 0 };
}

/** Build output folders in a working tree, a few levels deep (monorepo packages). */
export async function findBuildDirs(tree: string, maxDepth = 3): Promise<{ path: string; spec: (typeof BUILD_DIRS)[number] }[]> {
	const out: { path: string; spec: (typeof BUILD_DIRS)[number] }[] = [];
	const walk = async (dir: string, depth: number) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const names = new Set(entries.map((e) => e.name));
		for (const e of entries) {
			if (!e.isDirectory()) continue;
			const spec = BUILD_DIRS.find((b) => b.name === e.name);
			const p = join(dir, e.name);
			if (spec) {
				if (spec.sibling && !names.has(spec.sibling)) continue;
				if (spec.contains && !(await exists(join(p, spec.contains)))) continue;
				out.push({ path: p, spec });
				continue;
			}
			if (depth < maxDepth && !e.name.startsWith(".") && !SKIP.has(e.name)) await walk(p, depth + 1);
		}
	};
	await walk(tree, 0);
	return out;
}

/** Processes' working folders: a worktree a terminal or agent sits in is in use. */
export async function processCwds(env: Env): Promise<string[]> {
	const r = await env.exec(["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fn"], { timeout: 20_000 });
	return r.stdout
		.split("\n")
		.filter((l) => l.startsWith("n/"))
		.map((l) => l.slice(1));
}

export async function scanProjects(env: Env, roots: string[], progress: (text: string) => void): Promise<{ items: Item[]; trees: TreeInfo[] }> {
	const paths = await findTrees(roots);
	progress(`Checking ${paths.length} git working trees`);
	const cwds = await processCwds(env);
	const trees = (await pool(paths, 6, (p) => treeInfo(env, p))).filter((t): t is TreeInfo => !!t);
	const items: Item[] = [];
	await pool(trees, 4, async (t) => {
		t.bytes = await duBytes(env, t.path);
		const inUse = cwds.some((c) => c === t.path || c.startsWith(t.path + "/"));
		const project = basename(t.repo);
		const name = t.main ? project : `${project}/${relative(dirname(t.path), t.path)}`;
		if (!t.main) {
			items.push({
				id: `dev:worktree:${t.path}`,
				kind: "worktree",
				owner: "dev",
				title: name,
				path: t.path,
				volume: "",
				bytes: t.bytes,
				restore: t.pushed ? "rebuild" : "irreplaceable",
				modified: t.lastActive,
				usage: [{ source: "git", last: t.lastActive }],
				notes: [],
				removal: { kind: "worktree", repo: t.repo },
				meta: {
					branch: t.branch,
					project,
					repo: t.repo,
					clean: t.clean ? "1" : "",
					changes: String(t.changes),
					pushed: t.pushed ? "1" : "",
					merged: t.merged ? "1" : "",
					gone: t.gone ? "1" : "",
					stashes: String(t.stashes),
					inUse: inUse ? "1" : "",
					madeBy: WORKTREE_APPS.find((a) => a.test(t.path))?.name ?? "",
				},
			});
		}
		for (const b of await findBuildDirs(t.path)) {
			const bytes = await duBytes(env, b.path);
			if (bytes < 50e6) continue;
			items.push({
				id: `dev:build:${b.path}`,
				kind: "build",
				owner: "dev",
				title: `${name}: ${relative(t.path, b.path)}`,
				path: b.path,
				volume: "",
				bytes,
				restore: "rebuild",
				modified: t.lastActive,
				usage: [{ source: "git", last: t.lastActive }],
				notes: [b.spec.label],
				removal: { kind: "hold" },
				meta: { project, tree: t.path, rebuild: b.spec.rebuild, worktree: t.main ? "" : "1", inUse: inUse ? "1" : "" },
			});
		}
	});
	return { items, trees };
}
