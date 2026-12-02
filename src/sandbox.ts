// Sandbox mode (TOOLBELT_SANDBOX=1) and tests: a scratch home under the plugin's data folder with
// small files standing for big ones (sizes × SCALE), a fake external drive, and canned output for
// the system commands OnDisk runs. Git runs for real, on scratch repositories only. Nothing outside
// the sandbox folder is read or changed.
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { realExec, treeBytes, type Env, type Exec } from "./env";

export const SCALE = 1000;
const GB = 1e9 / SCALE;
const DAY = 86_400_000;

type Fake = { tmExcluded: string[]; dockerPruned: string[] };

/** Deterministic bytes: identical copies get identical content, so the byte check passes. */
const blob = (seed: string, bytes: number) => {
	const out = Buffer.alloc(Math.max(1, Math.round(bytes)));
	const h = createHash("sha256").update(seed).digest();
	for (let i = 0; i < out.length; i += h.length) h.copy(out, i);
	return out;
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function file(path: string, content: string | Buffer, ageDays = 0) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	if (ageDays) {
		const t = (Date.now() - ageDays * DAY) / 1000;
		utimesSync(path, t, t);
	}
}

function buildFixture(root: string, home: string, drive: string, apps: string) {
	const now = Date.now();
	// Apps that are "installed".
	for (const a of ["Ollama", "LM Studio", "oMLX", "Docker", "Codex"]) mkdirSync(join(apps, `${a}.app`), { recursive: true });
	const bin = join(root, "bin");
	for (const b of ["ollama", "lms", "docker", "bun", "uv", "pip3", "brew", "hf"]) file(join(bin, b), "#!/bin/sh\n");

	// Ollama, on the external drive, linked from ~/.ollama/models.
	const store = join(drive, "ollama-models");
	const tags: [string, number, string, number, string?][] = [
		["qwen3.6:35b", 23.9, "35.1B", 40],
		["qwen3.6:27b-coding-mxfp8", 31.2, "27.8B", 220],
		["qwen2.5-coder:32b", 19.9, "32.8B", 400],
		["qwen2.5-coder:7b", 4.7, "7.6B", 400],
		["gpt-oss:20b", 13.8, "20.9B", 360],
		["deepseek-r1:32b", 19.9, "32.8B", 300],
		["qwen3.5:4b", 3.4, "4.2B", 120],
		["gemma3:4b", 3.3, "4.3B", 380, "g3"],
		["gemma3:latest", 3.3, "4.3B", 380, "g3"],
		["gemma4:e4b", 9.6, "8.0B", 60],
		["qwen3-embedding:8b", 4.7, "7.6B", 360, "emb8"],
	];
	for (const [tag, gbs, params, age, shared] of tags) {
		const [model, t] = tag.split(":") as [string, string];
		const weights = blob(`ollama:${shared ?? tag}`, gbs * GB);
		const config = Buffer.from(JSON.stringify({ model_format: "gguf", model_type: params, file_type: "Q4_K_M" }));
		const wd = sha(weights);
		const cd = sha(config);
		file(join(store, "blobs", `sha256-${wd}`), weights, age);
		file(join(store, "blobs", `sha256-${cd}`), config, age);
		file(join(store, "manifests", "registry.ollama.ai", "library", model, t), JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${cd}`, size: config.length }, layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${wd}`, size: weights.length }] }), age);
	}
	file(join(store, "blobs", "sha256-0f0f-partial"), blob("partial", 2.1 * GB));
	mkdirSync(join(home, ".ollama"), { recursive: true });
	symlinkSync(store, join(home, ".ollama", "models"));
	const day = (d: number) => new Date(now - d * DAY).toISOString();
	file(join(home, ".ollama", "logs", "server.log"), [`time=${day(1)} level=INFO msg="loading model" model=registry.ollama.ai/library/qwen3.5:4b`, `time=${day(0)} level=INFO msg="loading model" model=registry.ollama.ai/library/qwen3.5:4b`, `time=${day(3)} level=INFO msg="loading model" model=registry.ollama.ai/library/qwen3.6:27b-coding-mxfp8`].join("\n") + "\n");

	// LM Studio (oMLX reads the same folder) and the Hugging Face cache with an identical copy.
	const lm = join(home, ".lmstudio", "models");
	file(join(home, ".lmstudio", "settings.json"), JSON.stringify({ downloadsFolder: lm }));
	const shards = Array.from({ length: 6 }, (_, i) => [`model-0000${i + 1}-of-00006.safetensors`, blob(`qwen38-8bit-${i}`, 4.9 * GB)] as const);
	for (const [name, b] of shards) file(join(lm, "mlx-community", "Qwen3.8-27B-8bit", name), b, 50);
	file(join(lm, "mlx-community", "Qwen3.8-27B-8bit", "config.json"), "{}", 50);
	file(join(lm, "mlx-community", "Qwen3.8-27B-4bit", "model.safetensors"), blob("qwen38-4bit", 15 * GB), 40);
	file(join(lm, "mlx-community", "Qwen3.8-27B-4bit", "config.json"), "{}");
	file(join(lm, "mlx-community", "Qwen3.6-35B-A3B-4bit", "model.safetensors"), blob("qwen36-4bit", 19 * GB), 30);
	file(join(lm, "mlx-community", "Qwen3.6-35B-A3B-4bit", "config.json"), "{}");
	file(join(lm, "mlx-community", "gemma-4-12B-it-8bit", "model.safetensors"), blob("gemma4-12b", 12 * GB), 90);
	file(join(lm, "mlx-community", "gemma-4-12B-it-8bit", "config.json"), "{}");
	const hub = join(home, ".cache", "huggingface", "hub");
	const repo = join(hub, "models--mlx-community--Qwen3.8-27B-8bit");
	file(join(repo, "refs", "main"), "abc123");
	for (const [name, b] of shards) {
		const h = sha(b);
		file(join(repo, "blobs", h), b, 45);
		mkdirSync(join(repo, "snapshots", "abc123"), { recursive: true });
		symlinkSync(`../../blobs/${h}`, join(repo, "snapshots", "abc123", name));
	}
	file(join(repo, "blobs", "e9d93d15.incomplete"), blob("incomplete", 0.34 * GB));
	const gg = join(hub, "models--unsloth--Qwen3.6-27B-GGUF");
	const ggBlob = blob("qwen36-27b-gguf", 27 * GB);
	file(join(gg, "blobs", sha(ggBlob)), ggBlob, 70);
	mkdirSync(join(gg, "snapshots", "r1"), { recursive: true });
	symlinkSync(`../../blobs/${sha(ggBlob)}`, join(gg, "snapshots", "r1", "Qwen3.6-27B-Q8_0.gguf"));

	// llama.cpp: the same file in its old flat layout and its folder layout, and an unfinished split.
	const llama = join(home, "Library", "Caches", "llama.cpp");
	const gpt = blob("gpt-oss-20b", 12.1 * GB);
	file(join(llama, "ggml-org_gpt-oss-20b-GGUF_gpt-oss-20b-mxfp4.gguf"), gpt, 360);
	file(join(llama, "ggml-org", "gpt-oss-20b-GGUF", "gpt-oss-20b-mxfp4.gguf"), gpt, 361);
	file(join(llama, "ggml-org_gpt-oss-120b-GGUF_gpt-oss-120b-mxfp4-00001-of-00003.gguf"), blob("120b", 0.012 * GB), 361);

	// oMLX: a per-model cache and its usage database.
	file(join(home, ".omlx", "cache", "splash", "Qwen3.6-35B-A3B-4bit-34ac1def", "kv.bin"), blob("omlx-36", 2.2 * GB), 45);
	file(join(home, ".omlx", "cache", "splash", "Qwen3.8-27B-4bit-18e625c8", "kv.bin"), blob("omlx-38", 30 * GB), 2);
	mkdirSync(join(home, ".omlx"), { recursive: true });
	const db = new Database(join(home, ".omlx", "usage.sqlite3"));
	db.run("CREATE TABLE model_usage_hourly (timestamp_hour INTEGER, model_id TEXT, requests INTEGER)");
	const hour = (d: number) => Math.floor((now - d * DAY) / 1000);
	for (const [m, d, n] of [["Qwen3.8-27B-4bit", 0, 2512], ["Qwen3.8-27B-8bit", 5, 396], ["Qwen3.6-35B-A3B-4bit", 3, 363], ["gemma-4-12B-it-8bit", 70, 12]] as const) db.run("INSERT INTO model_usage_hourly VALUES (?, ?, ?)", [hour(d), m, n]);
	db.close();

	// Docker Desktop's disk image (its contents come from the fake docker command).
	file(join(home, "Library", "Containers", "com.docker.docker", "Data", "vms", "0", "data", "Docker.raw"), blob("docker", 160 * GB));

	// Package caches.
	file(join(home, ".bun", "install", "cache", "pkgs.bin"), blob("bun", 17.9 * GB));
	file(join(home, ".cache", "uv", "archive.bin"), blob("uv", 13.9 * GB));
	file(join(home, "Library", "Caches", "pip", "http.bin"), blob("pip", 4.4 * GB));

	// Downloads.
	file(join(home, "Downloads", "Ollama.dmg"), blob("dmg1", 0.2 * GB), 200);
	file(join(home, "Downloads", "Codex (2).dmg"), blob("dmg2", 0.5 * GB), 150);
	file(join(home, "Downloads", "Docker.dmg"), blob("dmg3", 0.42 * GB), 365);
	file(join(home, "Downloads", "Photos (3).zip"), blob("zip", 0.7 * GB), 100);
	file(join(home, "Documents", "taxes-2025.pdf"), blob("doc", 0.01 * GB), 300);

	// Projects: a repository with three worktrees (merged and clean, dirty, unpushed) and build output.
	const g = (cwd: string, ...args: string[]) => {
		const r = Bun.spawnSync(["git", "-c", "user.name=Sandbox", "-c", "user.email=sandbox@example.invalid", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, env: { ...gitEnv(root), GIT_AUTHOR_DATE: day(60), GIT_COMMITTER_DATE: day(60) } });
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	};
	const remote = join(root, "remotes", "shop.git");
	mkdirSync(remote, { recursive: true });
	g(remote, "init", "--bare", "-q");
	const shop = join(home, "dev", "shop");
	file(join(shop, "package.json"), "{}");
	file(join(shop, ".gitignore"), "node_modules/\n");
	file(join(shop, "node_modules", "react", "index.js"), blob("nm", 1.2 * GB), 60);
	g(shop, "init", "-q");
	g(shop, "add", "package.json", ".gitignore");
	g(shop, "commit", "-qm", "First");
	g(shop, "remote", "add", "origin", remote);
	g(shop, "push", "-q", "origin", "main");
	g(shop, "remote", "set-head", "origin", "main");
	for (const [name, kind] of [["feature-search", "merged"], ["fix-cart", "dirty"], ["spike-ai", "unpushed"]] as const) {
		const wt = join(home, "worktrees", "shop", name);
		g(shop, "worktree", "add", "-q", "-b", name, wt);
		file(join(wt, "node_modules", "lib", "index.js"), blob(`nm-${name}`, 0.9 * GB), 40);
		if (kind === "merged") {
			g(wt, "push", "-q", "-u", "origin", name);
		} else if (kind === "dirty") {
			g(wt, "push", "-q", "-u", "origin", name);
			file(join(wt, "cart.ts"), "// work in progress\n");
		} else {
			file(join(wt, "idea.md"), "# idea\n");
			g(wt, "add", "idea.md");
			g(wt, "commit", "-qm", "Idea");
		}
		const gitDir = join(shop, ".git", "worktrees", name);
		const t = (now - 40 * DAY) / 1000;
		if (existsSync(join(gitDir, "index"))) utimesSync(join(gitDir, "index"), t, t);
	}
	const old = join(home, "dev", "old-site");
	file(join(old, "package.json"), "{}");
	file(join(old, ".gitignore"), "node_modules/\n");
	file(join(old, "node_modules", "x", "index.js"), blob("old", 2.4 * GB), 120);
	g(old, "init", "-q");
	g(old, "add", "package.json", ".gitignore");
	g(old, "commit", "-qm", "Old");
	const t = (now - 120 * DAY) / 1000;
	utimesSync(join(old, ".git", "index"), t, t);
}

const gitEnv = (root: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });

/** Canned answers for system commands; real git, isolated from the person's git config. */
function fakeExec(root: string, home: string, drive: string, fake: Fake, save: () => void): Exec {
	const real = realExec();
	const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	const internalTotal = 1.8e12;
	const driveTotal = 2.0e12;
	const sizes = async () => ({ internal: await treeBytes({ apparent: true, scale: SCALE }, home), drive: await treeBytes({ apparent: true, scale: SCALE }, drive) });
	const plist = (o: Record<string, string | number | boolean>) =>
		`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries(o)
			.map(([k, v]) => `<key>${k}</key>${typeof v === "boolean" ? `<${v}/>` : typeof v === "number" ? `<integer>${Math.round(v)}</integer>` : `<string>${v}</string>`}`)
			.join("")}</dict></plist>`;
	return async (argv, options) => {
		const cmd = basename(argv[0] ?? "");
		const args = argv.slice(1);
		switch (cmd) {
			case "git":
				return real(argv, { ...options, env: { ...options?.env, ...gitEnv(root) } });
			case "df": {
				const s = await sizes();
				const iFree = internalTotal - 1.2e12 - s.internal;
				const dFree = driveTotal - 0.05e12 - s.drive;
				if (args[0] === "-k") return ok(`Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x ${internalTotal / 1024} 0 ${Math.round((args[1] === drive ? dFree : iFree) / 1024)} 0% ${args[1]}\n`);
				return ok(`Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 0 0 ${iFree / 1024} 82% /\n/dev/disk16s2 0 0 ${dFree / 1024} 79% ${drive}\n`);
			}
			case "diskutil": {
				const s = await sizes();
				const mount = args.at(-1);
				if (mount === "/") return ok(plist({ VolumeName: "Macintosh HD", FilesystemType: "apfs", Internal: true, RemovableMedia: false, BusProtocol: "PCI-Express", VolumeUUID: "SANDBOX-INTERNAL", TotalSize: internalTotal, APFSContainerFree: internalTotal - 1.2e12 - s.internal }));
				if (mount === drive) return ok(plist({ VolumeName: "AI", FilesystemType: "hfs", Internal: false, RemovableMedia: false, Ejectable: true, BusProtocol: "USB", MediaName: "Samsung PSSD T7", VolumeUUID: "SANDBOX-AI-DRIVE", TotalSize: driveTotal, FreeSpace: driveTotal - 0.05e12 - s.drive }));
				return { code: 1, stdout: "", stderr: "no such volume" };
			}
			case "mdutil":
				return ok(`${args.at(-1)}:\n\tIndexing enabled.\n`);
			case "tmutil": {
				const path = args.at(-1) ?? "";
				if (args[0] === "listlocalsnapshots") return ok("Snapshots for disk /:\ncom.apple.TimeMachine.2026-11-30-143356.local\ncom.apple.TimeMachine.2026-11-30-153314.local\n");
				if (args[0] === "isexcluded") return ok(`[${fake.tmExcluded.some((p) => path === p || path.startsWith(p + "/")) || path === drive ? "Excluded" : "Included"}]  ${path}\n`);
				if (args[0] === "addexclusion") {
					fake.tmExcluded.push(path);
					save();
					return ok();
				}
				return ok();
			}
			case "launchctl":
				return { code: 1, stdout: "", stderr: "" };
			case "lsof":
			case "open":
				return ok();
			case "ps":
				return ok("COMM\n/usr/local/bin/ollama\n/Applications/Docker.app/Contents/MacOS/com.docker.backend\n");
			case "du":
				return ok(`${Math.round((await treeBytes({ apparent: true, scale: SCALE }, args.at(-1)!)) / 1024)}\t${args.at(-1)}\n`);
			case "cp": {
				const [src, dst] = args.filter((a) => !a.startsWith("-"));
				cpSync(src!, dst!, { recursive: true, preserveTimestamps: true });
				return ok();
			}
			case "ollama": {
				if (args[0] === "--version") return ok("ollama version is 0.40.10\n");
				if (args[0] === "rm") {
					const [model, tag] = (args[1] ?? "").split(":");
					const m = join(drive, "ollama-models", "manifests", "registry.ollama.ai", "library", model ?? "", tag ?? "latest");
					if (!existsSync(m)) return { code: 1, stdout: "", stderr: `Error: model '${args[1]}' not found` };
					rmSync(m);
					pruneOllama(join(drive, "ollama-models"));
					return ok(`deleted '${args[1]}'\n`);
				}
				return ok();
			}
			case "docker": {
				if (args[0] === "system") {
					const rows = [
						{ Type: "Images", TotalCount: "42", Active: "11", Size: "61.2GB", Reclaimable: fake.dockerPruned.includes("images") ? "0B" : "38.4GB (62%)" },
						{ Type: "Containers", TotalCount: "14", Active: "3", Size: "1.2GB", Reclaimable: "0.9GB (75%)" },
						{ Type: "Local Volumes", TotalCount: "9", Active: "3", Size: "12GB", Reclaimable: "9.1GB (75%)" },
						{ Type: "Build Cache", TotalCount: "380", Active: "0", Size: "24.3GB", Reclaimable: fake.dockerPruned.includes("builder") ? "0B" : "24.3GB" },
					];
					return ok(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
				}
				if (args[0] === "image" || args[0] === "builder") {
					fake.dockerPruned.push(args[0] === "image" ? "images" : "builder");
					save();
					return ok("Total reclaimed space: 38.4GB\n");
				}
				return ok();
			}
			case "bun":
			case "uv":
			case "pip3": {
				const dir = { bun: join(home, ".bun", "install", "cache"), uv: join(home, ".cache", "uv"), pip3: join(home, "Library", "Caches", "pip") }[cmd];
				for (const n of readdirSync(dir)) rmSync(join(dir, n), { recursive: true, force: true });
				return ok("Cleaned.\n");
			}
			default:
				return ok();
		}
	};
}

/** What `ollama rm` leaves: blobs no manifest uses are deleted. */
function pruneOllama(store: string) {
	const used = new Set<string>();
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else {
				const j = JSON.parse(readFileSync(p, "utf8"));
				for (const l of [...j.layers, j.config]) used.add(l.digest.replace(":", "-"));
			}
		}
	};
	walk(join(store, "manifests"));
	for (const b of readdirSync(join(store, "blobs"))) if (!used.has(b) && !b.includes("partial")) rmSync(join(store, "blobs", b));
}

/**
 * The sandbox system. `build: false` (probe mode, which runs in a staging copy of the data folder)
 * doesn't create the fixture; it's built on the first active start, and again if the data folder
 * moved, since its links and git worktrees hold absolute paths.
 */
export async function sandboxEnv(dir: string, build = true): Promise<Env> {
	mkdirSync(dir, { recursive: true });
	// Real paths throughout (macOS temp folders are links into /private), as scans resolve them.
	const root = realpathSync(dir);
	const home = join(root, "home");
	const drive = join(root, "Volumes", "AI");
	const apps = join(root, "Applications");
	const ready = join(root, "ready");
	if (build && (!existsSync(ready) || readFileSync(ready, "utf8").split("\n")[0] !== root)) {
		for (const n of readdirSync(root)) rmSync(join(root, n), { recursive: true, force: true });
		mkdirSync(home, { recursive: true });
		mkdirSync(drive, { recursive: true });
		buildFixture(root, home, drive, apps);
		writeFileSync(ready, `${root}\n${new Date().toISOString()}\n`);
	}
	const stateFile = join(root, "fake.json");
	const fake: Fake = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { tmExcluded: [], dockerPruned: [] };
	const save = () => writeFileSync(stateFile, JSON.stringify(fake));
	return {
		home,
		exec: fakeExec(root, home, drive, fake, save),
		now: () => Date.now(),
		apparent: true,
		scale: SCALE,
		sandbox: true,
		vars: {},
		path: [join(root, "bin")],
		holdRoot: join(home, ".ondisk-hold"),
		appRoot: apps,
		volumesRoot: join(root, "Volumes"),
	};
}
