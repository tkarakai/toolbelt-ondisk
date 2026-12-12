// The holding area: removed files move here, on the same volume (a rename, instant and free), and
// stay restorable until they expire. Internal: ~/.ondisk-hold; a drive: <drive>/.ondisk-hold.
import { lstat, mkdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { exists, treeBytes, type Env } from "./env";
import type { Restore } from "./model";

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
	/** What brings it back once it's deleted from the holding area (missing on older entries). */
	after?: Restore;
	/**
	 * When a delete of this entry started. Set before anything is removed and cleared with the
	 * entry when the delete finishes, so an entry that still has it is partly deleted: it can only
	 * be deleted, never restored.
	 */
	deleting?: number;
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

/**
 * The entry's folder in a holding area, or an error saying why it isn't safe to touch. Every held
 * file must sit directly in `<root>/<entry id>/`, where `<root>` is one of `roots` (the internal
 * holding area and each mounted drive's), and neither the root nor the folder may be a link.
 */
export async function heldDir(entry: HoldEntry, roots: string[]): Promise<string> {
	const allowed = new Set(roots.map((r) => resolve(r)));
	const dirs = new Set(entry.files.map((f) => dirname(resolve(f.to))));
	if (dirs.size !== 1) throw new Error("Its files aren't in one holding-area folder.");
	const [dir] = [...dirs] as [string];
	const root = dirname(dir);
	if (!allowed.has(root)) throw new Error(`${dir} isn't in a holding area.`);
	if (dir !== join(root, entry.id)) throw new Error(`${dir} isn't this item's holding-area folder.`);
	for (const p of [root, dir]) {
		const st = await lstat(p).catch(() => undefined);
		if (!st) continue;
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${p} isn't a plain folder.`);
	}
	return dir;
}

/** The holding areas: the internal one and one on each mounted drive. */
export const holdRoots = (env: Env, mounts: string[]) => [env.holdRoot, ...mounts.filter((m) => m !== "/").map((m) => join(m, ".ondisk-hold"))];

/** Puts held files back. Refuses when something new is at an original path, or the entry is partly deleted. */
export async function restoreEntry(entry: HoldEntry, roots: string[]): Promise<void> {
	if (entry.deleting) throw new Error("It's partly deleted, so it can't be restored. Delete the rest.");
	const dir = await heldDir(entry, roots);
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
	await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Deletes a held entry's folder for good, after checking it's really that entry's folder in a
 * holding area (see `heldDir`); throws without deleting anything otherwise. `rm` removes links
 * inside the folder, never what they point to.
 */
export async function emptyEntry(entry: HoldEntry, roots: string[]): Promise<void> {
	const dir = await heldDir(entry, roots);
	await rm(dir, { recursive: true, force: true });
}

/** After a drive move: the original goes to the holding area and a link takes its place. */
export async function linkBack(from: string, copy: string) {
	await symlink(copy, from);
}
