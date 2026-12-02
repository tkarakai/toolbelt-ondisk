// The holding area: removed files move here, on the same volume (a rename, instant and free), and
// stay restorable until they expire. Internal: ~/.ondisk-hold; a drive: <drive>/.ondisk-hold.
import { lstat, mkdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { exists, treeBytes, type Env } from "./env";

export type HoldFile = { from: string; to: string };

export type HoldEntry = {
	id: string;
	title: string;
	at: number;
	expires: number;
	/** "You", or the agent that asked and you approved. */
	by: string;
	bytes: number;
	files: HoldFile[];
	/** A move to a drive: `from` is now a link to `copy`; restoring removes both. */
	link?: { from: string; copy: string };
};

export const holdDir = (env: Env, mount: string) => (mount === "/" ? env.holdRoot : join(mount, ".ondisk-hold"));

async function prepare(env: Env, dir: string, internal: boolean) {
	if (await exists(dir)) return;
	await mkdir(dir, { recursive: true });
	// Spotlight skips folders with this file; Time Machine doesn't need to back up removed files.
	await writeFile(join(dir, ".metadata_never_index"), "");
	await writeFile(join(dir, "README.txt"), "OnDisk's holding area: files you removed, kept until they expire. Restore them from OnDisk's Holding area screen.\n");
	if (internal) await env.exec(["/usr/bin/tmutil", "addexclusion", dir], { timeout: 10_000 });
}

/**
 * Moves `paths` into the holding area of the volume they're on. All or nothing: if one move
 * fails, the ones already made are put back.
 */
export async function holdPaths(env: Env, mount: string, paths: string[], entry: Omit<HoldEntry, "files" | "bytes">): Promise<HoldEntry> {
	const root = holdDir(env, mount);
	await prepare(env, root, mount === "/");
	const dir = join(root, entry.id);
	await mkdir(dir, { recursive: true });
	const files: HoldFile[] = [];
	let bytes = 0;
	try {
		for (const [i, from] of paths.entries()) {
			bytes += await treeBytes(env, from);
			const to = join(dir, `${i}-${basename(from)}`);
			await rename(from, to); // EXDEV means another volume: refused, never copied.
			files.push({ from, to });
		}
	} catch (error) {
		for (const f of files.reverse()) await rename(f.to, f.from).catch(() => {});
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	return { ...entry, files, bytes };
}

/** Puts held files back. Refuses when something new is at an original path. */
export async function restoreEntry(entry: HoldEntry): Promise<void> {
	if (entry.link) {
		const st = await lstat(entry.link.from).catch(() => undefined);
		if (st && !(st.isSymbolicLink() && (await readlink(entry.link.from)) === entry.link.copy)) throw new Error(`Something else is at ${entry.link.from} now.`);
		if (st) await unlink(entry.link.from);
	}
	for (const f of entry.files) if (await exists(f.from)) throw new Error(`Something else is at ${f.from} now.`);
	for (const f of entry.files) {
		await mkdir(dirname(f.from), { recursive: true });
		await rename(f.to, f.from);
	}
	if (entry.link) await rm(entry.link.copy, { recursive: true, force: true });
	await rm(dirname(entry.files[0]?.to ?? ""), { recursive: true, force: true }).catch(() => {});
}

/** Deletes held files for good. */
export async function emptyEntry(entry: HoldEntry): Promise<void> {
	const dirs = new Set(entry.files.map((f) => dirname(f.to)));
	for (const d of dirs) if (basename(dirname(d)) === ".ondisk-hold") await rm(d, { recursive: true, force: true });
}

/** After a drive move: the original goes to the holding area and a link takes its place. */
export async function linkBack(from: string, copy: string) {
	await symlink(copy, from);
}
