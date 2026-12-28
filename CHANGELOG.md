# Changelog

## [2.5.5] - 2026-12-28

### Fixed
- **Spurious `.bak-*` Backup Accumulation (#82):** Tracked per-target SHA-256 hashes (`ruleTargetHashes`) in untracked `local-state.json` so `syncMasterRules` only creates a `.bak` backup when a target file has genuine local edits or no prior hash record, instead of creating a new `.bak-*` file on every `Rules.md` edit. Also excluded `local-state.json` alongside `secrets.json` in `sync.ts` `git add` args.
- **Local Edit Backup Notice (#82):** Surfaced a `Notice` whenever genuine local edits in an AI tool rule file (such as `/learn` additions) are backed up before syncing `Rules.md`.

### Upgrade Note
- Existing `.bak-*` files accumulated in `2.5.0`–`2.5.4` are intentionally **not** deleted automatically because they may contain genuine local edits. Please review and remove any unnecessary backups manually.

## [2.5.4] - 2026-12-28

### Fixed
- **Trailing-Space `.gitignore` Deduplication (#80):** Preserved escaped trailing spaces (`\ `) when checking existing lines in `appendFilesToGitignore()`.
- **Test Cleanliness (#80):** Switched remaining direct `simpleGit()` calls in `tests/sync.test.ts` to `mkGit()` with `allowConfig: ['commit.gpgsign']`, removing the `SIMPLE_GIT_UNLISTED_CONFIG` warning.

### Added
- **P4 E2E Tests (#80):** Added `tests/e2e-paths.test.ts` covering fresh machine setup, safe link reset, and concurrent multi-device `AI-Brain/Rules.md` edits under paths containing spaces and Turkish characters.

## [2.5.3] - 2026-12-28

### Fixed
- **Non-ASCII / Turkish Filenames in Secret Scanner & Untrack (#79):** Passed `-c core.quotePath=false` to `git diff` and `git log -p` in `sync.ts` so non-ASCII filenames (e.g. `Notlar/şifre.md`) are returned unquoted and match allowlists, `git rm`, and `.gitignore`.
- **Literal `.gitignore` Patterns & `git rm` (#79):** Added `toLiteralGitignorePattern()` / `appendFilesToGitignore()` with root anchoring and escaping for `\ * ? [ ]` and trailing spaces, plus `--literal-pathspecs` in `untrackAndIgnoreFiles()`.
- **Backup Failure Safety (#79):** `syncMasterRules` now aborts overwriting a target if creating its `.bak` backup fails instead of continuing to `writeFileAtomic`.
- **Per-Target Error Isolation & Notice (#79):** Wrapped the entire per-target loop body (including `mkdirSync`) in `syncMasterRules` with `try/catch`, returning `failedCount` and surfacing a `Notice` in `main.ts` when any target fails.
- **Multi-Device Untrack Warning (#79):** Clarified in `SecurityAlertModal` that untracked files stay on disk on this machine, while pulling the untrack commit on other devices will delete them there if previously pushed.

## [2.5.2] - 2026-12-28

### Fixed
- **Lint (`obsidianmd/prefer-create-el`):** Replaced `createEl('span')` with `createSpan()` in `SecurityAlertModal.ts` (#78).
- **Dependency Security:** Upgraded `simple-git` to `^4.3.0` (`@simple-git/argv-parser@3.1.3`), resolving the vulnerability advisory (`npm audit --omit=dev`: 0 vulnerabilities), switched imports to named `{ simpleGit }`, and updated `tests/sync.test.ts` with `allowEnvironment` / `allowConfig` for `simple-git@4` isolation (#78).
- **Release Notes:** Updated `.github/workflows/release.yml` to automatically extract the version's section from `CHANGELOG.md` and generate release notes on every GitHub Release (#78).

## [2.5.1] - 2026-12-28

### Fixed
- **64-bit NTFS Inode Comparison (#77):** Switched `ino`/`dev` comparisons in `syncMasterRules` and `tests/link.test.ts` to `{ bigint: true }` (and required `nlink > 1n` for legacy hardlink detection) to eliminate IEEE 754 float rounding collisions on Windows NTFS filesystems when inode numbers exceed `Number.MAX_SAFE_INTEGER`.

## [2.5.0] - 2026-12-28

### Added
- **SecurityAlertModal Integration (#75):** Wired `SecurityAlertModal` into the `secrets-found` sync flow with redacted finding previews, provider-specific key rotation links (GitHub, Google, AWS, OpenAI, Anthropic, Groq, HuggingFace, Stripe, npm, Slack), one-click untrack & `.gitignore` ignore, and safe one-click unpushed commit recovery using `git merge-base` (with root fallback only when no remote refs exist).
- **Unlink / Reset Machine Links (#76):** Added a confirmation-gated **Unlink Links** action in settings to safely remove `~/.agents/skills` and `~/.agents/scripts` links pointing into the vault without touching vault files or non-link directories.
- **Expanded Secret Scanner (#74):** Added high-confidence detection rules for Groq (`gsk_`), HuggingFace (`hf_`), Stripe (`sk_live_`/`rk_live_`), and npm (`npm_`) tokens, plus JSON-quoted and single-quoted generic secret assignments.

### Changed
- **Atomic Copy Sync for Master Rules (#73):** Replaced `fs.linkSync` hardlinking with renderer-safe atomic temp-file+rename copying so master rule syncing works reliably on all Windows machines without Admin or Developer Mode and never silently goes stale after `git pull` inode replacement. Preserves existing valid symlinks, safely migrates legacy hardlinks without spurious `.bak` files, skips empty or merge-conflict-marker sources, uses non-clobbering timestamped `.bak` backups, and syncs on startup, rule-file edit/create (debounced), and after `git pull`.
- **README Documentation:** Clarified directory junction/symlink vs atomic copy behavior and vault-external files written during sync; removed stale contradictory `scanSecrets` note.

### Fixed
- **`.gitignore` BOM Cleanup (#74):** Automatically strip leading UTF-8 BOM from `.gitignore` before reading or updating ignore rules.

## [2.4.2] - 2026-10-02

### Fixed
- **Canonical Master Rule Migration:** Legacy per-tool rule settings now migrate correctly for custom brain folders.
- **New Machine Setup:** Gemini and Claude are linked through `GEMINI.md` and `CLAUDE.md` file targets without recreating legacy AI tool directories.
- **Whitelist Cleanup:** Empty `includedSyncPaths` remains empty and no longer suggests the obsolete `AI-Brain/gemini/plugins/` path.

## [2.4.1] - 2026-10-02

### Fixed
- **Gemini Hardlink Path:** Fixed a typo where the target hardlink for Gemini was erroneously named Rules.md instead of GEMINI.md.
- **Master Rule Migration:** Legacy per-tool rule settings now migrate to the canonical `AI-Brain/Rules.md` when it exists.
- **Legacy Directory Recreation:** New Machine Setup no longer recreates `AI-Brain/gemini` or `AI-Brain/claude` directory links; only file-level master-rule links are maintained.
- **Whitelist Cleanup:** Removed the obsolete `AI-Brain/gemini/plugins/` whitelist suggestion so an empty `includedSyncPaths` stays empty.


## [2.4.0] - 2026-10-02

### Added
- **Direct Hardlink Architecture:** AI tool configs (`~/.claude/CLAUDE.md`, etc.) are now hardlinked directly from the Vault Master Rule, rather than tracking entire tool directories inside the vault. This keeps your vault clean from cache files, conversation histories, and temporary tokens generated by AI tools.
- **Strict Release Verification:** Release workflow now validates `package.json` and `versions.json` against the release tag.
- **Included Paths Overrides:** `includedSyncPaths` are now explicitly pushed to `.gitignore` as whitelist rules and forcibly added via `git add --force`, fixing the issue where explicitly included paths were ignored by default-deny rules.

### Fixed
- **Path Traversal Security Fix:** Added strict containment checks (`path.resolve` relative checks) to prevent `.md` rules or folder settings from breaking out of the Vault directory (`../`).
- **Conflict Backup Collision:** Backup refs for conflicts now use millisecond precision and a randomized string to prevent Git ref collisions when multiple conflicts happen within the same second.
- **Removed Directory Symlinks for AI Tools:** To support the new Direct Hardlink Architecture, the Setup Wizard no longer symlinks the entire `~/.claude` or `~/.gemini/config` directories to the vault.



All notable changes to this project will be documented in this file.

## [2.2.2] - 2026-10-02
### Fixed
- **Obsidian Store Release Fix**: Untracked `main.js` from the repository and added release assets packaging to meet community directory guidelines.
- **Linter Cleanup**: Resolved unused variable and `any` typings in state migration logic.

## [2.2.1] - 2026-10-02
### Fixed
- **Source Code Cleanup**: Resolved strict ESLint warnings raised by the Obsidian community review bot.
- **Migration Typings**: Replaced `any` typing with `Record<string, unknown>` during legacy state migration.
- **Unicode Restoration**: Restored UI status bar emojis that were mangled into irregular whitespace.

## [2.2.0] - 2026-10-02
### Added
- **3-File Architecture (Zero-Conflict)**: Separated plugin configuration into three distinct files to eliminate sync conflicts and device state loss:
  1. `data.json` (Tracked & Synced): Pure UI configuration and global settings (e.g., aiTools, gitAutoPush). Safe to sync across multiple machines.
  2. `local-state.json` (Ignored): Device-specific volatile state like `deviceName`, `syncState.lastOkAt`, and `paused`. Prevents infinite Git conflicts when multiple devices sync simultaneously.
  3. `secrets.json` (Ignored): API keys.
### Fixed
- Removed tracking exceptions for `data.json`, ensuring global settings sync consistently without causing unstaged change errors or silent device state deletions during Git pulls.
- Implemented `--autostash` across all rebase operations, ensuring the plugin won't crash even if a tracked file is manually excluded via `excludedPaths`.

## [2.1.8] - 2026-10-02
### Fixed
- Fixed BOM (Byte Order Mark) issues caused by PowerShell on Windows for JSON files.
- Added silent migration to untrack data.json for users upgrading from 2.1.6.

## [2.1.7] - 2026-10-02
### Fixed
- **Sync Stabilization:** Fixed an issue where the plugin's auto-sync would fail with "cannot pull with rebase: You have unstaged changes" because data.json was hardcoded to be excluded from git add.
- **Gitignore Generation:** Changed ensureGitignore to append .obsidian/* instead of .obsidian/. This prevents the plugin from accidentally overriding users' manual un-ignores (like !.obsidian/plugins/) and resolves the "Ignored files are still tracked" error.
- Updated automated tests to assert the exclusion of secrets.json instead of data.json.

## [2.1.4] - 2026-10-01
### Fixed
- **UI UX Improvements:**
  - Display dynamic detailed messages (including blocked filenames) directly in the UI Notice instead of a generic warning.
  - Adjusted notification display durations for better readability: 15 seconds for critical blocked secrets, and 10 seconds for safe allowlist bypasses.

## [2.1.3] - 2026-09-30
### Fixed
- Hardened .obsidian/plugins/agentic-vault/*.json exclusion to support alternative repo structures (e.g. tracking .obsidian itself).
- CI BOM scanner updated to run reliably under UTF-8 locales (LC_ALL=C).
