// Mounted drives: the internal disk and anything under /Volumes, with what macOS says about them.
import type { Env } from "./env";
import type { Volume } from "./model";
import { parsePlist } from "./plist";

const asRecord = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown) => (typeof v === "number" ? v : 0);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Mount points worth showing: the startup disk and drives under /Volumes (not simulators or system mounts). */
export async function listMounts(env: Env): Promise<string[]> {
	const r = await env.exec(["/bin/df", "-kP"], { timeout: 10_000 });
	const mounts = r.stdout
		.split("\n")
		.slice(1)
		.map((l) => l.split(/\s+/).slice(5).join(" "))
		.filter((m) => m && m.startsWith(env.volumesRoot + "/") && !m.slice(env.volumesRoot.length + 1).includes("/"));
	return ["/", ...new Set(mounts)];
}

export async function readVolume(env: Env, mount: string): Promise<Volume | undefined> {
	const r = await env.exec(["/usr/sbin/diskutil", "info", "-plist", mount], { timeout: 10_000 });
	if (r.code !== 0) return undefined;
	const d = asRecord(parsePlist(r.stdout));
	const fs = str(d.FilesystemType) ?? "unknown";
	const internal = d.Internal === true;
	const volume: Volume = {
		mount,
		name: mount === "/" ? "Macintosh HD" : (str(d.VolumeName) ?? mount.split("/").pop()!),
		uuid: str(d.VolumeUUID),
		fs: fs === "hfs" ? "HFS+" : fs === "apfs" ? "APFS" : fs === "exfat" ? "exFAT" : fs === "msdos" ? "FAT" : fs,
		internal,
		removable: d.RemovableMedia === true || d.Ejectable === true || !internal,
		protocol: str(d.BusProtocol),
		device: str(d.MediaName) ?? str(d.IORegistryEntryName),
		total: num(d.TotalSize) || num(d.Size),
		free: num(d.APFSContainerFree) || num(d.FreeSpace),
	};
	const md = await env.exec(["/usr/bin/mdutil", "-s", mount], { timeout: 10_000 });
	volume.spotlight = /Indexing enabled/i.test(md.stdout);
	if (mount === "/") {
		const snaps = await env.exec(["/usr/bin/tmutil", "listlocalsnapshots", "/"], { timeout: 10_000 });
		volume.snapshots = snaps.stdout.split("\n").filter((l) => l.includes("com.apple.")).length;
	} else {
		volume.timeMachineExcluded = await timeMachineExcluded(env, mount);
	}
	return volume;
}

export async function timeMachineExcluded(env: Env, path: string): Promise<boolean | undefined> {
	const r = await env.exec(["/usr/bin/tmutil", "isexcluded", path], { timeout: 10_000 });
	if (r.code !== 0) return undefined;
	return /\[Excluded\]/.test(r.stdout);
}

export async function listVolumes(env: Env): Promise<Volume[]> {
	const out: Volume[] = [];
	for (const mount of await listMounts(env)) {
		const v = await readVolume(env, mount);
		if (v && v.total > 0) out.push(v);
	}
	return out;
}

/** The volume a path is on: the longest mount point that contains it. */
export function volumeOf(volumes: Volume[], path: string): Volume | undefined {
	let best: Volume | undefined;
	for (const v of volumes) {
		const inside = v.mount === "/" || path === v.mount || path.startsWith(v.mount + "/");
		if (inside && (!best || v.mount.length > best.mount.length)) best = v;
	}
	return best;
}
