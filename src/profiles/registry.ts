// The profiles in use: the built-in ones, replaced or added to by profiles the person imported.
// Also resolves a profile against this Mac: where its locations are and which executables exist.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { exists, expand, which, type Env } from "../env";
import { profileProblems, type Command, type Location, type PathSource, type Profile } from "./schema";
import bun from "../../profiles/bun.json";
import docker from "../../profiles/docker.json";
import homebrew from "../../profiles/homebrew.json";
import huggingface from "../../profiles/huggingface.json";
import llamacpp from "../../profiles/llamacpp.json";
import lmstudio from "../../profiles/lmstudio.json";
import npm from "../../profiles/npm.json";
import ollama from "../../profiles/ollama.json";
import omlx from "../../profiles/omlx.json";
import pip from "../../profiles/pip.json";
import playwright from "../../profiles/playwright.json";
import pnpm from "../../profiles/pnpm.json";
import puppeteer from "../../profiles/puppeteer.json";
import uv from "../../profiles/uv.json";
import yarn from "../../profiles/yarn.json";

export const BUILT_IN = [ollama, lmstudio, huggingface, llamacpp, omlx, docker, bun, uv, npm, pip, yarn, pnpm, homebrew, playwright, puppeteer] as unknown as Profile[];

export type LoadedProfile = { profile: Profile; source: "built-in" | "imported"; file?: string };

/**
 * Built-ins plus imported profiles from `<dataDir>/profiles/*.json`. An imported profile replaces
 * a built-in with the same id when its revision is at least as high; a broken file is skipped
 * and reported.
 */
export async function loadProfiles(dir: string | undefined): Promise<{ profiles: LoadedProfile[]; errors: string[] }> {
	const byId = new Map<string, LoadedProfile>(BUILT_IN.map((p) => [p.id, { profile: p, source: "built-in" }]));
	const errors: string[] = [];
	let names: string[] = [];
	if (dir) {
		try {
			names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
		} catch {}
	}
	for (const name of names) {
		const file = join(dir!, name);
		try {
			const value = JSON.parse(await readFile(file, "utf8"));
			const problems = profileProblems(value);
			if (problems.length) {
				errors.push(`${name}: ${problems[0]}`);
				continue;
			}
			const p = value as Profile;
			const current = byId.get(p.id);
			if (current && current.source === "built-in" && current.profile.revision > p.revision) {
				errors.push(`${name}: the built-in ${p.name} profile is newer (revision ${current.profile.revision}), so it's used instead.`);
				continue;
			}
			byId.set(p.id, { profile: p, source: "imported", file });
		} catch (error) {
			errors.push(`${name}: ${(error as Error).message}`);
		}
	}
	return { profiles: [...byId.values()], errors };
}

/** Reads `launchctl getenv NAME` (what apps started from the Dock see), then the shell's value. */
export async function appVar(env: Env, name: string): Promise<string | undefined> {
	const r = await env.exec(["/bin/launchctl", "getenv", name], { timeout: 3000 });
	const v = r.code === 0 ? r.stdout.trim() : "";
	return v || env.vars[name] || undefined;
}

const jsonKey = (value: unknown, key: string): unknown =>
	key.split(".").reduce<unknown>((v, part) => {
		const m = part.match(/^([^[\]]*)(?:\[(\d+)\])?$/);
		if (!m || v === null || typeof v !== "object") return undefined;
		let next = m[1] ? (v as Record<string, unknown>)[m[1]] : v;
		if (m[2] !== undefined) next = Array.isArray(next) ? next[Number(m[2])] : undefined;
		return next;
	}, value);

/** Where a location is on this Mac: the first source that names an existing folder. */
export async function resolveLocation(env: Env, location: Location): Promise<{ configured: string; real: string; via: PathSource } | undefined> {
	for (const source of location.paths) {
		let path: string | undefined;
		if ("path" in source) path = expand(env, source.path);
		else if ("env" in source) {
			const v = await appVar(env, source.env);
			path = v ? expand(env, v) + (source.suffix ?? "") : undefined;
		} else {
			try {
				const v = jsonKey(JSON.parse(await readFile(expand(env, source.json), "utf8")), source.key);
				path = typeof v === "string" && v ? expand(env, v) + (source.suffix ?? "") : undefined;
			} catch {}
		}
		if (!path) continue;
		try {
			const real = await realpath(path);
			if ((await stat(real)).isDirectory()) return { configured: path, real, via: source };
		} catch {}
	}
	return undefined;
}

/**
 * The executable for a command's program: a listed path or pattern for it (`~/.nvm/…/bin/npm`,
 * newest match), else the search path.
 */
export async function resolveProgram(env: Env, profile: Profile, program: string): Promise<string | undefined> {
	for (const entry of profile.app?.executables ?? []) {
		if (entry.split("/").pop() !== program || !entry.includes("/")) continue;
		if (entry.includes("*")) {
			const glob = new Bun.Glob(expand(env, entry).replace(/^\//, ""));
			const found = [];
			for await (const m of glob.scan({ cwd: "/", onlyFiles: true, followSymlinks: true })) found.push("/" + m);
			if (found.length) return found.sort(compareVersionsInPath).at(-1);
		} else if (await exists(expand(env, entry))) return expand(env, entry);
	}
	return which(env, program);
}

const compareVersionsInPath = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** A bundle path, inside the scratch Applications folder in sandbox mode. */
export const appPath = (env: Env, bundle: string) => (bundle.startsWith("/Applications/") ? join(env.appRoot, bundle.slice("/Applications/".length)) : expand(env, bundle));

/** Whether the app is on this Mac: a bundle, an executable, or one of its locations. */
export async function installed(env: Env, profile: Profile): Promise<boolean> {
	for (const b of profile.app?.bundles ?? []) if (await exists(appPath(env, b))) return true;
	for (const e of profile.app?.executables ?? []) if (await resolveProgram(env, profile, e.split("/").pop()!)) return true;
	return false;
}

/** The app's version, from its version command (first line). */
export async function appVersion(env: Env, profile: Profile): Promise<string | undefined> {
	const argv = profile.app?.version;
	if (!argv?.length) return undefined;
	const program = await resolveProgram(env, profile, argv[0]!);
	if (!program) return undefined;
	const r = await env.exec([program, ...argv.slice(1)], { timeout: 5000 });
	const line = (r.stdout || r.stderr).split("\n").find((l) => /\d/.test(l));
	return line?.match(/\d+(?:\.\d+)+(?:[-.\w]*)?/)?.[0];
}

/** A command with its placeholders filled in, or why it can't be. */
export function fillCommand(command: Command, args: Record<string, string>): string[] | string {
	const out: string[] = [];
	for (const word of command.argv) {
		const m = word.match(/^\{([a-z]+)\}$/);
		if (!m) {
			out.push(word);
			continue;
		}
		const v = args[m[1]!];
		if (v === undefined || v === "") return `No value for {${m[1]}}.`;
		if (v.startsWith("-")) return `{${m[1]}} can't start with a dash.`;
		out.push(v);
	}
	return out;
}
