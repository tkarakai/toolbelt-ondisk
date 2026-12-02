// The space ledger: the internal disk by owner, not by folder. Folders are sized with `du`, then
// what profiles, projects and Downloads already account for is taken out of the folder they sit in
// and given to its owner, so nothing is counted twice. The rest of the used space is the system's.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pool, type Env } from "./env";
import { duBytes } from "./readers";
import type { LedgerEntry, Volume } from "./model";

export type OwnerId = "models" | "docker" | "build" | "projects" | "caches" | "appdata" | "files" | "tools" | "downloads" | "apps" | "system";

export const OWNERS: Record<OwnerId, string> = {
	models: "Models",
	docker: "Docker",
	build: "Build output",
	projects: "Projects and worktrees",
	caches: "Caches",
	appdata: "App data",
	files: "Your files",
	tools: "Developer tools",
	downloads: "Downloads",
	apps: "Applications",
	system: "macOS and other",
};

/** Space something already measured accounts for: given to `owner` and taken out of its folder. */
export type Claim = { path: string; owner: OwnerId; bytes: number; restorable: number; label: string };

const LIBRARY_SPLIT = ["Application Support", "Containers", "Group Containers", "Caches"];
const FILES = new Set(["Documents", "Desktop", "Pictures", "Movies", "Music", "Public", "Sync", "Dropbox", "Google Drive", "OneDrive"]);

/** The folders `du` sizes: home's top level, ~/Library's big folders one level in, and /Applications. */
export async function ledgerFolders(env: Env): Promise<{ path: string; owner: OwnerId }[]> {
	const out: { path: string; owner: OwnerId }[] = [];
	const list = async (dir: string) => {
		try {
			return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.isSymbolicLink());
		} catch {
			return [];
		}
	};
	for (const d of await list(env.home)) {
		if (d.name === "Library" || d.name === ".Trash" || d.name === ".ondisk-hold") continue;
		const owner: OwnerId = d.name === "Downloads" ? "downloads" : FILES.has(d.name) ? "files" : d.name.startsWith(".") ? "tools" : "files";
		out.push({ path: join(env.home, d.name), owner });
	}
	const lib = join(env.home, "Library");
	for (const d of await list(lib)) {
		if (LIBRARY_SPLIT.includes(d.name)) {
			const owner: OwnerId = d.name === "Caches" ? "caches" : "appdata";
			for (const sub of await list(join(lib, d.name))) out.push({ path: join(lib, d.name, sub.name), owner: sub.name === "com.docker.docker" ? "docker" : owner });
		} else out.push({ path: join(lib, d.name), owner: d.name === "CloudStorage" || d.name === "Mobile Documents" ? "files" : "appdata" });
	}
	out.push({ path: env.appRoot, owner: "apps" });
	return out;
}

export async function buildLedger(env: Env, internal: Volume | undefined, claims: Claim[], progress: (text: string) => void, projectRoots: string[] = []): Promise<LedgerEntry[]> {
	const folders = await ledgerFolders(env);
	let done = 0;
	const sized = await pool(folders, 4, async (f) => {
		const bytes = await duBytes(env, f.path);
		if (++done % 25 === 0) progress(`Sizing folders: ${done} of ${folders.length}`);
		return { ...f, bytes };
	});
	const entries = new Map<OwnerId, LedgerEntry>();
	const entry = (id: OwnerId) => {
		let e = entries.get(id);
		if (!e) entries.set(id, (e = { id, label: OWNERS[id], bytes: 0, restorable: 0, parts: [] }));
		return e;
	};
	const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + "/");
	for (const f of sized) {
		const claimedInside = claims.filter((c) => inside(c.path, f.path));
		// A claim that contains the whole folder (a project root) takes it all.
		if (claims.some((c) => c.path !== f.path && inside(f.path, c.path))) continue;
		const claimed = claimedInside.reduce((s, c) => s + c.bytes, 0);
		const rest = Math.max(0, f.bytes - claimed);
		const owner = projectRoots.some((r) => inside(f.path, r)) ? "projects" : f.owner;
		if (rest > 0) {
			const e = entry(owner);
			e.bytes += rest;
			if (owner === "caches") e.restorable += rest;
			e.parts.push({ label: f.path.replace(env.home, "~"), path: f.path, bytes: rest });
		}
	}
	for (const c of claims) {
		const e = entry(c.owner);
		e.bytes += c.bytes;
		e.restorable += c.restorable;
		e.parts.push({ label: c.label, path: c.path, bytes: c.bytes });
	}
	if (internal) {
		const used = internal.total - internal.free;
		const counted = [...entries.values()].reduce((s, e) => s + e.bytes, 0);
		const sys = entry("system");
		sys.bytes += Math.max(0, used - counted);
	}
	for (const e of entries.values()) e.parts.sort((a, b) => b.bytes - a.bytes).splice(12);
	return [...entries.values()].filter((e) => e.bytes > 0).sort((a, b) => b.bytes - a.bytes);
}
