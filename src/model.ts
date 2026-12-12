// Core types shared by scanners, the suggestion engine, plans and screens. Pure data, no I/O.

/** How something comes back after it's removed. */
export type Restore = "instant" | "rebuild" | "redownload" | "irreplaceable";

/** What kind of thing an item is. */
export type ItemKind = "model" | "cache" | "build" | "worktree" | "installer" | "docker" | "data";

/** A model's identity, parsed from its names (identity.ts). */
export type ModelIdentity = {
	/** The model family with its variant, normalized: "qwen3.8", "qwen3-embedding", "gpt-oss". */
	family: string;
	/** The family without its version: "qwen", "gemma", "gpt-oss". */
	base: string;
	/** Its generation as a number (3.8 for qwen3.8), when the name carries one. */
	generation?: number;
	/** Variant words that make a different model: "coder", "vl", "embedding", "instruct"… */
	variant: string[];
	/** Parameter count as written: "27b", "0.6b", "270m". */
	params?: string;
	/** Quantization as written: "q4_k_m", "8bit", "bf16", "mxfp4". */
	quant?: string;
	format: "gguf" | "mlx" | "safetensors" | "other";
	/** What the person reads: "Qwen3.8 27B". */
	display: string;
};

/** Evidence that something was used. */
export type Usage = { source: string; last?: number; count?: number };

/** A file inside an item, for duplicate detection. */
export type FileRef = { rel: string; path: string; bytes: number; digest?: string };

/** How an item is removed: moved to the holding area, or through its app's own command. */
export type Removal =
	| { kind: "hold" }
	| { kind: "command"; profile: string; action: string; args: Record<string, string> }
	| { kind: "worktree"; repo: string };

export type Item = {
	/** Stable id: `<owner>:<location>:<relative path>`. */
	id: string;
	kind: ItemKind;
	/** Profile id (or a built-in owner: "dev", "downloads"). */
	owner: string;
	/** The profile location id, when it came from one. */
	location?: string;
	title: string;
	/** Absolute path (real path, symlinks resolved). */
	path: string;
	/** Mount point of the volume it lives on. */
	volume: string;
	/** Physical bytes on disk. */
	bytes: number;
	/** Bytes only this item holds (shared blobs excluded); what removing it frees. */
	unique?: number;
	restore: Restore;
	/** Last modification of the item itself (download or build time). */
	modified?: number;
	usage: Usage[];
	model?: ModelIdentity;
	files?: FileRef[];
	removal?: Removal;
	/** Facts for screens and rules ("alias of gemma3:4b", "partial download"). */
	notes: string[];
	/** Free-form facts for rules (ollama tag, git branch, project). */
	meta: Record<string, string>;
};

/** A mounted volume. */
export type Volume = {
	mount: string;
	name: string;
	uuid?: string;
	fs: string;
	internal: boolean;
	removable: boolean;
	protocol?: string;
	device?: string;
	total: number;
	free: number;
	spotlight?: boolean;
	timeMachineExcluded?: boolean;
	snapshots?: number;
};

/** A drive seen before: its catalogue survives disconnection. */
export type Catalogue = {
	uuid: string;
	name: string;
	fs: string;
	device?: string;
	total: number;
	free: number;
	lastSeen: number;
	/** Top-level folders and the models found there. */
	entries: { path: string; bytes: number; title?: string }[];
};

/** One line of the space ledger: space by owner. */
export type LedgerEntry = {
	id: string;
	label: string;
	bytes: number;
	/** How much of it can come back (rebuilt or downloaded again). */
	restorable: number;
	/** Biggest parts, for the details. */
	parts: { label: string; path: string; bytes: number }[];
};

/** A safety check run right before a step. */
export type CheckKind = "exists" | "not-open" | "app-stopped" | "app-running" | "git-clean" | "git-pushed" | "same-bytes" | "free-space" | "installed";
export type Check = { kind: CheckKind; label: string; arg?: string };

/** What a step does. */
export type Op =
	/** `after`: what brings the files back once the holding area deletes them. */
	| { type: "hold"; paths: string[]; after?: Restore }
	| { type: "command"; profile: string; argv: string[] }
	| { type: "clone"; keep: string; dup: string; pairs: { keep: string; dup: string }[] }
	| { type: "worktree-remove"; repo: string; path: string; branch: string }
	| { type: "move-link"; from: string; to: string }
	| { type: "tm-exclude"; path: string };

export type Step = {
	id: string;
	title: string;
	/** How it's done, verbatim: the command or the move. */
	how: string;
	bytes: number;
	restore: Restore;
	op: Op;
	checks: Check[];
	/** Checked in the review dialog unless the person unchecks it. */
	preselected: boolean;
	/** Items this step removes or changes (for pins and records). */
	items: string[];
};

export type Confidence = "safe" | "review";

export type Suggestion = {
	id: string;
	rule: string;
	title: string;
	why: string;
	/** Disk bytes it frees (backup-only savings are 0 here and in `backup`). */
	bytes: number;
	/** Backup space it saves (Time Machine exclusions). */
	backup?: number;
	confidence: Confidence;
	tags: string[];
	/** The screen where its items are shown. */
	screen: "overview" | "models" | "drives" | "developer";
	steps: Step[];
};

/** A trend point: used bytes per volume and per ledger owner, once a day. */
export type TrendPoint = { day: string; used: Record<string, number>; owners: Record<string, number> };

export type ScanResult = {
	at: number;
	took: number;
	volumes: Volume[];
	items: Item[];
	ledger: LedgerEntry[];
	/** Problems with drives or app setups ("Ollama's models are on AI"). */
	issues: Issue[];
	/** Profiles seen and their state. */
	profiles: ProfileState[];
	/** What couldn't be read, for the log and the Apps screen. */
	errors: string[];
};

export type Issue = { id: string; volume: string; tone: "danger" | "warning" | "info"; title: string; detail?: string };

export type ProfileState = {
	id: string;
	name: string;
	source: "built-in" | "imported";
	revision: number;
	installed: boolean;
	version?: string;
	/** Layout checks failed: shown read-only. */
	outdated?: string;
	trusted: boolean;
	locations: { id: string; label: string; kind: string; path?: string; configured?: string; volume?: string; bytes: number; items: number; backup?: boolean; tmExcluded?: boolean }[];
	problems: string[];
};
