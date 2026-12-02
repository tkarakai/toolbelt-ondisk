// The plugin's data folder: small JSON files written whole (write, then rename). The last scan
// lives in cache/, which history snapshots leave out because a rescan rebuilds it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HoldEntry } from "./hold";
import type { Catalogue, ScanResult, TrendPoint } from "./model";
import { DEFAULT_SETTINGS, EMPTY_DECISIONS, type Decisions, type Settings } from "./settings";

export type Activity = {
	id: string;
	at: number;
	by: string;
	title: string;
	bytes: number;
	results: { title: string; ok: boolean; message: string; bytes: number }[];
};

export type Data = {
	settings: Settings;
	decisions: Decisions;
	hold: HoldEntry[];
	activity: Activity[];
	trend: TrendPoint[];
	catalogues: Catalogue[];
	scan?: ScanResult;
};

const FILES = { settings: "settings.json", decisions: "decisions.json", hold: "hold.json", activity: "activity.json", trend: "trend.json", catalogues: "catalogues.json", scan: "cache/scan.json" } as const;

export class Store implements Data {
	settings: Settings = { ...DEFAULT_SETTINGS };
	decisions: Decisions = structuredClone(EMPTY_DECISIONS);
	hold: HoldEntry[] = [];
	activity: Activity[] = [];
	trend: TrendPoint[] = [];
	catalogues: Catalogue[] = [];
	scan?: ScanResult;

	constructor(readonly dir: string) {}

	load() {
		const read = <T>(name: string, fallback: T): T => {
			try {
				return JSON.parse(readFileSync(join(this.dir, name), "utf8")) as T;
			} catch {
				return fallback;
			}
		};
		this.settings = { ...DEFAULT_SETTINGS, ...read<Partial<Settings>>(FILES.settings, {}) };
		this.decisions = { ...structuredClone(EMPTY_DECISIONS), ...read<Partial<Decisions>>(FILES.decisions, {}) };
		this.hold = read(FILES.hold, []);
		this.activity = read(FILES.activity, []);
		this.trend = read(FILES.trend, []);
		this.catalogues = read(FILES.catalogues, []);
		this.scan = read<ScanResult | undefined>(FILES.scan, undefined);
		return this;
	}

	save(...names: (keyof typeof FILES)[]) {
		for (const name of names) {
			const file = join(this.dir, FILES[name]);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(`${file}.tmp`, JSON.stringify(this[name] ?? null, null, name === "scan" ? undefined : 1));
			renameSync(`${file}.tmp`, file);
		}
	}

	get profilesDir() {
		return join(this.dir, "profiles");
	}

	/** Records today's totals (one point per day, 120 days kept). */
	addTrend(point: TrendPoint) {
		this.trend = [...this.trend.filter((p) => p.day !== point.day), point].sort((a, b) => a.day.localeCompare(b.day)).slice(-120);
	}

	addActivity(a: Activity) {
		this.activity = [a, ...this.activity].slice(0, 200);
	}
}

/**
 * When the internal disk fills up at its recent pace: a least-squares line through the last 30
 * days of used bytes. Undefined until a week of points, or when it isn't growing.
 */
export function runway(trend: TrendPoint[], volume: string, free: number): { days: number; perWeek: number } | undefined {
	const points = trend.filter((p) => p.used[volume] !== undefined).slice(-30);
	if (points.length < 7) return undefined;
	const xs = points.map((p) => Date.parse(p.day) / 86_400_000);
	const ys = points.map((p) => p.used[volume]!);
	const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
	const my = ys.reduce((a, b) => a + b, 0) / ys.length;
	const slope = xs.reduce((s, x, i) => s + (x - mx) * (ys[i]! - my), 0) / (xs.reduce((s, x) => s + (x - mx) ** 2, 0) || 1);
	if (slope <= 0) return undefined;
	return { days: Math.round(free / slope), perWeek: slope * 7 };
}
