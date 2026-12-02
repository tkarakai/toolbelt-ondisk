// Installers left in Downloads for apps that are already installed, and repeated downloads.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileBytes, type Env } from "./env";
import type { Item } from "./model";

/** Disk images and packages only: a zip in Downloads is as likely to be someone's photos. */
const INSTALLER = /\.(dmg|pkg)$/i;

/** "oMLX-0.7.1rc1-macos26-27.dmg" → "omlx"; "Codex (2).dmg" → "codex"; "LM-Studio-0.3.dmg" → "lmstudio". */
export const installerName = (file: string) =>
	file
		.replace(INSTALLER, "")
		.replace(/\s*\(\d+\)$/, "")
		.replace(/[-_ ]?(v?\d[\w.]*|arm64|x64|x86_64|universal|mac(os)?\w*|darwin|installer|setup|official|latest|release)\b.*$/i, "")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");

export async function installedApps(env: Env): Promise<Map<string, string>> {
	const apps = new Map<string, string>();
	for (const dir of [env.appRoot, join(env.home, "Applications")]) {
		let names: string[] = [];
		try {
			names = await readdir(dir);
		} catch {}
		for (const n of names) if (n.endsWith(".app")) apps.set(n.replace(/\.app$/, "").toLowerCase().replace(/[^a-z0-9]/g, ""), join(dir, n));
	}
	return apps;
}

export async function scanDownloads(env: Env): Promise<Item[]> {
	const dir = join(env.home, "Downloads");
	let names: string[] = [];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const apps = await installedApps(env);
	const items: Item[] = [];
	for (const name of names) {
		if (!INSTALLER.test(name)) continue;
		const path = join(dir, name);
		const st = await lstat(path).catch(() => undefined);
		if (!st?.isFile()) continue;
		const key = installerName(name);
		const app = key.length >= 3 ? [...apps.entries()].find(([k]) => k === key || (key.length >= 4 && (k.startsWith(key) || key.startsWith(k))))?.[1] : undefined;
		const repeat = /\s\(\d+\)\.\w+$/.test(name);
		items.push({
			id: `downloads:installer:${name}`,
			kind: "installer",
			owner: "downloads",
			title: name,
			path,
			volume: "",
			bytes: fileBytes(env, st),
			restore: app ? "redownload" : "instant",
			modified: st.mtimeMs,
			usage: [],
			notes: [app ? `${app.split("/").pop()!.replace(/\.app$/, "")} is installed` : repeat ? "A repeated download" : "An installer"],
			removal: { kind: "hold" },
			meta: { app: app ?? "", key },
		});
	}
	return items;
}
