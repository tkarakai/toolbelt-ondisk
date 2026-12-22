# OnDisk architecture

OnDisk is a portable Toolbelt plugin (protocol 3, SDK 0.17.0, Toolbelt 0.20.0+). One Bun process
scans, suggests, applies reviewed steps, renders six content screens (tabs) and one settings screen (`settings`, `role: "settings"`, shown in ToolBelt's Settings) and sends its lines.

## Modules

| File | Role |
| --- | --- |
| `src/index.ts` | Entry point: `definePlugin(createPlugin())`. |
| `src/plugin.ts` | State, lifecycle, scheduling, events, previews and reverts. |
| `src/env.ts` | The system seam (`Env`): commands as argv, sizes, paths. Everything else reaches the Mac through it. |
| `src/sandbox.ts` | Sandbox `Env`: a scratch home, fake drive and canned command output. |
| `src/profiles/schema.ts` | App profile types and validation of untrusted profiles. |
| `src/profiles/registry.ts` | Built-in plus imported profiles; resolving locations, programs, versions; filling commands. |
| `profiles/*.json` | The built-in app profiles. |
| `src/readers.ts` | Built-in readers: Ollama, the Hugging Face hub cache, model folders, model files, entries, whole folders, Docker. |
| `src/usage.ts` | Usage evidence from apps' logs and SQLite databases, matched to items by name. |
| `src/identity.ts` | Model identity from names (family, generation, size, quantization, format). |
| `src/volumes.ts`, `src/plist.ts` | Drives from `df` and `diskutil info -plist`; Spotlight, Time Machine, snapshots. |
| `src/dev.ts` | Git working trees, worktree state and build output under the project folders. |
| `src/downloads.ts` | Installers in Downloads for installed apps. |
| `src/ledger.ts` | The internal disk by owner. |
| `src/scan.ts` | One scan: drives, profiles, projects, Downloads, ledger, issues, catalogues. |
| `src/suggest.ts` | Rules that turn a scan into suggestions and steps. No I/O. |
| `src/apply.ts` | Runs reviewed steps: checks first, then the step. |
| `src/hold.ts` | The holding area. |
| `src/store.ts`, `src/settings.ts` | Data files, settings, decisions, trend and runway. |
| `src/ui.ts` | Screens as pure functions of state. |
| `src/lines.ts` | Lines for the menu bar popover, from the scan and the suggestions. No I/O. |

## Scanning

A scan is read-only and runs in the background (the screens show its progress; the page summary
says "Scanning…"). Active mode scans on start when the last scan is older than the schedule
(daily by default) and checks hourly; probe mode never scans or starts timers. Steps:

1. Drives: `df -kP` mount points (the startup disk and `/Volumes/*`), `diskutil info -plist`,
   `mdutil -s`, `tmutil isexcluded` and local snapshots.
2. Profiles: each location resolves to the first existing path from its sources (environment
   variable via `launchctl getenv`, the app's JSON settings, a literal path), symlinks resolved.
   Missing `expect` paths make the profile *outdated*: its location is sized as one item with no
   removal. Otherwise its reader lists items; location and profile usage sources attach evidence.
   Profile-level usage attaches only to locations that name that profile in `sharedWith`.
3. Projects: git working trees under the project folders, read without fetching
   (`GIT_OPTIONAL_LOCKS=0`); worktree state from `status`, `branch -r --contains`, upstream
   tracking and stashes; processes' working folders from `lsof -d cwd`; build output by
   `BUILD_DIRS` (each with its sibling or content check).
4. Downloads: `.dmg`/`.pkg` only, matched to installed apps by name.
5. The ledger (full scans only): `du -skx` of home's top level, `~/Library`'s big folders one level
   in and `/Applications`; measured items are claims taken out of the folder they sit in and given
   to their owner; the remainder of used space is "macOS and other". Quick rescans after a change
   keep the previous ledger.
6. Catalogues of connected external drives; drive issues (apps keeping files on a drive, Spotlight
   on model drives, HFS+, nearly full).

Sizes are disk blocks (`st_blocks`), each inode once, links not followed. Ollama tags count their
blobs; `unique` is what only that tag holds, which is what `ollama rm` frees. APFS clones are
indistinguishable from copies to `du`, so clones OnDisk made are remembered in
`decisions.shared` and not suggested again. The ledger counts each clone in full (Bun and pnpm
install by cloning), so "Build output" can read high and "macOS and other" low.

## Suggestions

`suggest()` applies these rules in order; an item taken by an earlier rule isn't offered again.
Kept items (`decisions.keep`) are excluded, snoozed suggestions are hidden until their time, and
suggestions under 1 MB are dropped.

| Rule | Offers | Default |
| --- | --- | --- |
| duplicate | Identical model files in two places (digest, or same repo with the same file names and sizes, or one file with the same name and size): clone on the same APFS volume, else remove the less used copy | checked when cloning |
| partial | Unfinished downloads (Ollama partial blobs, missing split parts, Hugging Face `.incomplete`) | checked |
| copies | The same model and size stored more than once where some copies have no use within the unused period | unchecked |
| superseded | Unused models with a newer generation of the same family on any drive | unchecked |
| worktrees | Clean, pushed, stash-free, unused worktrees idle past the threshold; ones an app made and tracks (`WORKTREE_APPS`: T3 Code, Orca, Conductor, Claude Code) say so and point to the app | checked, unless an app made it |
| build | Build output of projects idle past the threshold, not in offered worktrees | checked |
| docker | Unused images and build cache (`docker image prune -a -f`, `docker builder prune -f`) | checked |
| caches | Package caches over 500 MB, with the tool's own clean command (or the holding area) | checked for commands |
| derived | oMLX per-model caches unused for 30 days | checked |
| installers | Installers in Downloads | checked when the app is installed |
| backup | Re-downloadable locations over 1 GB on the internal disk that Time Machine backs up | checked |
| placement | Large internal models unused for 30 days: move to the external drive with the most room, link back | unchecked |

Each step carries `how` (shown verbatim), `restore`, `checks` and the item ids it changes.

## Review and apply

`review`, `review-all` and `review-item` open a per-instance draft (the page's dialog) with one
switch per step (`review` form, `view` effect). `apply` (declared `destructive`, with a preview)
closes the dialog, returns the step ids and runs the steps in the background. Each step's checks run
right before it (`exists`, `not-open` from one `lsof` per apply, `app-running`/`app-stopped` from
`ps`, `installed`, `git-clean`, `git-pushed`, `same-bytes` full comparison, `free-space`); a failed
check skips the step. Results go to the activity log and a toast; a quick rescan follows.

Operations: `hold` (rename into the holding area of the path's volume; all or nothing), `command`
(the profile's program resolved through its executables, argv only), `clone` (`cp -c -p` of the
kept file next to the other, then rename over it), `worktree-remove` (`git worktree remove`
without `--force`), `move-link` (copy to the drive, compare sizes, hold the original, link back)
and `tm-exclude` (`tmutil addexclusion`).

`prepare` refuses while an apply runs; a scan is read-only and stops.

## Lines

`recompute` (start, the end of a scan, a decision or settings change, the hourly check) sets the
badge and replaces the plugin's lines (`ui.lines`, `src/lines.ts`):

- **A nearly full drive** (the scan's `full:<mount>` issue, under 10% free): urgency `late`, id the
  issue's id (its list item on Drives, the line's `screen`), "Macintosh HD has 41 GB left",
  "9% free · 103 GB is safe to reclaim". Its facts are the safe suggestions that free space on
  that drive, biggest first (five and a count when there are more than six); sizes are the checked
  steps on that drive. One button, Review… (`review`, `leaves`), offered while something is safe
  to reclaim there.
- **Safe suggestions of 1 GB or more** (the ones the badge counts), biggest first, at most five:
  urgency `later`, id the suggestion's id (its row on Overview), "<title> · <size>", the reason is
  the suggestion's `why`, the facts its steps with sizes. A suggestion listed in a nearly full
  drive's facts gets no line of its own. Buttons: Review… (`review`, `leaves`) and Not now
  (`snooze`, in place).

`review` from surface `lines` opens the draft for the event's instance and calls `ctx.navigate`:
Overview with the suggestion selected, or Drives with the issue selected, where a `full:<mount>`
row id reviews every safe step on that drive. The same action from a screen doesn't navigate.
`snooze` answers with the toast "Hidden for 30 days" and `keep` with "Kept: not suggested again";
each has an Undo button (`unsnooze`, `unkeep`, with the row id as payload). `apply` is
`destructive`, so it can't be a line's button, and `keep` isn't one because it takes an item id,
not a suggestion's.

## Holding area

`~/.ondisk-hold` on the internal disk and `<drive>/.ondisk-hold` on others, each with
`.metadata_never_index` (and a Time Machine exclusion internally). `hold.json` records each entry's
files, size, who removed it and when it expires. Restore renames back and refuses when something
new is at the original path; a drive move's restore removes the link and the drive copy. Expired
entries are deleted on start and hourly in active mode.

The screen's table fills the page, so nothing tall may sit beside it: a tall sibling squeezes the
table to no rows, and the page doesn't scroll. The screen holds only the progress bar, one line
of totals and the table; the activity opens from the toolbar's Activity… in a dialog that scrolls
(the latest 50 entries; an entry with more than 12 results shows a count of what was done and the
failures). An "After deletion" column says what brings each item back once it's deleted
(`HoldEntry.after`, from the hold step's `op.after`, which is the item's own `restore`; older
entries say "Not recorded").

Deleting for good always goes through a confirmation: Delete now… (`empty-held`, one row or the
checked rows) opens the `delete-held` dialog with the count, size, free space now, the items
grouped by what brings them back (way back not recorded or can't be brought back first, in
warning tone) and the biggest by name; its button (`delete-held`, destructive, with an agent
preview of the same list) starts the job. Restore and delete run as a `hold` job: "Checking free
space…", then a progress bar naming the item and the space deleted so far; Restore and Delete
now… are disabled, and Stop (`stop-hold`) ends it after the current item. An entry gets
`deleting` (a timestamp) and is saved before its folder is touched, and leaves `hold.json` once
the folder is gone, so the list shrinks as it goes and an entry whose delete failed or was cut off
stays listed as partly deleted: its row offers only Show in Finder and Delete now…, and
`restoreEntry` refuses it. Expired entries are purged the same way.

`heldDir` decides what may be touched: every file of the entry must sit directly in
`<root>/<entry id>/`, where `<root>` is `~/.ondisk-hold` or `<mount>/.ondisk-hold` for a scanned
drive, and neither the root nor the entry's folder may be a link; otherwise the restore or delete
fails without touching anything and the failure goes to the activity. `rm` removes links inside
the folder, not what they point to. The result (toast and activity) says how much was deleted and
each drive's free space before and after (df), notes that Time Machine local snapshots release the
rest within a day, and says when the person stopped it and how many stay held. Restore and Delete now work on one row (`rowId`) or on the checked rows
(`rowIds`, the table's bulk actions); a bulk restore restores what it can and records the rest as
failures.

## Data

The data folder holds `settings.json`, `decisions.json` (keep, snoozed, trusted profiles, shared
clones), `hold.json`, `activity.json`, `trend.json` (one point per day, 120 days),
`catalogues.json`, `profiles/` (imported profiles) and `cache/scan.json`. History snapshots
exclude `cache/` and `sandbox/`. Files are written whole by write-then-rename before an event's
result. Data schema 1, no migration yet.

## Agents

Access `act`. Agents read every screen with their own views, open reviews (`view`), and their
`apply` always asks the person (destructive), with `onPreview` listing the checked steps and
commands. `trust-profile` is person-only. `snooze`, `unsnooze`, `keep` and `unkeep` record history and revert. Agents read the lines through
`toolbelt_status`; they can't press their buttons.

## Sandbox

With `ctx.sandbox`, `sandboxEnv(<data>/sandbox)` builds a scratch home on the first active start
(probe mode runs in a staging copy, so it doesn't build; a moved folder rebuilds, since links and
worktrees hold absolute paths). Files are small and stand for big ones (`SCALE` = 1000). A fake
external drive, fake `df`, `diskutil`, `tmutil`, `lsof`, `ps`, `docker`, `ollama` and caches'
clean commands keep state in `fake.json`; git runs for real on scratch repositories with
`GIT_CONFIG_GLOBAL=/dev/null`.

## Testing

- `test/units.test.ts`: identity, profile validation, parsers, runway and suggestion rules.
- `test/plugin.test.ts`: the plugin in the SDK's fake host on the sandbox: every screen renders
  without rejections, suggestions, declarations, the lines and their buttons (Review… navigation and
  dialog, Not now and its Undo, a nearly full drive on a copy of the scan), an agent preview, cloning, holding and restoring,
  a dirty worktree refused at apply time, keep and its revert, and a refused profile import.
- `scripts/verify-package.ts`: the built archive extracted alone, probed, started in sandbox mode,
  every screen rendered and validated, the lines checked, prepared and shut down.
