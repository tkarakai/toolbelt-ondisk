# toolbelt-ondisk — notes for coding agents

Read [README.md](README.md), [docs/architecture.md](docs/architecture.md) and
[docs/profiles.md](docs/profiles.md). Read [docs/releases.md](docs/releases.md) before any version,
tag or publication work. Keep these documents accurate when behavior or contracts change; write
maintenance references, not diaries.

## Workflow

- Never use the no-mistakes tool, plugin, skill or pipeline. Work directly.
- One agent per checkout. Stop and ask if unexpected edits appear.
- Never commit directly to `main`; use a branch and a PR and let CI pass. The user owns merges;
  merging a validated release PR authorizes its CI publication. Do not enable auto-merge unasked.
- Add user-visible changes to `## Unreleased` in `CHANGELOG.md`. Feature PRs do not bump
  versions; use a release PR. The version stays 0.0.0 until the first release PR.
- Pin workflow actions to full SHAs and keep permissions minimal. Allowed actions are
  GitHub-owned actions, `oven-sh/setup-bun` and `zizmorcore/zizmor-action`.

## Safety rules (the plugin deletes things)

- Suggest and confirm only: nothing changes without the review dialog's Apply (declared
  `destructive`, so agents always ask). No automatic removals besides emptying expired items the
  person already removed.
- Every step re-runs its checks right before it runs; a failed check skips that step.
- Files move to the holding area by rename on the same volume. Never copy-then-delete into the
  holding area, never `rm` an item directly, and never follow links when sizing or moving.
- Worktrees: only clean, pushed, stash-free and unused ones; `git worktree remove` without
  `--force`. Never touch a repository's main working tree.
- Commands run as argv through the profile's own program, never a shell. Imported profiles run no
  commands until trusted. A profile whose `expect` paths are missing is read-only.
- Never suggest irreplaceable data (documents, photos, zips in Downloads, Docker volumes).
- Usage evidence comes from apps' own records; never infer "unused" from access times.
- Sandbox mode (`ctx.sandbox`) uses `src/sandbox.ts` only: scratch files, fake commands, real git
  on scratch repositories with the person's git config ignored.

## Implementation and validation

- Use Bun commands, not node/npm/yarn/pnpm or other test runners. CI uses Bun 1.4.4.
- Depend on the pinned public SDK package. New UI needs are host/SDK contracts: add them in the
  Toolbelt repo, wait for the SDK release, then pin it here with a matching `requires.host`.
- App knowledge belongs in `profiles/*.json`, not in code. A new kind of reading is a reader in
  `src/readers.ts` plus `ReaderType` in `src/profiles/schema.ts` and docs/profiles.md.
- Keep `src/ui.ts` pure and `src/suggest.ts` free of I/O. All system access goes through `Env`.
- Keep the plugin id, data files and settings keys stable. Schema changes need a migration.
- Run `bun run typecheck`, `bun test`, `bun run package` and `bun scripts/verify-package.ts`.
  Check the UI in ToolBelt's plugin development mode on a sandboxed profile (the browser preview
  is sandboxed by default). Read-only scans of the real Mac are fine; never apply real changes
  while testing.

Follow the [release procedure](docs/releases.md). Local builds create files only. Published bytes
are immutable; corrections require a new version.
