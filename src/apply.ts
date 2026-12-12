// Applying reviewed steps: each step's checks run right before it, and a failed check skips that
// step (with why) without stopping the others. Commands run as argv through the app's own program.
import { open, realpath, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { exists, treeBytes, type Env } from "./env";
import { holdPaths, linkBack, type HoldEntry } from "./hold";
import type { Check, Step } from "./model";
import { resolveProgram } from "./profiles/registry";
import type { Profile } from "./profiles/schema";

export type StepResult = { step: string; title: string; ok: boolean; message: string; bytes: number; hold?: HoldEntry; undo?: string[]; shared?: { keep: string; dup: string; bytes: number }[] };

export type ApplyContext = {
	env: Env;
	profiles: Profile[];
	/** Mount point for a path (the scan's volumes). */
	mountOf: (path: string) => string;
	holdDays: number;
	by: string;
	progress: (text: string, fraction: number) => void;
	/** Stop between steps when the plugin is asked to quit. */
	cancelled: () => boolean;
};

/** Open files and working folders of every process, read once per apply. */
async function openPaths(env: Env): Promise<string[]> {
	const r = await env.exec(["/usr/sbin/lsof", "-n", "-Fn"], { timeout: 60_000 });
	return r.stdout
		.split("\n")
		.filter((l) => l.startsWith("n/"))
		.map((l) => l.slice(1));
}

async function processNames(env: Env): Promise<Set<string>> {
	const r = await env.exec(["/bin/ps", "-axo", "comm"], { timeout: 10_000 });
	return new Set(
		r.stdout
			.split("\n")
			.slice(1)
			.map((l) => l.trim().split("/").pop()!)
			.filter(Boolean),
	);
}

/** Byte-for-byte comparison, 8 MB at a time. */
export async function sameBytes(a: string, b: string): Promise<boolean> {
	const [sa, sb] = await Promise.all([stat(a), stat(b)]);
	if (sa.size !== sb.size) return false;
	if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
	const fa = await open(a, "r");
	const fb = await open(b, "r");
	try {
		const size = 8 * 1024 * 1024;
		const ba = Buffer.alloc(size);
		const bb = Buffer.alloc(size);
		for (let pos = 0; pos < sa.size; pos += size) {
			const [ra, rb] = await Promise.all([fa.read(ba, 0, size, pos), fb.read(bb, 0, size, pos)]);
			if (ra.bytesRead !== rb.bytesRead || !ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
		}
		return true;
	} finally {
		await fa.close();
		await fb.close();
	}
}

const targets = (step: Step): string[] => {
	const op = step.op;
	switch (op.type) {
		case "hold":
			return op.paths;
		case "clone":
			return op.pairs.map((p) => p.dup);
		case "worktree-remove":
			return [op.path];
		case "move-link":
			return [op.from];
		case "tm-exclude":
			return [op.path];
		default:
			return [];
	}
};

const git = (env: Env, cwd: string, args: string[]) => env.exec(["/usr/bin/git", "-C", cwd, ...args], { timeout: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });

async function check(ctx: ApplyContext, step: Step, c: Check, cache: { open?: string[]; procs?: Set<string> }): Promise<string | undefined> {
	const { env } = ctx;
	switch (c.kind) {
		case "exists":
			for (const p of targets(step)) if (!(await exists(p))) return `${p} isn't there any more`;
			return;
		case "not-open": {
			cache.open ??= await openPaths(env);
			for (const p of targets(step)) {
				const hit = cache.open.find((o) => o === p || o.startsWith(p + "/"));
				if (hit) return `in use: ${hit}`;
			}
			return;
		}
		case "app-running":
		case "app-stopped": {
			cache.procs ??= await processNames(env);
			const profile = ctx.profiles.find((p) => p.id === c.arg);
			const running = (profile?.app?.processes ?? []).some((n) => cache.procs!.has(n));
			if (c.kind === "app-running" && !running) return `${profile?.name ?? c.arg} isn't running; start it and try again`;
			if (c.kind === "app-stopped" && running) return `${profile?.name ?? c.arg} is running; quit it and try again`;
			return;
		}
		case "installed": {
			if (step.op.type !== "command") return;
			const profile = ctx.profiles.find((p) => p.id === (step.op as { profile: string }).profile);
			return profile && (await resolveProgram(env, profile, c.arg ?? "")) ? undefined : `${c.arg} wasn't found`;
		}
		case "git-clean": {
			const path = targets(step)[0]!;
			const r = await git(env, path, ["status", "--porcelain"]);
			return r.code === 0 && !r.stdout.trim() ? undefined : "has uncommitted changes";
		}
		case "git-pushed": {
			const path = targets(step)[0]!;
			const r = await git(env, path, ["branch", "-r", "--contains", "HEAD"]);
			return r.code === 0 && r.stdout.trim() ? undefined : "has commits that aren't pushed";
		}
		case "same-bytes": {
			if (step.op.type !== "clone") return;
			for (const p of step.op.pairs) {
				const keep = await realpath(p.keep);
				const dup = await realpath(p.dup);
				if (!(await sameBytes(keep, dup))) return `${p.dup} differs from ${p.keep}`;
			}
			return;
		}
		case "free-space": {
			const r = await env.exec(["/bin/df", "-k", c.arg ?? "/"], { timeout: 10_000 });
			const free = Number(r.stdout.split("\n")[1]?.split(/\s+/)[3]) * 1024;
			return free > step.bytes * 1.1 ? undefined : "not enough room";
		}
	}
}

async function run(ctx: ApplyContext, step: Step): Promise<Omit<StepResult, "step" | "title">> {
	const { env } = ctx;
	const op = step.op;
	const now = env.now();
	const entryBase = { id: `${now.toString(36)}-${step.id}`, title: step.title, at: now, expires: now + ctx.holdDays * 86_400_000, by: ctx.by };
	switch (op.type) {
		case "hold": {
			const groups = new Map<string, string[]>();
			for (const p of op.paths) groups.set(ctx.mountOf(p), [...(groups.get(ctx.mountOf(p)) ?? []), p]);
			if (groups.size !== 1) throw new Error("Its files are on more than one drive.");
			const [[mount, paths]] = [...groups] as [[string, string[]]];
			const hold = await holdPaths(env, mount, paths, { ...entryBase, ...(op.after && { after: op.after }) });
			return { ok: true, message: "Moved to the holding area", bytes: hold.bytes, hold };
		}
		case "command": {
			const profile = ctx.profiles.find((p) => p.id === op.profile)!;
			const program = await resolveProgram(env, profile, op.argv[0]!);
			if (!program) throw new Error(`${op.argv[0]} wasn't found.`);
			const r = await env.exec([program, ...op.argv.slice(1)], { timeout: 15 * 60_000 });
			if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ") || `exit ${r.code}`);
			return { ok: true, message: (r.stdout.trim().split("\n").pop() ?? "Done").slice(0, 200), bytes: step.bytes };
		}
		case "clone": {
			let saved = 0;
			const shared: { keep: string; dup: string; bytes: number }[] = [];
			for (const p of op.pairs) {
				// Links resolve to the stored file (a Hugging Face snapshot points into blobs/).
				const keep = await realpath(p.keep);
				const dup = await realpath(p.dup);
				const before = await stat(dup);
				if (before.ino === (await stat(keep)).ino) {
					shared.push({ keep: p.keep, dup: p.dup, bytes: before.size });
					continue;
				}
				const tmp = `${dup}.ondisk-clone`;
				const r = await env.exec(["/bin/cp", "-c", "-p", keep, tmp], { timeout: 120_000 });
				if (r.code !== 0) throw new Error(`Couldn't clone ${dup}: ${r.stderr.trim()}`);
				await rename(tmp, dup);
				saved += before.blocks * 512;
				shared.push({ keep: p.keep, dup: p.dup, bytes: before.size });
			}
			return { ok: true, message: "Both copies now share the same blocks on disk", bytes: env.apparent ? step.bytes : saved, shared };
		}
		case "worktree-remove": {
			const r = await git(env, op.repo, ["worktree", "remove", op.path]);
			if (r.code !== 0) throw new Error(r.stderr.trim() || "git refused");
			return { ok: true, message: "Removed; the branch and its commits stay in the repository", bytes: step.bytes, undo: [`git -C ${op.repo} worktree add ${op.path} ${op.branch}`] };
		}
		case "move-link": {
			await mkdir(dirname(op.to), { recursive: true });
			if (await exists(op.to)) throw new Error(`${op.to} already exists.`);
			const r = await env.exec(["/bin/cp", "-Rp", op.from, op.to], { timeout: 60 * 60_000 });
			if (r.code !== 0) throw new Error(r.stderr.trim() || "copy failed");
			const [a, b] = await Promise.all([treeBytes({ apparent: true }, op.from), treeBytes({ apparent: true }, op.to)]);
			if (a !== b) throw new Error("The copy doesn't match the original; the original was left in place.");
			const hold = await holdPaths(env, ctx.mountOf(op.from), [op.from], { ...entryBase, title: `${entryBase.title} (original)` });
			await linkBack(op.from, op.to);
			return { ok: true, message: `Moved; ${op.from} now links to the drive`, bytes: hold.bytes, hold: { ...hold, link: { from: op.from, copy: op.to } } };
		}
		case "tm-exclude": {
			const r = await env.exec(["/usr/bin/tmutil", "addexclusion", op.path], { timeout: 30_000 });
			if (r.code !== 0) throw new Error(r.stderr.trim() || "tmutil refused");
			return { ok: true, message: "Kept out of Time Machine backups", bytes: 0, undo: [`tmutil removeexclusion ${op.path}`] };
		}
	}
}

export async function applySteps(ctx: ApplyContext, steps: Step[]): Promise<StepResult[]> {
	const results: StepResult[] = [];
	const cache: { open?: string[]; procs?: Set<string> } = {};
	for (const [i, step] of steps.entries()) {
		if (ctx.cancelled()) {
			results.push({ step: step.id, title: step.title, ok: false, message: "Stopped before this step", bytes: 0 });
			continue;
		}
		ctx.progress(step.title, i / steps.length);
		let failed: string | undefined;
		for (const c of step.checks) {
			failed = await check(ctx, step, c, cache);
			if (failed) break;
		}
		if (failed) {
			results.push({ step: step.id, title: step.title, ok: false, message: `Skipped: ${failed}`, bytes: 0 });
			continue;
		}
		try {
			results.push({ step: step.id, title: step.title, ...(await run(ctx, step)) });
		} catch (error) {
			results.push({ step: step.id, title: step.title, ok: false, message: `Failed: ${(error as Error).message}`, bytes: 0 });
		}
	}
	ctx.progress("Done", 1);
	return results;
}
