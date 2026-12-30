# Changelog

## Unreleased

## 0.1.0-rc.9 — 2026-12-30
- Rebuilt with updated development dependencies (Bun types 1.5, TypeScript 7.1). What OnDisk does is unchanged.

## 0.1.0-rc.8 — 2026-12-22
- OnDisk's Settings page moves out of its tabs into ToolBelt's Settings → Plugin settings, opened by the cog in OnDisk's header, with ToolBelt 0.46.0 or newer; its ⌘S tab shortcut goes with it. Older ToolBelt versions keep it as a tab.

## 0.1.0-rc.7 — 2026-12-22
- Rebuilt with updated development dependencies (Bun types 1.4.5) and CI checks. What OnDisk does is unchanged.

## 0.1.0-rc.6 — 2026-12-13
- Built with ToolBelt SDK 0.21.0 (was 0.19.0). Snooze, Unsnooze, Keep and Stop keeping are declared `revertible: true`, the SDK's new spelling of `revert: true`. Revert works as before.

## 0.1.0-rc.5 — 2026-12-12
- Built with ToolBelt SDK 0.19.0 (was 0.18.1). An agent's change to one of its fields is refused, instead of overwriting it, when the field changed since the agent read it (with ToolBelt 0.27.0).

## 0.1.0-rc.4 — 2026-12-12
- Holding area: the held items fill the screen, also with items checked. The activity moved to its own window (Activity… in the toolbar), where it scrolls.
- Holding area: Restore and Delete now show their progress (which item, how much is deleted so far), both are disabled until they finish, and Stop ends the work after the current item. The list shrinks as each item is done, and what's left stays held.
- Holding area: Delete now asks first in a summary: how many items, how much space, what brings each kind back (rebuildable, download again), with items whose way back isn't recorded flagged, and the biggest ones by name. A new "After deletion" column shows the same for each item.
- Holding area: an item whose delete failed or was cut off is marked "partly deleted" and can only be deleted, never restored half-way.
- Holding area: OnDisk deletes only an item's own folder directly inside a holding area (`~/.ondisk-hold` or a drive's `.ondisk-hold`), never a link, and never anything a record points to outside it; such an item fails and is listed in Activity.
- Holding area: the result says how much was deleted and the drive's free space before and after, and that Time Machine local snapshots give back the rest within a day.

## 0.1.0-rc.3 — 2026-12-12
- Holding area: the list of held items stays visible after a big apply. The activity below it used to list every step and squeezed the list out of view, hiding Restore and Delete now. Each activity entry now shows at most a few lines (what was skipped and why, plus a count of what was done), and only the latest entries.
- Holding area: check several held items, or all of them, to restore or delete them together.

## 0.1.0-rc.2 — 2026-12-07
- OnDisk now shows in ToolBelt's menu bar popover as lines (and under "For you" on a paired device), replacing its quick view. A drive with under 10% free shows first, for example "Macintosh HD has 41 GB left · 9% free · 103 GB is safe to reclaim", listing the safe suggestions on that drive; Review… opens the main window on Drives with the review of those steps. The biggest safe suggestions of 1 GB or more (up to five; not the ones a nearly full drive already lists) follow, each with its steps and sizes: Review… opens its review on Overview, Not now hides it for 30 days. Nothing is removed from the popover: Apply stays in the review.
- Not now and Keep now confirm with a toast ("Hidden for 30 days", "Kept: not suggested again") that has an Undo button, on every screen.
- Requires ToolBelt 0.20.0 (SDK 0.17.0).

## 0.1.0-rc.1 — 2026-12-02
- First version: OnDisk shows what's on your disks and USB drives and suggests how to reclaim space, asking before anything changes.
- **Overview:** free space on every drive, what's safe to reclaim, a runway forecast once a week of scans exists, ranked suggestions, and where the internal disk's space goes by owner (models, Docker, build output, projects, caches, app data, your files).
- **Models:** every local model across Ollama, LM Studio, Hugging Face, llama.cpp and oMLX, grouped by model whatever the app or format, with use from the apps' own records (Ollama's logs, oMLX's usage database, LM Studio's logs). It finds identical copies and makes them share their disk blocks (APFS clones, both apps keep working), copies of the same model nobody uses, older generations, unfinished downloads and caches of unused models.
- **Drives:** each drive's format, connection, Spotlight and Time Machine state, apps that keep their files on a USB drive (and what happens when it's unplugged), a catalogue of drives that aren't connected, keeping downloadable models out of Time Machine, and moving cold models to a USB drive with a link back.
- **Developer:** worktrees offered only when git says they're clean, pushed and without stashes, and nothing is working in them (ones T3 Code or Orca made are left unchecked, since removing them there keeps those apps in sync); build output of idle projects; Docker's unused images and build cache; package caches cleaned with each tool's own command.
- **Review and holding area:** every change goes through a review listing each step, exactly how it's done and the checks that run first. Files move to a holding area on the same drive and can be restored for 14 days; apps' own removals (ollama rm, docker prune) say they're undone by downloading again. Keep an item to never see it suggested, or hide a suggestion for 30 days; both can be reverted from your history.
- **App profiles:** what OnDisk knows about each app is a JSON profile (where its files are, what restores them, what says they're used, how the app removes things). Import and export profiles; an imported profile's commands run only after you trust them, and a profile whose app changed its layout turns read-only instead of guessing.
- Agents can read every screen and propose changes; applying always asks you, with the exact steps in the approval.
- Sandbox mode uses a scratch home with fake drives and apps.
- Requires Toolbelt 0.15.0 (SDK 0.12.0).
