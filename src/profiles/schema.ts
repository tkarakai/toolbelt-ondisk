// App profiles: what OnDisk knows about one app, as data. A profile says how to recognize the app,
// where its files are (including where the person told the app to keep them), what each location
// holds, how to read it (a built-in reader), what says it was used, and how the app itself removes
// things. Built-in profiles ship with the plugin; the person can import and export profiles as JSON.
import type { Restore } from "../model";

export const PROFILE_FORMAT = 1;

/** One way to find a location; candidates are tried in order and the first that exists wins. */
export type PathSource =
	/** A literal path; `~` and `{home}` expand. */
	| { path: string }
	/** An environment variable the app reads (launchctl's value first, then the shell's). */
	| { env: string; suffix?: string }
	/** A key in the app's own JSON settings file: `key` is dotted, `[0]` picks an array element. */
	| { json: string; key: string; suffix?: string };

/** The built-in readers a location can use. New kinds of reading need a plugin update. */
export type ReaderType =
	/** Ollama's `manifests/` and `blobs/`: one item per model tag, shared blobs counted once. */
	| "ollama"
	/** The Hugging Face hub cache: one item per `models--org--name` repo. */
	| "hf-hub"
	/** A folder per model, `<publisher>/<model>` (LM Studio). */
	| "model-dirs"
	/** Model files by extension (`.gguf`), with split-file and partial-download detection. */
	| "model-files"
	/** A folder per entry (oMLX's per-model caches), each one item. */
	| "entries"
	/** The location as one item (a package manager's cache). */
	| "whole"
	/** Docker's images, build cache and volumes, through the `docker` CLI. */
	| "docker";

export type Reader = {
	type: ReaderType;
	/** `model-files`: the extensions to collect. */
	extensions?: string[];
	/** `model-dirs`: how many folder levels name a model (LM Studio: 2, publisher/model). */
	depth?: number;
	/** Format of the models this location holds when the files don't say. */
	format?: "gguf" | "mlx" | "safetensors";
};

/** Evidence that the app used something. Matched to items by name (letters and digits only). */
export type UsageSource =
	/**
	 * Lines in log files: `pattern` is a regular expression with named groups `model` and,
	 * optionally, `time` (anything Date parses). `files` may end in `*` patterns. Without a time
	 * in the line, `timeFromPath` (a regex with a `time` group) dates it from the file's path.
	 */
	| { type: "log"; files: string; pattern: string; timeFromPath?: string }
	/** A read-only SQLite query returning rows of `model`, `last` (epoch ms) and `count`. */
	| { type: "sqlite"; file: string; query: string };

export type Location = {
	id: string;
	label: string;
	paths: PathSource[];
	kind: "models" | "cache" | "data";
	restore: Restore;
	reader: Reader;
	usage?: UsageSource[];
	/** Relative paths that must exist for the layout to be the one this profile knows. */
	expect?: string[];
	/**
	 * How one item is removed: an action of this profile (`{tag}`-style arguments come from the
	 * item), or moved to the holding area.
	 */
	remove?: { action: string } | { hold: true };
	/** A cleanup for the whole location (a cache's own clean command). */
	clean?: { action: string; minBytes?: number };
	/** Other profiles that read this location (oMLX reads LM Studio's models). */
	sharedWith?: string[];
	/** Re-downloadable data to keep out of Time Machine. */
	backup?: "exclude";
};

/** A command the app provides: argv, never a shell string. `{name}` placeholders come from items. */
export type Command = {
	argv: string[];
	/** The app's processes must be stopped first, or must be running (a CLI that talks to a server). */
	requires?: "stopped" | "running";
	describe: string;
};

export type Profile = {
	format: number;
	id: string;
	name: string;
	/** The profile's own revision; a higher one replaces a lower one with the same id. */
	revision: number;
	description?: string;
	app?: {
		/** App bundles that mean the app is installed. */
		bundles?: string[];
		/** Executables the app installs (looked up in the usual folders). */
		executables?: string[];
		/** Process names (as `ps -axo comm` shows their last path part). */
		processes?: string[];
		/** A command printing the app's version. */
		version?: string[];
	};
	/** App versions this profile was checked against, as written ("0.12 – 0.14"); informational. */
	tested?: string;
	locations: Location[];
	commands?: Record<string, Command>;
	/**
	 * Evidence this app leaves about models stored by any app (oMLX logs requests for the models
	 * it serves from LM Studio's folder). Matched to model items by name.
	 */
	usage?: UsageSource[];
};

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const READERS: ReaderType[] = ["ollama", "hf-hub", "model-dirs", "model-files", "entries", "whole", "docker"];
const RESTORES: Restore[] = ["instant", "rebuild", "redownload", "irreplaceable"];
const PLACEHOLDER = /^\{[a-z]+\}$/;

/** Checks an untrusted profile. Returns problems; an empty list means it's usable. */
export function profileProblems(value: unknown): string[] {
	const p = value as Profile;
	const out: string[] = [];
	const fail = (s: string) => out.push(s);
	if (!p || typeof p !== "object") return ["A profile is a JSON object."];
	if (p.format !== PROFILE_FORMAT) fail(`format must be ${PROFILE_FORMAT}.`);
	if (typeof p.id !== "string" || !ID.test(p.id)) fail("id must be lowercase letters, digits and dashes.");
	if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 80) fail("name is required (at most 80 characters).");
	if (!Number.isInteger(p.revision) || p.revision < 1) fail("revision must be a whole number from 1.");
	if (!Array.isArray(p.locations) || !p.locations.length) fail("locations must list at least one location.");
	const commands = p.commands ?? {};
	if (typeof commands !== "object" || Array.isArray(commands)) fail("commands must be an object.");
	for (const [name, c] of Object.entries(commands)) {
		if (!ID.test(name)) fail(`command "${name}": its name must be lowercase letters, digits and dashes.`);
		if (!Array.isArray(c?.argv) || !c.argv.length || c.argv.some((a) => typeof a !== "string" || !a)) fail(`command "${name}": argv must be a list of words.`);
		else {
			const exe = c.argv[0]!;
			if (exe.includes("{") || /[;&|`$<>]/.test(c.argv.join(" "))) fail(`command "${name}": no shell characters, and the program can't be a placeholder.`);
			if (!(p.app?.executables ?? []).some((e) => e === exe || e.split("/").pop() === exe)) fail(`command "${name}": its program must be one of the profile's app executables.`);
			for (const a of c.argv) if (a.includes("{") && !PLACEHOLDER.test(a)) fail(`command "${name}": a placeholder must be a whole word, like {tag}.`);
		}
		if (c?.requires !== undefined && c.requires !== "stopped" && c.requires !== "running") fail(`command "${name}": requires is "stopped" or "running".`);
		if (typeof c?.describe !== "string" || !c.describe) fail(`command "${name}": describe says what it does.`);
	}
	for (const u of p.usage ?? []) usageProblems(u, "usage").forEach(fail);
	const ids = new Set<string>();
	for (const [i, l] of (Array.isArray(p.locations) ? p.locations : []).entries()) {
		const at = `location ${l?.id ?? i + 1}`;
		if (!l || typeof l !== "object") {
			fail(`${at}: must be an object.`);
			continue;
		}
		if (!ID.test(l.id ?? "")) fail(`${at}: id must be lowercase letters, digits and dashes.`);
		if (ids.has(l.id)) fail(`${at}: ids must be unique.`);
		ids.add(l.id);
		if (typeof l.label !== "string" || !l.label) fail(`${at}: label is required.`);
		if (!Array.isArray(l.paths) || !l.paths.length) fail(`${at}: paths must list at least one source.`);
		for (const s of l.paths ?? []) {
			const ok = ("path" in s && typeof s.path === "string" && (s.path.startsWith("/") || s.path.startsWith("~"))) || ("env" in s && /^[A-Z_][A-Z0-9_]*$/.test(s.env)) || ("json" in s && typeof s.json === "string" && typeof s.key === "string");
			if (!ok) fail(`${at}: each path source is an absolute path, an environment variable or a JSON settings key.`);
		}
		if (!["models", "cache", "data"].includes(l.kind)) fail(`${at}: kind is models, cache or data.`);
		if (!RESTORES.includes(l.restore)) fail(`${at}: restore is ${RESTORES.join(", ")}.`);
		if (!READERS.includes(l.reader?.type)) fail(`${at}: reader is one of ${READERS.join(", ")}.`);
		for (const u of l.usage ?? []) usageProblems(u, at).forEach(fail);
		const action = l.remove && "action" in l.remove ? l.remove.action : undefined;
		if (action && !commands[action]) fail(`${at}: remove names a command the profile doesn't have.`);
		if (l.clean && !commands[l.clean.action]) fail(`${at}: clean names a command the profile doesn't have.`);
	}
	return out;
}

function usageProblems(u: UsageSource, at: string): string[] {
	if (u?.type === "log") {
		if (typeof u.files !== "string" || !(u.files.startsWith("/") || u.files.startsWith("~"))) return [`${at}: a log source names its files by absolute path.`];
		try {
			new RegExp(u.pattern);
			if (u.timeFromPath) new RegExp(u.timeFromPath);
		} catch {
			return [`${at}: a log pattern isn't a valid regular expression.`];
		}
		return u.pattern.includes("(?<model>") ? [] : [`${at}: a log pattern needs a (?<model>…) group.`];
	}
	if (u?.type === "sqlite") {
		if (typeof u.file !== "string" || !(u.file.startsWith("/") || u.file.startsWith("~"))) return [`${at}: a SQLite source names its file by absolute path.`];
		return /^\s*select\b/i.test(u.query ?? "") && !u.query.includes(";") ? [] : [`${at}: a SQLite usage query is a single SELECT.`];
	}
	return [`${at}: usage sources are log or sqlite.`];
}
