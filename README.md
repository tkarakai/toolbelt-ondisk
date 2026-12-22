# OnDisk

A [Toolbelt](https://github.com/tkarakai/toolbelt) plugin that knows what's on your disks and USB
drives and helps you reclaim space safely. It understands the apps that own the files (local
model runners, Docker, git, package managers), uses their own records to tell what you use, and
removes things the way each app does. It suggests; you review and confirm every change.

## Screens

- **Overview**: free space per drive, what's safe to reclaim, a runway forecast, ranked
  suggestions and where the internal disk's space goes, by owner.
- **Models**: local models across Ollama, LM Studio, Hugging Face, llama.cpp and oMLX, grouped
  by model whatever the app or format, with use from the apps' records. Identical copies,
  unused copies, older generations, unfinished downloads.
- **Drives**: each drive's format, connection, Spotlight and Time Machine state; apps that keep
  their files on a USB drive; catalogues of drives that aren't connected; backup and placement
  suggestions.
- **Developer**: worktrees (only clean, pushed and unused ones are offered), build output of idle
  projects, Docker, package caches.
- **Holding area**: removed files, restorable until they expire, and the activity log.
- **Apps**: the app profiles in use, import and export.
- **Settings**, in ToolBelt's Settings → Plugin settings (the cog in OnDisk's header): project
  folders, thresholds, how long removed items are kept, scan schedule.

In ToolBelt's menu bar popover (and "For you" on a paired device) OnDisk shows a drive that is
nearly full, with what's safe to reclaim on it, and the biggest safe suggestions of 1 GB or more.
Review… opens the review in the main window; Not now hides a suggestion for 30 days, with Undo.
Nothing is removed from the popover.

## How it stays safe

- Nothing changes until you press Apply in a review that lists each step, exactly how it's done
  (the command, or the move) and the checks that run first. Agents get the same review in their
  approval.
- Removed files move to a holding area on the same drive (a rename: instant, no copying) and are
  deleted only when they expire. Apps' own removals (`ollama rm`, `docker image prune`) are marked
  as undone by downloading again.
- Identical model files in two apps on an APFS disk are cloned, not deleted: both apps keep a
  working copy that takes the space once.
- Worktrees are offered only when git says they're clean, pushed and without stashes, and no
  process is working in them; `git worktree remove` refuses anything else anyway.
- Documents, photos, zips and Docker volumes are never suggested.

## App profiles

What OnDisk knows about an app is a JSON profile in [profiles/](profiles/): where its files are
(including where you told the app to keep them), what restores them, what says they're used and
how the app removes things. Profiles can be exported, edited and imported without a plugin update;
see [docs/profiles.md](docs/profiles.md).

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run package && bun scripts/verify-package.ts
```

Try it in ToolBelt's plugin development mode on a sandboxed profile: the plugin then works on a
scratch home with fake drives and apps (`src/sandbox.ts`). See
[docs/architecture.md](docs/architecture.md) and [docs/releases.md](docs/releases.md).
