// Deleting many held items, end to end in the fake host on a sandbox seeded with held folders:
// the confirmation, progress, Stop, the list shrinking as it goes, partly deleted items, and the
// checks that keep a delete inside the holding area.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import type { Node } from "@toolbelt/sdk";
import { emptyEntry, heldDir, holdRoots, restoreEntry, type HoldEntry } from "../src/hold";
import { createPlugin } from "../src/plugin";
import { sandboxEnv } from "../src/sandbox";

const COUNT = 60;
const dir = mkdtempSync(join(tmpdir(), "ondisk-holding-"));
let host: ReturnType<typeof fakeHost>;
let home = "";
let holdRoot = "";
const outside = () => join(home, "Documents", "keep-me.txt");
const strayFile = () => join(home, "Projects", "stray", "0-file.txt");

const text = (n: unknown) => JSON.stringify(n);
const tree = () => host.tree("screen:holding") as Extract<Node, { type: "page" }>;
const table = () => tree().children.find((n) => n.type === "table" && n.id === "holding") as Extract<Node, { type: "table" }>;
const until = async (check: () => boolean, ms = 60_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
};
const busy = () => !String(tree()?.summary ?? "").startsWith("Scanned");
const heldOnDisk = (): HoldEntry[] => JSON.parse(readFileSync(join(dir, "hold.json"), "utf8"));
const toasts = () => host.messages.filter((m) => (m as { type?: string }).type === "toast").map((m) => (m as { text: string }).text);

beforeAll(async () => {
	const env = await sandboxEnv(join(dir, "sandbox"));
	home = env.home;
	holdRoot = env.holdRoot;
	mkdirSync(join(home, "Documents"), { recursive: true });
	writeFileSync(outside(), "precious");
	const now = Date.now();
	const entries: HoldEntry[] = [];
	for (let i = 0; i < COUNT; i++) {
		const id = `e${String(i).padStart(3, "0")}`;
		const folder = join(holdRoot, id, "0-node_modules");
		mkdirSync(join(folder, "pkg"), { recursive: true });
		for (let f = 0; f < 150; f++) writeFileSync(join(folder, "pkg", `f${f}.js`), "x".repeat(200));
		// Links out of the holding area: deleting must remove the links, never what they point to.
		symlinkSync(outside(), join(folder, "link-to-file"));
		symlinkSync(join(home, "Documents"), join(folder, "link-to-folder"));
		entries.push({ id, title: `project ${i}: node_modules`, at: now - i, expires: now + 14 * 86_400_000, by: "You", bytes: 1e9, after: "rebuild", files: [{ from: join(home, "Projects", `p${i}`, "node_modules"), to: folder }] });
	}
	// A record pointing outside the holding area (a corrupt or tampered hold.json): never deleted.
	mkdirSync(join(home, "Projects", "stray"), { recursive: true });
	writeFileSync(strayFile(), "not held");
	entries.push({ id: "stray", title: "stray record", at: now - 999, expires: now + 86_400_000, by: "You", bytes: 5e8, files: [{ from: join(home, "x"), to: strayFile() }] });
	// One whose earlier delete was cut off.
	mkdirSync(join(holdRoot, "half", "0-venv"), { recursive: true });
	entries.push({ id: "half", title: "half deleted", at: now - 1000, expires: now + 86_400_000, by: "You", bytes: 2e8, after: "rebuild", deleting: now - 5000, files: [{ from: join(home, "Projects", "h", ".venv"), to: join(holdRoot, "half", "0-venv") }] });
	writeFileSync(join(dir, "hold.json"), JSON.stringify(entries));

	// Every progress step repaints, so the test sees each one however fast the machine deletes.
	host = fakeHost(createPlugin({ dir, repaintMs: 0 }), { sandbox: true });
	await host.hello(["ui.core", "ui.action-key", "lifecycle", "ui.rich-fields", "navigate", "ui.timeline", "ui.lines", "ui.history"]);
	await host.open("screen:holding");
	await until(() => !!tree() && !busy(), 120_000);
}, 180_000);

afterAll(() => {
	host?.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("deleting held items", () => {
	test("a partly deleted item offers only Delete now and refuses Restore", async () => {
		const half = table().rows.find((r) => r.id === "half")!;
		expect(half.actions).toEqual(["reveal", "empty-held"]);
		expect(text(half)).toContain("partly deleted");
		const r = await host.event("screen:holding", "restore", { rowId: "half" });
		expect(r.error).toContain("can't be restored");
		expect(existsSync(join(holdRoot, "half"))).toBe(true);
	});

	test("Delete now asks first, saying how many, how much and what brings them back", async () => {
		const ids = table().rows.map((r) => r.id);
		expect(ids.length).toBe(COUNT + 2);
		await host.event("screen:holding", "empty-held", { rowIds: ids });
		const dialog = tree().dialog!;
		expect(dialog.id).toBe("delete-held");
		expect(dialog.title).toBe(`Delete ${COUNT + 2} items for good?`);
		expect(text(dialog)).toContain("rebuildable");
		expect(text(dialog)).toContain("way back not recorded");
		expect(heldOnDisk().length).toBe(COUNT + 2);
		// An agent asking to delete sees the same list in its approval.
		await host.open("screen:holding", "agent:test");
		await host.event("screen:holding", "empty-held", { rowIds: ids }, { instance: "agent:test", origin: "agent" });
		const p = await host.preview("screen:holding", "delete-held", { dialog: "delete-held" }, { instance: "agent:test" });
		expect(text(p)).toContain(`${COUNT + 2} held items`);
		await host.event("screen:holding", "dialog-close", { dialog: "delete-held" }, { instance: "agent:test", origin: "agent" });
		// Cancelling deletes nothing.
		await host.event("screen:holding", "dialog-close", { dialog: "delete-held" });
		expect(tree().dialog).toBeUndefined();
		expect(heldOnDisk().length).toBe(COUNT + 2);
	});

	test("Stop ends it after the current item; what's left stays held and matches the disk", async () => {
		await host.event("screen:holding", "empty-held", { rowIds: table().rows.map((r) => r.id) });
		const before = toasts().length;
		await host.event("screen:holding", "delete-held", { dialog: "delete-held" });
		await host.event("screen:holding", "stop-hold", {});
		await until(() => toasts().length > before && !busy());
		expect(toasts().at(-1)).toContain("you stopped it");
		await host.event("screen:holding", "activity", {});
		expect(text(tree().dialog)).toContain("you stopped it");
		await host.event("screen:holding", "dialog-close", { dialog: "activity" });
		const left = heldOnDisk();
		expect(left.length).toBeGreaterThan(0);
		expect(table().rows.length).toBe(left.length);
		for (const e of left) if (!e.deleting) expect(existsSync(e.files[0]!.to)).toBe(true);
	});

	test("deleting the rest shows progress, shrinks the list as it goes and never leaves the holding area", async () => {
		await host.event("screen:holding", "empty-held", { rowIds: table().rows.map((r) => r.id) });
		const before = toasts().length;
		const from = host.messages.length;
		const start = table().rows.length;
		await host.event("screen:holding", "delete-held", { dialog: "delete-held" });
		await until(() => toasts().length > before && !busy());
		// Every screen the plugin sent while it worked, in order.
		const pages = host.messages
			.slice(from)
			.filter((m) => (m as { type?: string; surface?: string }).type === "render" && (m as { surface?: string }).surface === "screen:holding")
			.map((m) => (m as unknown as { tree: Extract<Node, { type: "page" }> }).tree);
		// Screens sent while deleting (the rescan after it has a progress bar of its own).
		const working = pages.filter((p) => p.summary === "Working on the holding area…");
		expect(working.length).toBeGreaterThan(0);
		for (const p of working) {
			expect(p.actions?.some((a) => a.id === "stop-hold")).toBe(true);
			const t = p.children.find((n) => n.type === "table") as Extract<Node, { type: "table" }>;
			expect(t.bulkActions?.every((a) => a.disabled)).toBe(true);
		}
		// The list shrinks one item at a time: every count from the start down to the one refused.
		const counts = pages.map((p) => (p.children.find((n) => n.type === "table") as Extract<Node, { type: "table" }>).rows.length);
		for (let n = start; n >= 1; n--) expect(counts).toContain(n);
		expect(counts.every((n, i) => i === 0 || n <= counts[i - 1]!)).toBe(true);
		// Only the stray record is left: it points outside the holding area, so it was refused.
		expect(heldOnDisk().map((e) => e.id)).toEqual(["stray"]);
		expect(table().rows.map((r) => r.id)).toEqual(["stray"]);
		expect(existsSync(strayFile())).toBe(true);
		expect(readFileSync(outside(), "utf8")).toBe("precious");
		expect(toasts().at(-1)).toContain("1 failed");
		await host.event("screen:holding", "activity", {});
		expect(text(tree().dialog)).toContain("isn't in a holding area");
	});
});

describe("holding-area checks", () => {
	const entry = (id: string, to: string): HoldEntry => ({ id, title: id, at: 0, expires: 0, by: "You", bytes: 0, files: [{ from: "/nowhere", to }] });

	test("only an entry's own folder directly in a holding area passes", async () => {
		const roots = holdRoots({ holdRoot } as never, ["/", "/Volumes/AI"]);
		expect(roots).toEqual([holdRoot, "/Volumes/AI/.ondisk-hold"]);
		mkdirSync(join(holdRoot, "ok1"), { recursive: true });
		expect(await heldDir(entry("ok1", join(holdRoot, "ok1", "0-x")), roots)).toBe(join(holdRoot, "ok1"));
		await expect(heldDir(entry("ok1", join(holdRoot, "other", "0-x")), roots)).rejects.toThrow("isn't this item's");
		await expect(heldDir(entry("x", join(home, "x", "0-y")), roots)).rejects.toThrow("isn't in a holding area");
		await expect(heldDir(entry("x", join(holdRoot, "..", "Documents", "x", "0-y")), roots)).rejects.toThrow("isn't in a holding area");
		await expect(heldDir(entry("x", "/elsewhere/.ondisk-hold/x/0-y"), roots)).rejects.toThrow("isn't in a holding area");
	});

	test("a held folder that is a link isn't followed", async () => {
		const roots = [holdRoot];
		mkdirSync(join(home, "Documents", "target"), { recursive: true });
		writeFileSync(join(home, "Documents", "target", "a.txt"), "keep");
		symlinkSync(join(home, "Documents", "target"), join(holdRoot, "linked"));
		await expect(emptyEntry(entry("linked", join(holdRoot, "linked", "a.txt")), roots)).rejects.toThrow("isn't a plain folder");
		expect(existsSync(join(home, "Documents", "target", "a.txt"))).toBe(true);
	});

	test("a partly deleted entry is never restored", async () => {
		await expect(restoreEntry({ ...entry("ok1", join(holdRoot, "ok1", "0-x")), deleting: 1 }, [holdRoot])).rejects.toThrow("partly deleted");
	});
});
