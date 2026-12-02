// One scan: drives, every profile's locations, projects, Downloads, the ledger and drive issues.
// Read-only throughout. Runs in the background; the screens show its progress.
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { exists, expand, pool, type Env } from "./env";
import { scanProjects } from "./dev";
import { scanDownloads } from "./downloads";
import { buildLedger, type Claim, type OwnerId } from "./ledger";
import type { Catalogue, Issue, Item, ProfileState, ScanResult, Volume } from "./model";
import { appVersion, installed, loadProfiles, resolveLocation, type LoadedProfile } from "./profiles/registry";
import { duBytes, READERS } from "./readers";
import { attachEvidence, readEvidence } from "./usage";
import { listVolumes, timeMachineExcluded, volumeOf } from "./volumes";

export type ScanOptions = {
	profilesDir?: string;
	/** Imported profiles the person trusted to run commands: id → revision. */
	trusted: Record<string, number>;
	projectRoots: string[];
	catalogues: Catalogue[];
	progress: (text: string, fraction?: number) => void;
	/** Skip the slow folder sizing (tests, quick rescans keep the last ledger). */
	ledger?: boolean;
};

const fmtGB = (n: number) => `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;

export async function scan(env: Env, options: ScanOptions): Promise<ScanResult & { catalogues: Catalogue[] }> {
	const started = env.now();
	const errors: string[] = [];
	const progress = options.progress;
	progress("Reading drives", 0.02);
	const volumes = await listVolumes(env);
	const internal = volumes.find((v) => v.mount === "/");
	const where = (path: string) => volumeOf(volumes, path)?.mount ?? "/";

	progress("Reading apps", 0.08);
	const { profiles, errors: profileErrors } = await loadProfiles(options.profilesDir);
	errors.push(...profileErrors);
	const items: Item[] = [];
	const states: ProfileState[] = [];
	const issues: Issue[] = [];
	const claims: Claim[] = [];
	for (const loaded of profiles) {
		const state = await scanProfile(env, loaded, options, items, issues, where, volumes);
		states.push(state);
	}
	// Evidence a profile leaves about another app's models: only for locations that name it in
	// `sharedWith` (oMLX serves LM Studio's folder, not the Hugging Face cache).
	for (const { profile } of profiles) {
		for (const source of profile.usage ?? []) {
			try {
				attachEvidence(
					items.filter((i) => i.owner !== profile.id && (i.meta.sharedWith ?? "").split(",").includes(profile.id)),
					await readEvidence(env, source),
					profile.name,
				);
			} catch (error) {
				errors.push(`${profile.name} usage: ${(error as Error).message}`);
			}
		}
	}

	progress("Checking projects", 0.35);
	const roots = [];
	for (const r of options.projectRoots) if (await exists(expand(env, r))) roots.push(await realpath(expand(env, r)));
	const projects = await scanProjects(env, roots, (t) => progress(t, 0.4));
	for (const i of projects.items) i.volume = where(i.path);
	items.push(...projects.items);

	progress("Checking Downloads", 0.55);
	const downloads = await scanDownloads(env);
	for (const i of downloads) i.volume = where(i.path);
	items.push(...downloads);

	// Claims for the ledger: what's already measured, by owner.
	for (const s of states) {
		for (const l of s.locations) {
			if (!l.path || l.volume !== "/") continue;
			const owner: OwnerId = s.id === "docker" ? "docker" : l.kind === "models" || s.id === "omlx" ? "models" : "caches";
			const bytes = l.bytes;
			if (s.id === "docker") continue; // ~/Library/Containers/com.docker.docker is the docker folder itself
			claims.push({ path: l.path, owner, bytes, restorable: bytes, label: `${s.name} ${l.label.toLowerCase()}` });
		}
	}
	for (const t of projects.trees) {
		const build = projects.items.filter((i) => i.kind === "build" && i.meta.tree === t.path).reduce((s, i) => s + i.bytes, 0);
		claims.push({ path: t.path, owner: "projects", bytes: Math.max(0, t.bytes - build), restorable: 0, label: t.path.replace(env.home, "~") });
	}
	for (const i of projects.items.filter((i) => i.kind === "build")) claims.push({ path: i.path, owner: "build", bytes: i.bytes, restorable: i.bytes, label: i.title });
	const dockerItems = items.filter((i) => i.owner === "docker");

	let ledger: ScanResult["ledger"] = [];
	if (options.ledger !== false) {
		progress("Sizing folders", 0.6);
		ledger = await buildLedger(env, internal, claims, (t) => progress(t, 0.75), roots);
		const docker = ledger.find((e) => e.id === "docker");
		if (docker) docker.restorable = dockerItems.filter((i) => i.removal).reduce((s, i) => s + i.bytes, 0);
		const dl = ledger.find((e) => e.id === "downloads");
		if (dl) dl.restorable = downloads.reduce((s, i) => s + i.bytes, 0);
	}

	progress("Checking drives", 0.9);
	const catalogues = await updateCatalogues(env, volumes, items, options.catalogues);
	issues.push(...driveIssues(volumes, states, items, catalogues));
	progress("Done", 1);
	return { at: env.now(), took: env.now() - started, volumes, items, ledger, issues, profiles: states, errors, catalogues };
}

async function scanProfile(env: Env, loaded: LoadedProfile, options: ScanOptions, items: Item[], issues: Issue[], where: (p: string) => string, volumes: Volume[]): Promise<ProfileState> {
	const { profile, source } = loaded;
	const trusted = source === "built-in" || options.trusted[profile.id] === profile.revision;
	const state: ProfileState = { id: profile.id, name: profile.name, source, revision: profile.revision, installed: false, trusted, locations: [], problems: [] };
	try {
		state.installed = await installed(env, profile);
		state.version = state.installed ? await appVersion(env, profile) : undefined;
	} catch {}
	for (const location of profile.locations) {
		const resolved = await resolveLocation(env, location);
		const ls: ProfileState["locations"][number] = { id: location.id, label: location.label, kind: location.kind, bytes: 0, items: 0, backup: location.backup === "exclude" };
		state.locations.push(ls);
		if (!resolved) {
			// A link to a drive that isn't connected: the app's files are away, not gone.
			for (const s of location.paths) {
				if (!("path" in s)) continue;
				const p = expand(env, s.path);
				try {
					if ((await lstat(p)).isSymbolicLink() && !(await exists(await realpathOr(p)))) {
						ls.configured = p;
						state.problems.push(`${location.label}: ${p.replace(env.home, "~")} links to a drive that isn't connected.`);
					}
				} catch {}
			}
			continue;
		}
		state.installed ||= true;
		ls.path = resolved.real;
		ls.configured = resolved.configured;
		ls.volume = where(resolved.real);
		const missing = [];
		for (const e of location.expect ?? []) if (!(await exists(join(resolved.real, e)))) missing.push(e);
		let found: Item[] = [];
		if (missing.length) {
			state.outdated = `${location.label} doesn't look the way this profile expects (no ${missing.join(", ")}). Sizes only until the profile is updated.`;
			const bytes = await duBytes(env, resolved.real);
			found = [{ id: `${profile.id}:${location.id}:.`, kind: location.kind === "models" ? "model" : location.kind === "cache" ? "cache" : "data", owner: profile.id, location: location.id, title: `${profile.name} ${location.label.toLowerCase()}`, path: resolved.real, volume: "", bytes, restore: location.restore, usage: [], notes: ["Layout not recognized"], meta: {} }];
		} else {
			try {
				const r = await READERS[location.reader.type]({ env, profile, location, root: resolved.real });
				found = r.items;
				state.problems.push(...r.problems.slice(0, 10));
			} catch (error) {
				state.problems.push(`${location.label}: ${(error as Error).message}`);
			}
		}
		for (const source of location.usage ?? []) {
			try {
				attachEvidence(found, await readEvidence(env, source), profile.name);
			} catch {}
		}
		for (const i of found) {
			i.volume = where(i.path);
			// Imported profiles run no commands until the person trusts them.
			if (!trusted && i.removal?.kind === "command") i.removal = undefined;
			if (location.sharedWith?.length) i.meta.sharedWith = location.sharedWith.join(",");
		}
		ls.items = found.length;
		ls.bytes = location.reader.type === "docker" ? found.find((i) => i.id.endsWith(":disk-image"))?.bytes ?? 0 : found.reduce((s, i) => s + (i.unique ?? i.bytes), 0);
		if (location.reader.type === "ollama") ls.bytes = await duBytes(env, resolved.real);
		if (ls.backup && ls.volume === "/") ls.tmExcluded = await timeMachineExcluded(env, resolved.real);
		items.push(...found);
		const vol = volumes.find((v) => v.mount === ls.volume);
		if (vol && !vol.internal) {
			const via = resolved.configured !== resolved.real ? ` through the link at ${resolved.configured.replace(env.home, "~")}` : "";
			issues.push({
				id: `away:${profile.id}:${location.id}`,
				volume: vol.mount,
				tone: "warning",
				title: `${profile.name} keeps its ${location.label.toLowerCase()} here${via}.`,
				detail: `While ${vol.name} isn't connected, ${profile.name} can't see them${location.kind === "models" ? ", and downloading a model then fills the internal disk instead" : ""}.`,
			});
		}
	}
	return state;
}

const realpathOr = async (p: string) => {
	try {
		return await realpath(p);
	} catch {
		return join(dirname(p), "\0missing");
	}
};

/** Saves what each connected external drive holds, so it can be browsed while it's away. */
async function updateCatalogues(env: Env, volumes: Volume[], items: Item[], previous: Catalogue[]): Promise<Catalogue[]> {
	const out = new Map(previous.map((c) => [c.uuid, c]));
	for (const v of volumes.filter((v) => !v.internal && v.uuid)) {
		let tops: string[] = [];
		try {
			tops = (await readdir(v.mount, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => join(v.mount, d.name));
		} catch {}
		const entries = await pool(tops, 3, async (path) => ({ path, bytes: await duBytes(env, path) }));
		for (const i of items.filter((i) => i.volume === v.mount && i.kind === "model")) entries.push({ path: i.path, bytes: i.bytes, title: i.title } as never);
		out.set(v.uuid!, { uuid: v.uuid!, name: v.name, fs: v.fs, device: v.device, total: v.total, free: v.free, lastSeen: env.now(), entries });
	}
	return [...out.values()];
}

function driveIssues(volumes: Volume[], states: ProfileState[], items: Item[], catalogues: Catalogue[]): Issue[] {
	const out: Issue[] = [];
	for (const v of volumes) {
		const models = items.filter((i) => i.volume === v.mount && i.kind === "model");
		const modelBytes = models.reduce((s, i) => s + (i.unique ?? i.bytes), 0);
		if (!v.internal && v.spotlight && modelBytes > 50e9) out.push({ id: `spotlight:${v.mount}`, volume: v.mount, tone: "info", title: `Spotlight is indexing ${fmtGB(modelBytes)} of model files.`, detail: "They have nothing to search. Add the drive under System Settings → Spotlight → Search Privacy." });
		if (!v.internal && v.fs === "HFS+" && models.length) out.push({ id: `hfs:${v.mount}`, volume: v.mount, tone: "info", title: "HFS+ can't share identical files between copies.", detail: "On APFS, a model stored by two apps can take the space once. Reformatting needs a temporary copy of everything, so it's a guided job, not a button." });
		if (v.total && v.free / v.total < 0.1) out.push({ id: `full:${v.mount}`, volume: v.mount, tone: "danger", title: `${v.name} is ${Math.round((1 - v.free / v.total) * 100)}% full.`, detail: v.internal ? "macOS needs room for updates and memory swap; APFS also slows down when nearly full." : undefined });
	}
	for (const s of states) for (const p of s.problems) if (p.includes("isn't connected")) out.push({ id: `missing:${s.id}:${p}`, volume: "", tone: "warning", title: `${s.name}: ${p}` });
	void catalogues;
	return out;
}
