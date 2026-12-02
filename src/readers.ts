// The built-in readers profiles choose from. Each turns one location into items; none changes
// anything. Sizes are disk blocks (shared blobs once), so they add up to what removing frees.
import { lstat, readdir, readFile, readlink, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileBytes, treeBytes, type Env } from "./env";
import { parseModel, squash } from "./identity";
import type { FileRef, Item, ModelIdentity } from "./model";
import type { Location, Profile } from "./profiles/schema";

export type ReadContext = { env: Env; profile: Profile; location: Location; root: string };
export type ReadResult = { items: Item[]; problems: string[] };

const base = (ctx: ReadContext, rel: string, title: string, path: string, bytes: number): Item => ({
	id: `${ctx.profile.id}:${ctx.location.id}:${rel}`,
	kind: ctx.location.kind === "models" ? "model" : ctx.location.kind === "cache" ? "cache" : "data",
	owner: ctx.profile.id,
	location: ctx.location.id,
	title,
	path,
	volume: "",
	bytes,
	restore: ctx.location.restore,
	usage: [],
	notes: [],
	meta: {},
	removal: ctx.location.remove && "hold" in ctx.location.remove ? { kind: "hold" } : undefined,
});

async function children(dir: string) {
	try {
		return (await readdir(dir, { withFileTypes: true })).filter((d) => !d.name.startsWith("."));
	} catch {
		return [];
	}
}

/** `du -sk` for big trees; a JS walk for sandbox fixtures (apparent sizes). */
export async function duBytes(env: Env, path: string): Promise<number> {
	if (env.apparent) return treeBytes(env, path);
	const r = await env.exec(["/usr/bin/du", "-skx", path], { timeout: 600_000 });
	const kb = Number(r.stdout.trim().split(/\s+/)[0]);
	return Number.isFinite(kb) ? kb * 1024 : treeBytes(env, path);
}

async function filesOf(env: Env, dir: string, root = dir, depth = 4): Promise<FileRef[]> {
	const out: FileRef[] = [];
	for (const d of await children(dir)) {
		const path = join(dir, d.name);
		if (d.isDirectory() && depth > 0) out.push(...(await filesOf(env, path, root, depth - 1)));
		else if (d.isFile()) {
			const st = await lstat(path);
			out.push({ rel: relative(root, path), path, bytes: fileBytes(env, st) });
		}
	}
	return out;
}

const formatOf = (files: FileRef[], name: string, hint?: ModelIdentity["format"]): ModelIdentity["format"] => {
	if (files.some((f) => f.rel.endsWith(".gguf"))) return "gguf";
	if (/mlx/i.test(name)) return "mlx";
	if (files.some((f) => f.rel.endsWith(".safetensors"))) return hint ?? "safetensors";
	return hint ?? "other";
};

const latest = async (paths: string[]) => {
	let t = 0;
	for (const p of paths) {
		try {
			t = Math.max(t, (await lstat(p)).mtimeMs);
		} catch {}
	}
	return t || undefined;
};

/** Ollama: one item per tag. A blob several tags share is counted in each tag's size but only in `unique` when no other tag uses it. */
async function readOllama(ctx: ReadContext): Promise<ReadResult> {
	const { env, root } = ctx;
	const problems: string[] = [];
	const manifests: { file: string; name: string; tag: string; layers: { digest: string; mediaType: string }[]; config?: string }[] = [];
	const walk = async (dir: string, depth: number) => {
		for (const d of await children(dir)) {
			const p = join(dir, d.name);
			if (d.isDirectory() && depth < 4) await walk(p, depth + 1);
			else if (d.isFile() && depth === 3) {
				try {
					const j = JSON.parse(await readFile(p, "utf8"));
					const rel = relative(join(root, "manifests"), p).split("/");
					// registry/namespace/model/tag; library models are named "model:tag".
					const [registry, ns, model, tag] = rel as [string, string, string, string];
					const name = registry === "registry.ollama.ai" ? (ns === "library" ? `${model}:${tag}` : `${ns}/${model}:${tag}`) : `${registry}/${ns}/${model}:${tag}`;
					manifests.push({ file: p, name, tag: name, layers: j.layers ?? [], config: j.config?.digest });
				} catch {
					problems.push(`Couldn't read the Ollama manifest ${p}.`);
				}
			}
		}
	};
	await walk(join(root, "manifests"), 0);
	const blobDir = join(root, "blobs");
	const blobBytes = new Map<string, number>();
	const blobNames = (await children(blobDir)).map((d) => d.name);
	for (const name of blobNames) {
		try {
			blobBytes.set(name, fileBytes(env, await lstat(join(blobDir, name))));
		} catch {}
	}
	const users = new Map<string, string[]>();
	const digestsOf = (m: (typeof manifests)[number]) => [...m.layers.map((l) => l.digest), ...(m.config ? [m.config] : [])].map((d) => d.replace(":", "-"));
	for (const m of manifests) for (const d of new Set(digestsOf(m))) users.set(d, [...(users.get(d) ?? []), m.name]);
	const items: Item[] = [];
	for (const m of manifests) {
		const digests = [...new Set(digestsOf(m))];
		const bytes = digests.reduce((s, d) => s + (blobBytes.get(d) ?? 0), 0);
		const unique = digests.reduce((s, d) => s + ((users.get(d)?.length ?? 0) === 1 ? (blobBytes.get(d) ?? 0) : 0), 0);
		const weights = m.layers.filter((l) => l.mediaType?.includes("model")).map((l) => l.digest.replace(":", "-"));
		if (m.layers.length && digests.some((d) => !blobBytes.has(d))) problems.push(`${m.name} is missing files in blobs/.`);
		let params: string | undefined;
		let quant: string | undefined;
		if (m.config) {
			try {
				const c = JSON.parse(await readFile(join(blobDir, m.config.replace(":", "-")), "utf8"));
				params = typeof c.model_type === "string" ? c.model_type.toLowerCase() : undefined;
				quant = typeof c.file_type === "string" ? c.file_type.toLowerCase() : undefined;
			} catch {}
		}
		const model = parseModel(m.name, "gguf");
		if (/mlx/i.test(m.name)) model.format = "mlx";
		if (!model.params && params && /^\d/.test(params)) {
			model.params = params.replace(/(\.\d)\d*/, "$1");
			model.display = `${model.display} ${model.params.toUpperCase()}`;
		}
		model.quant ??= quant;
		const item = base(ctx, m.name, m.name, m.file, bytes);
		const st = await stat(m.file).catch(() => undefined);
		const shared = weights.flatMap((d) => (users.get(d) ?? []).filter((n) => n !== m.name));
		items.push({
			...item,
			unique,
			model,
			modified: st?.mtimeMs,
			files: weights.map((d) => ({ rel: d, path: join(blobDir, d), bytes: blobBytes.get(d) ?? 0, digest: d.replace(/^sha256-/, "") })),
			removal: ctx.location.remove && "action" in ctx.location.remove ? { kind: "command", profile: ctx.profile.id, action: ctx.location.remove.action, args: { tag: m.name } } : undefined,
			notes: shared.length && unique < bytes / 10 ? [`Same files as ${[...new Set(shared)].join(", ")}`] : [],
			meta: { tag: m.name, names: [m.name, m.name.replace(/:latest$/, ""), m.name.split("/").pop()!.replace(/:latest$/, ""), ...weights].map(squash).join(" "), aliasOf: shared.length && unique < bytes / 10 ? [...new Set(shared)].join(", ") : "" },
		});
	}
	// Blobs no tag uses, and unfinished downloads: Ollama prunes the first on restart.
	const referenced = new Set(users.keys());
	const loose = blobNames.filter((n) => !referenced.has(n));
	const partial = loose.filter((n) => n.includes("partial"));
	const orphans = loose.filter((n) => !n.includes("partial"));
	for (const [rel, names, title, note] of [
		[".partial", partial, "Unfinished Ollama downloads", "Parts of downloads that never finished"],
		[".orphans", orphans, "Ollama files no model uses", "Left behind by removed models; Ollama deletes them when it restarts"],
	] as const) {
		const bytes = names.reduce((s, n) => s + (blobBytes.get(n) ?? 0), 0);
		if (!names.length || bytes < 1e6) continue;
		items.push({ ...base(ctx, rel, title, blobDir, bytes), kind: "cache", restore: "instant", removal: { kind: "hold" }, notes: [note], meta: { paths: names.map((n) => join(blobDir, n)).join("\n"), partial: rel === ".partial" ? "1" : "" } });
	}
	return { items, problems };
}

/** The Hugging Face hub cache: one item per repo, with its files' digests (blob names). */
async function readHub(ctx: ReadContext): Promise<ReadResult> {
	const { env, root } = ctx;
	const items: Item[] = [];
	for (const d of await children(root)) {
		const m = d.name.match(/^(models|datasets|spaces)--(.+)$/);
		if (!d.isDirectory() || !m) continue;
		const dir = join(root, d.name);
		const repo = m[2]!.split("--").join("/");
		const name = repo.split("/").pop()!;
		const files: FileRef[] = [];
		const snapshots = join(dir, "snapshots");
		const revs = await children(snapshots);
		for (const rev of revs) {
			const walk = async (sub: string) => {
				for (const f of await children(sub)) {
					const p = join(sub, f.name);
					if (f.isDirectory()) await walk(p);
					else if (f.isSymbolicLink() || f.isFile()) {
						try {
							const target = f.isSymbolicLink() ? join(sub, await readlink(p)) : p;
							const st = await stat(target);
							files.push({ rel: relative(join(snapshots, rev.name), p), path: p, bytes: fileBytes(env, st), digest: f.isSymbolicLink() ? basename(target) : undefined });
						} catch {}
					}
				}
			};
			await walk(join(snapshots, rev.name));
		}
		const incomplete = (await children(join(dir, "blobs"))).filter((b) => b.name.endsWith(".incomplete")).map((b) => join(dir, "blobs", b.name));
		const partialBytes = (await Promise.all(incomplete.map((p) => treeBytes(env, p)))).reduce((a, b) => a + b, 0);
		const bytes = await treeBytes(env, dir);
		const model = m[1] === "models" ? parseModel(name, formatOf(files, repo, /mlx/i.test(repo) ? "mlx" : undefined)) : undefined;
		const item = base(ctx, `${m[1]}/${repo}`, repo, dir, bytes);
		items.push({
			...item,
			kind: m[1] === "models" ? "model" : "data",
			model,
			files,
			modified: await latest(revs.map((r) => join(snapshots, r.name))),
			notes: [...(partialBytes > 1e6 ? [`Unfinished download parts: ${incomplete.length}`] : []), ...(files.length === 0 ? ["No finished files"] : [])],
			meta: { repo, names: [name, repo].map(squash).join(" "), partialBytes: String(partialBytes), partialPaths: incomplete.join("\n") },
		});
	}
	return { items, problems: [] };
}

/** A folder per model under `depth` levels (LM Studio: publisher/model). */
async function readModelDirs(ctx: ReadContext): Promise<ReadResult> {
	const { env, root } = ctx;
	const depth = ctx.location.reader.depth ?? 2;
	const items: Item[] = [];
	const walk = async (dir: string, level: number) => {
		for (const d of await children(dir)) {
			if (!d.isDirectory()) continue;
			const p = join(dir, d.name);
			if (level < depth) {
				await walk(p, level + 1);
				continue;
			}
			const files = await filesOf(env, p);
			if (!files.some((f) => /\.(gguf|safetensors|bin|npz|mlmodelc)$/.test(f.rel) || f.rel.endsWith("config.json"))) continue;
			const rel = relative(root, p);
			const bytes = files.reduce((s, f) => s + f.bytes, 0);
			const model = parseModel(d.name, formatOf(files, d.name, ctx.location.reader.format ?? "mlx"));
			items.push({ ...base(ctx, rel, rel, p, bytes), model, files, modified: await latest([p]), meta: { repo: rel, names: [d.name, rel].map(squash).join(" ") } });
		}
	};
	await walk(root, 1);
	return { items, problems: [] };
}

/** Model files by extension; split files are one item, and missing parts mark it unfinished. */
async function readModelFiles(ctx: ReadContext): Promise<ReadResult> {
	const { env, root } = ctx;
	const exts = ctx.location.reader.extensions ?? [".gguf"];
	const found: { path: string; bytes: number; mtime: number }[] = [];
	const walk = async (dir: string, level: number) => {
		for (const d of await children(dir)) {
			const p = join(dir, d.name);
			if (d.isDirectory() && level < 3) await walk(p, level + 1);
			else if (d.isFile() && exts.some((e) => d.name.endsWith(e))) {
				const st = await lstat(p);
				found.push({ path: p, bytes: fileBytes(env, st), mtime: st.mtimeMs });
			}
		}
	};
	await walk(root, 0);
	const groups = new Map<string, typeof found>();
	for (const f of found) {
		const key = f.path.replace(/-\d{5}-of-(\d{5})(\.\w+)$/, "-of-$1$2");
		groups.set(key, [...(groups.get(key) ?? []), f]);
	}
	const items: Item[] = [];
	for (const [key, parts] of groups) {
		const name = basename(key).replace(/-of-\d{5}(?=\.\w+$)/, "");
		const total = Number(key.match(/-of-(\d{5})\.\w+$/)?.[1] ?? 1);
		const bytes = parts.reduce((s, f) => s + f.bytes, 0);
		const rel = relative(root, key);
		// llama.cpp names files "<org>_<repo>_<file>"; the repo links them to Hugging Face.
		const repo = basename(key).match(/^([^_]+)_([^_]+?)_/);
		const item = base(ctx, rel, name, parts.length === 1 ? parts[0]!.path : join(root, rel), bytes);
		const files = parts.map((f) => ({ rel: relative(root, f.path), path: f.path, bytes: f.bytes }));
		const missing = total - parts.length;
		items.push({
			...item,
			path: parts.length === 1 ? parts[0]!.path : root,
			model: parseModel(name, "gguf"),
			files,
			modified: Math.max(...parts.map((f) => f.mtime)),
			notes: missing > 0 ? [`Unfinished: ${parts.length} of ${total} parts downloaded`] : [],
			meta: {
				repo: repo ? `${repo[1]}/${repo[2]}` : "",
				names: [name.replace(/\.\w+$/, ""), name.replace(/^[^_]+_[^_]+?_/, "").replace(/\.\w+$/, "")].map(squash).join(" "),
				paths: parts.map((f) => f.path).join("\n"),
				partial: missing > 0 ? "1" : "",
			},
		});
	}
	return { items, problems: [] };
}

/** One item per entry (a per-model cache folder); names lose a trailing hash. */
async function readEntries(ctx: ReadContext): Promise<ReadResult> {
	const items: Item[] = [];
	for (const d of await children(ctx.root)) {
		const p = join(ctx.root, d.name);
		const bytes = await treeBytes(ctx.env, p);
		if (bytes < 1e6) continue;
		const name = d.name.replace(/-[0-9a-f]{6,}$/, "");
		items.push({ ...base(ctx, d.name, `${name} (${ctx.location.label.toLowerCase()})`, p, bytes), modified: await latest([p]), meta: { names: squash(name), forModel: name } });
	}
	return { items, problems: [] };
}

async function readWhole(ctx: ReadContext): Promise<ReadResult> {
	const bytes = await duBytes(ctx.env, ctx.root);
	const item = base(ctx, ".", `${ctx.profile.name} ${ctx.location.label.toLowerCase()}`, ctx.root, bytes);
	const clean = ctx.location.clean;
	return {
		items: [{ ...item, modified: await latest([ctx.root]), removal: clean ? { kind: "command", profile: ctx.profile.id, action: clean.action, args: {} } : item.removal }],
		problems: [],
	};
}

/** Parses Docker's sizes ("38.2GB", "512MB (32%)"). */
export const dockerBytes = (s: string) => {
	const m = String(s).match(/([\d.]+)\s*([kKMGT]?B)/);
	if (!m) return 0;
	const unit = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[m[2]!] ?? 1;
	return Math.round(Number(m[1]) * unit);
};

/** Docker: what `docker system df` says is reclaimable, plus the disk image's real size. */
async function readDocker(ctx: ReadContext): Promise<ReadResult> {
	const { env, root, profile } = ctx;
	const items: Item[] = [];
	const problems: string[] = [];
	const raw = join(root, "Docker.raw");
	let imageBytes = 0;
	let apparent = 0;
	try {
		const st = await lstat(raw);
		imageBytes = fileBytes(env, st);
		apparent = st.size;
	} catch {}
	const exe = (profile.app?.executables ?? [])[0];
	const { resolveProgram } = await import("./profiles/registry");
	const docker = exe ? await resolveProgram(env, profile, exe) : undefined;
	const r = docker ? await env.exec([docker, "system", "df", "--format", "{{json .}}"], { timeout: 20_000 }) : { code: 127, stdout: "", stderr: "" };
	const disk = { ...base(ctx, "disk-image", "Docker disk image", raw, imageBytes), kind: "docker" as const, restore: "irreplaceable" as const, meta: { apparent: String(apparent) } };
	if (r.code !== 0) {
		items.push({ ...disk, notes: [docker ? "Docker isn't running: start it to see what can be pruned" : "The docker command wasn't found"] });
		return { items, problems };
	}
	items.push(disk);
	for (const line of r.stdout.split("\n").filter(Boolean)) {
		let row: Record<string, string>;
		try {
			row = JSON.parse(line);
		} catch {
			continue;
		}
		const reclaim = dockerBytes(row.Reclaimable ?? "");
		const type = row.Type ?? "";
		const spec: Record<string, [string, string, string | undefined, Item["restore"]]> = {
			Images: ["images", "Unused Docker images", "prune-images", "redownload"],
			"Build Cache": ["build-cache", "Docker build cache", "prune-builder", "rebuild"],
			"Local Volumes": ["volumes", "Docker volumes no container uses", undefined, "irreplaceable"],
			Containers: ["containers", "Stopped Docker containers", undefined, "irreplaceable"],
		};
		const s = spec[type];
		if (!s || reclaim < 1e6) continue;
		items.push({
			...base(ctx, s[0], s[1], raw, reclaim),
			kind: "docker",
			restore: s[3],
			removal: s[2] ? { kind: "command", profile: profile.id, action: s[2], args: {} } : undefined,
			notes: [`${row.TotalCount ?? "?"} in all, ${row.Active ?? "?"} in use`, ...(s[2] ? [] : ["May hold data: review in Docker Desktop"])],
			meta: { total: dockerBytes(row.Size ?? "").toString() },
		});
	}
	return { items, problems };
}

export const READERS = {
	ollama: readOllama,
	"hf-hub": readHub,
	"model-dirs": readModelDirs,
	"model-files": readModelFiles,
	entries: readEntries,
	whole: readWhole,
	docker: readDocker,
} satisfies Record<Profile["locations"][number]["reader"]["type"], (ctx: ReadContext) => Promise<ReadResult>>;
