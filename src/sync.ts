import * as fs from 'fs';
import * as path from 'path';
import type { SimpleGit } from 'simple-git';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { scanDiff, scanFileNames, Finding } from './secretScan';
import { resolveRebaseConflicts } from './conflict';
import { appendFilesToGitignore } from './util';

const execFileAsync = promisify(execFile);

// NOTE: this file must NOT import 'obsidian' so vitest can load it.
// main.ts should call syncVault() and only handle Notices / status bar.

export type SyncStatus =
  | 'ok'
  | 'conflict'
  | 'rebase-in-progress'
  | 'no-remote'
  | 'not-a-repo'
  | 'secrets-found'
  | 'error';

export interface SyncOptions {
  vaultPath: string;
  commitMessage: string;
  autoPush: boolean;
  remote?: string; // default: origin
  scanSecrets?: boolean; // default: true
  allowPublicRemote?: boolean;
  allowedPaths?: string[];
  excludedPaths?: string[];
  includedPaths?: string[];
  /** 'keep-local-copy' (default): remote wins, local version saved as *.conflict-local-*. 'abort': old behaviour. */
  conflictStrategy?: 'keep-local-copy' | 'abort';
  device?: string; // used in conflict-copy names; default: hostname
  now?: () => Date; // injectable for tests
}

export interface SyncResult {
  status: SyncStatus;
  message?: string;
  committed: boolean;
  pushed: boolean;
  findings?: Finding[];
  hasUnpushedSecrets?: boolean;
  skippedByAllowlist?: string[];
  /** repo-relative paths of local versions that were saved because of a conflict (remote version was applied) */
  conflictCopies?: string[];
}

export function maskSecrets(msg: string): string {
  return msg.replace(/https?:\/\/[^\s/@]+@/g, 'https://***@');
}

function isMidRebase(vaultPath: string): boolean {
  const gitDir = path.join(vaultPath, '.git');
  return ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.join(gitDir, d)));
}

async function currentBranch(git: SimpleGit): Promise<string> {
  try {
    // works on an unborn branch too (fresh `git init`)
    return (await git.raw(['symbolic-ref', '--short', 'HEAD']).catch(() => '')).trim() || 'main';
  } catch {
    return 'main';
  }
}

async function unstageAll(git: SimpleGit): Promise<void> {
  try {
    await git.raw(['reset', '-q']);
  } catch {
    await git.raw(['rm', '-r', '--cached', '-q', '--', '.']); // unborn branch fallback
  }
}

async function hasCommits(git: SimpleGit): Promise<boolean> {
  try {
    await git.raw(['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function uncommitUnpushedCommits(
  git: SimpleGit,
  remote: string = 'origin',
): Promise<{ uncommitted: boolean; mode: 'merge-base' | 'root' | 'none' }> {
  let baseRef: string | null = null;
  try {
    await git.raw(['rev-parse', '--verify', '@{u}']);
    baseRef = '@{u}';
  } catch {
    baseRef = null;
  }

  if (!baseRef) {
    const branch = await currentBranch(git);
    const trackingCandidate = `refs/remotes/${remote}/${branch}`;
    try {
      await git.raw(['rev-parse', '--verify', trackingCandidate]);
      baseRef = trackingCandidate;
    } catch {
      baseRef = null;
    }
  }

  if (baseRef) {
    const base = (await git.raw(['merge-base', 'HEAD', baseRef])).trim();
    const head = (await git.raw(['rev-parse', 'HEAD'])).trim();
    if (!base || base === head) return { uncommitted: false, mode: 'none' };
    await git.raw(['reset', '--soft', base]);
    await unstageAll(git);
    return { uncommitted: true, mode: 'merge-base' };
  }

  const remoteRefs = (await git.raw(['for-each-ref', '--format=%(refname)', `refs/remotes/${remote}`])).trim();
  if (remoteRefs.length > 0) {
    throw new Error('Cannot safely determine unpushed commit boundary: no matching remote tracking branch found.');
  }

  if (!(await hasCommits(git))) return { uncommitted: false, mode: 'none' };
  const symRef = (await git.raw(['symbolic-ref', 'HEAD'])).trim();
  await git.raw(['update-ref', '-d', symRef]);
  await unstageAll(git);
  return { uncommitted: true, mode: 'root' };
}

export async function untrackAndIgnoreFiles(
  git: SimpleGit,
  vaultPath: string,
  files: string[],
): Promise<void> {
  if (files.length === 0) return;
  await git.raw(['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '--', ...files]);
  appendFilesToGitignore(vaultPath, files);
}

export async function syncVault(git: SimpleGit, opts: SyncOptions): Promise<SyncResult> {
  const remote = opts.remote ?? 'origin';
  const result: SyncResult = { status: 'ok', committed: false, pushed: false };

  try {
    if (!(await git.checkIsRepo())) return { ...result, status: 'not-a-repo' };

    if (isMidRebase(opts.vaultPath)) {
      return {
        ...result,
        status: 'rebase-in-progress',
        message: 'Rebase in progress. Resolve conflicts or abort.',
      };
    }

    
    // 0. check for tracked ignored files (fail securely before doing anything)
    const trackedStr = await git.raw(['ls-files', '-ci', '--exclude-standard', '-z']); // removed .catch() so it fails closed
    let tracked = trackedStr.split('\0').filter(Boolean);
    
    // Auto-fix for 2.1.6/2.1.7 migration: if only harmless plugin JSON files are tracked-ignored, untrack them automatically
    const pluginJsonFiles = tracked.filter(f => f.match(/^(\.obsidian\/)?plugins\/agentic-vault\/(data|manifest)\.json$/));
    if (pluginJsonFiles.length > 0) {
      await git.raw(['rm', '--cached', '--ignore-unmatch', ...pluginJsonFiles]);
      tracked = tracked.filter(f => !f.match(/^(\.obsidian\/)?plugins\/agentic-vault\/(data|manifest)\.json$/));
    }

    if (tracked.length > 0) {
      return {
        ...result,
        status: 'error',
        message: 'DANGER: Ignored files are still tracked by Git! Sync stopped to prevent secrets leaking. Please untrack them using git rm -r --cached.',
      };
    }

    // 1. commit local changes first
    const addArgs = [
      '.',
      ':(exclude,glob)**/plugins/agentic-vault/secrets.json',
      ':(exclude,glob)**/plugins/agentic-vault/local-state.json',
    ];
    if (opts.excludedPaths && opts.excludedPaths.length > 0) {
      opts.excludedPaths.forEach(p => addArgs.push(`:(exclude)${p}`));
    }
    await git.raw(['add', ...addArgs]);

      if (opts.includedPaths && opts.includedPaths.length > 0) {
        await git.raw(['add', '--force', ...opts.includedPaths]);
      }


    // 1b. secret scan of what is about to be committed; on a hit, unstage everything and stop
    const shouldScan = opts.scanSecrets !== false;
    if (shouldScan) {
      
      const diff = await git.raw(['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff']);
      const names = (await git.raw(['-c', 'core.quotePath=false', 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])).split('\0').filter(Boolean);
      const stagedFindings = [...scanFileNames(names), ...scanDiff(diff)];

      // Scan unpushed commits using git log -p
      let unpushedFindings: Finding[] = [];
      try {
        const unpushedDiff = await git.raw(['-c', 'core.quotePath=false', 'log', '-p', '-m', '--format=', 'HEAD', '--not', '--remotes=' + remote]);
        unpushedFindings = scanDiff(unpushedDiff);
      } catch {
        // Ignored if there are no commits yet
      }

      let filteredStaged = stagedFindings;
      let filteredUnpushed = unpushedFindings;
      if (opts.allowedPaths && opts.allowedPaths.length > 0) {
        const normalize = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
        const normalizedAllowed = opts.allowedPaths.map(normalize);
        const allFindings = [...stagedFindings, ...unpushedFindings];
        filteredStaged = stagedFindings.filter(f => !normalizedAllowed.includes(normalize(f.file)));
        filteredUnpushed = unpushedFindings.filter(f => !normalizedAllowed.includes(normalize(f.file)));
        const skipped = allFindings.filter(f => normalizedAllowed.includes(normalize(f.file))).map(f => f.file);
        if (skipped.length > 0) {
          result.skippedByAllowlist = [...new Set(skipped)];
        }
      }

      const findings = [...filteredStaged, ...filteredUnpushed];
      const hasUnpushedSecrets = filteredUnpushed.length > 0;

      if (findings.length > 0) {
        await unstageAll(git);
        const files = [...new Set(findings.map(f => f.file))];
        const filesStr = files.length > 2 ? `${files.slice(0, 2).join(', ')} and ${files.length - 2} more` : files.join(', ');
        const unpushedHint = hasUnpushedSecrets
          ? ' Unpushed commit history also contains secrets. Use "Uncommit Unpushed Commits" in the alert modal or run: git reset --soft $(git merge-base HEAD @{u}).'
          : '';
        return {
          ...result,
          status: 'secrets-found',
          findings,
          hasUnpushedSecrets,
          message: `${findings.length} potential secret(s) found in: ${filesStr}. If false positive, untrack (git rm --cached <file>) and add to .gitignore. If real, remove secrets and commit. If already pushed, ROTATE keys!${unpushedHint}`,
        };
      }
    }

    let hasStaged = false;
      try {
        const out = await git.raw(['diff', '--cached', '--name-only', '-z']);
        hasStaged = out.length > 0;
      } catch (e) {
        if (e instanceof Error && e.message.includes("bad revision 'HEAD'")) {
          const out = await git.raw(['ls-files', '-z']);
          hasStaged = out.length > 0;
        } else {
          throw e;
        }
      }
    if (hasStaged) {
      await git.commit(opts.commitMessage);
      result.committed = true;
    }

    // Nothing committed yet anywhere -> nothing to pull or push.
    if (!(await hasCommits(git))) return result;

    // 2. remote check
    const remotes = await git.getRemotes();
    if (!remotes.some((r) => r.name === remote)) {
      return { ...result, status: 'no-remote', message: 'No remote configured.' };
    }

    const branch = await currentBranch(git);
    const hasUpstream = !!(await git.status()).tracking;

    // 3. pull --rebase (one shared try/catch for both paths)
    let conflictCopies: string[] = [];
    try {
      if (hasUpstream) {
        await git.pull(['--rebase', '--autostash']);
      } else {
        const heads = await git.listRemote(['--heads', remote, branch]);
        if (heads.trim() !== '') await git.pull(remote, branch, ['--rebase', '--autostash']);
      }
    } catch (e) {
      if (!isMidRebase(opts.vaultPath)) throw e;
      const giveUp = async (): Promise<SyncResult> => {
        await git.raw(['rebase', '--abort']).catch(() => undefined);
        return { ...result, status: 'conflict', message: 'Merge conflict! Rebase aborted. Resolve manually.' };
      };
      if (opts.conflictStrategy === 'abort') return giveUp();
      try {
        conflictCopies = (
          await resolveRebaseConflicts(git, {
            vaultPath: opts.vaultPath,
            device: opts.device ?? os.hostname(),
            now: opts.now?.(),
          })
        ).copies;
      } catch {
        return giveUp(); // fail safe: anything unexpected -> abort exactly like before
      }
    }
    if (conflictCopies.length > 0) result.conflictCopies = conflictCopies;

    // 4. push
    if (opts.autoPush) {
      if (!opts.allowPublicRemote) {
          let repoPath = '';
          const remoteUrlStr = await git.raw(['remote', 'get-url', remote]).catch(() => '');
          const remoteUrl = remoteUrlStr.trim();
          
          if (!remoteUrl) {
            return {
              ...result,
              status: 'error',
              message: `Push aborted: Could not fetch URL for remote "${remote}". Enable "Allow Public Remote" to bypass.`
            };
          }

          // Anchored to prevent evilgithub.com / github.com.evil.com from matching.
          // Supports HTTPS, SSH (git@), ssh:// and token@ forms. Dots allowed in repo names.
          const match = remoteUrl.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|(?:[^@/]+@)?)github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
          if (match) repoPath = match[1];
          if (!repoPath) {
            return {
              ...result,
              status: 'error',
              message: `Push aborted: Remote "${remote}" (${remoteUrl}) is not a recognized GitHub URL. Enable "Allow Public Remote" to bypass.`
            };
          }
          try {
            const { stdout } = await execFileAsync('gh', ['repo', 'view', repoPath, '--json', 'isPrivate'], { cwd: opts.vaultPath });
          const data = JSON.parse(stdout) as { isPrivate?: boolean } | null;
          if (data && data.isPrivate === false) {
            return {
              ...result,
              status: 'error',
              message: 'Push aborted: Repository is PUBLIC. Enable "Allow Public Remote" in settings if intentional.',
            };
          }
        } catch {
          return {
            ...result,
            status: 'error',
            message: 'Push aborted: Could not verify if remote is private (ensure GitHub CLI is installed and authenticated). Enable "Allow Public Remote" in settings to bypass.',
          };
        }
      }

      if (hasUpstream) await git.push();
      else await git.push(['-u', remote, branch]);
      result.pushed = true;
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ...result, status: 'error', message: maskSecrets(msg) };
  }
}
