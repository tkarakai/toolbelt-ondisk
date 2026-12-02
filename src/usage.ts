// Usage evidence from apps' own records: log lines and SQLite tables a profile names. File access
// times aren't used: backups, Spotlight and scanners touch everything, so they say nothing.
import { Database } from "bun:sqlite";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { expand, type Env } from "./env";
import { squash } from "./identity";
import type { Item, Usage } from "./model";
import type { UsageSource } from "./profiles/schema";

export type Evidence = { key: string; last?: number; count: number };

const MAX_LOG_BYTES = 32 * 1024 * 1024;

async function globFiles(env: Env, pattern: string): Promise<string[]> {
	const path = expand(env, pattern);
	if (!path.includes("*")) return [path];
	const glob = new Bun.Glob(path.replace(/^\//, ""));
	const out: string[] = [];
	try {
		for await (const m of glob.scan({ cwd: "/", onlyFiles: true })) out.push("/" + m);
	} catch {}
	return out;
}

/** Evidence keyed by squashed model name (and blob file names, for logs that name blobs). */
export async function readEvidence(env: Env, source: UsageSource): Promise<Evidence[]> {
	const out = new Map<string, Evidence>();
	const add = (raw: string, last: number | undefined, count = 1) => {
		const name = raw.replace(/["',]+$/, "");
		for (const key of new Set([squash(name), squash(basename(name)), squash(name.replace(/^.*\//, "").replace(/:latest$/, ""))])) {
			if (!key) continue;
			const e = out.get(key) ?? { key, count: 0 };
			e.count += count;
			if (last && (!e.last || last > e.last)) e.last = last;
			out.set(key, e);
		}
	};
	if (source.type === "log") {
		const re = new RegExp(source.pattern, "g");
		const fromPath = source.timeFromPath ? new RegExp(source.timeFromPath) : undefined;
		for (const file of await globFiles(env, source.files)) {
			let text: string;
			try {
				const st = await stat(file);
				if (st.size > MAX_LOG_BYTES) continue;
				text = await readFile(file, "utf8");
			} catch {
				continue;
			}
			const fileTime = fromPath ? Date.parse(file.match(fromPath)?.groups?.time ?? "") : NaN;
			for (const m of text.matchAll(re)) {
				const model = m.groups?.model;
				if (!model) continue;
				const t = m.groups?.time ? Date.parse(m.groups.time) : fileTime;
				add(model, Number.isFinite(t) ? t : undefined);
			}
		}
	} else {
		const file = expand(env, source.file);
		try {
			await stat(file);
			const db = new Database(file, { readonly: true });
			try {
				for (const row of db.query(source.query).all() as { model?: string; last?: number; count?: number }[]) {
					if (typeof row.model === "string") add(row.model, typeof row.last === "number" ? row.last : undefined, Number(row.count) || 1);
				}
			} finally {
				db.close();
			}
		} catch {}
	}
	return [...out.values()];
}

/** Attaches evidence to items whose names match (meta.names: squashed names, space-separated). */
export function attachEvidence(items: Item[], evidence: Evidence[], source: string) {
	const byKey = new Map(evidence.map((e) => [e.key, e]));
	for (const item of items) {
		const names = (item.meta.names ?? "").split(" ").filter(Boolean);
		let best: Usage | undefined;
		for (const n of names) {
			const e = byKey.get(n);
			if (!e) continue;
			best = { source, last: Math.max(best?.last ?? 0, e.last ?? 0) || undefined, count: (best?.count ?? 0) + e.count };
		}
		if (best) item.usage.push(best);
	}
}

/** The latest use any evidence shows. */
export const lastUsed = (item: Item) => item.usage.reduce<number | undefined>((t, u) => (u.last && (!t || u.last > t) ? u.last : t), undefined);
export const useCount = (item: Item) => item.usage.reduce((n, u) => n + (u.count ?? 0), 0);
