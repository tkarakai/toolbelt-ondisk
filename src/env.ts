// The system OnDisk reads and changes, behind one seam: commands, sizes, time. Production uses the
// real Mac; sandbox mode and tests use a scratch home and canned command output (sandbox.ts).
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (argv: string[], options?: { timeout?: number; cwd?: string; env?: Record<string, string> }) => Promise<ExecResult>;

export type Env = {
	home: string;
	/** Run a command (argv, never a shell string). Resolves; never throws for a non-zero exit. */
	exec: Exec;
	now: () => number;
	/** Count apparent sizes instead of disk blocks (sandbox fixtures are sparse files). */
	apparent: boolean;
	sandbox: boolean;
	/** Environment variables the person's apps see (launchctl getenv falls back to these). */
	vars: Record<string, string | undefined>;
	/** Folders searched for app executables, in order. */
	path: string[];
	/** Where the holding area lives on the internal volume. */
	holdRoot: string;
	/** The Applications folder (a scratch one in sandbox mode). */
	appRoot: string;
	/** Where external drives mount. */
	volumesRoot: string;
	/** Sandbox fixtures are small files standing for big ones: sizes are multiplied by this. */
	scale?: number;
};

export function realExec(): Exec {
	return async (argv, options = {}) => {
		try {
			const proc = Bun.spawn(argv, {
				cwd: options.cwd,
				env: { ...process.env, ...options.env },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: options.timeout ?? 60_000,
			});
			const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return { code, stdout, stderr };
		} catch (error) {
			return { code: 127, stdout: "", stderr: String((error as Error).message ?? error) };
		}
	};
}

export function realEnv(home = process.env.HOME ?? "/"): Env {
	const extra = [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(home, ".bun/bin"),
		join(home, ".local/bin"),
		join(home, ".lmstudio/bin"),
		join(home, ".cargo/bin"),
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	];
	const fromProcess = (process.env.PATH ?? "").split(":").filter(Boolean);
	return {
		home,
		exec: realExec(),
		now: () => Date.now(),
		apparent: false,
		sandbox: false,
		vars: process.env,
		path: [...new Set([...fromProcess, ...extra])],
		holdRoot: join(home, ".ondisk-hold"),
		appRoot: "/Applications",
		volumesRoot: "/Volumes",
	};
}

/** `~/x` → `<home>/x`; `{home}` too. */
export const expand = (env: Pick<Env, "home">, path: string) => path.replace(/^~(?=\/|$)/, env.home).replaceAll("{home}", env.home);

/** Bytes a file takes: disk blocks, or its length for sparse sandbox fixtures. */
export const fileBytes = (env: Pick<Env, "apparent" | "scale">, st: { size: number; blocks: number }) => (env.apparent ? st.size * (env.scale ?? 1) : st.blocks * 512);

/**
 * Size of a file or folder, without following links, counting each inode once. For item-sized
 * trees (a model, a cache); the ledger's big folders use `du` (ledger.ts).
 */
export async function treeBytes(env: Pick<Env, "apparent" | "scale">, root: string, seen = new Set<string>()): Promise<number> {
	let st;
	try {
		st = await lstat(root);
	} catch {
		return 0;
	}
	const key = `${st.dev}:${st.ino}`;
	if (seen.has(key)) return 0;
	seen.add(key);
	if (!st.isDirectory()) return st.isSymbolicLink() ? 0 : fileBytes(env, st);
	let total = fileBytes(env, st);
	let names: string[] = [];
	try {
		names = await readdir(root);
	} catch {
		return total;
	}
	for (const name of names) total += await treeBytes(env, join(root, name), seen);
	return total;
}

/** Find an app's executable in the search path; absolute names are taken as they are. */
export async function which(env: Env, name: string): Promise<string | undefined> {
	if (name.startsWith("/") || name.startsWith("~")) {
		const path = expand(env, name);
		return (await exists(path)) ? path : undefined;
	}
	for (const dir of env.path) {
		const path = join(dir, name);
		if (await exists(path)) return path;
	}
	return undefined;
}

export async function exists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

/** Runs async jobs with at most `limit` at a time, keeping their order. */
export async function pool<T, R>(items: T[], limit: number, job: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await job(items[i] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}
