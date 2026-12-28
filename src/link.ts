import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';

export function isPathInsideVault(vaultPath: string, targetPath: string): boolean {
  const resolvedVault = path.resolve(vaultPath);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedVault + path.sep) || resolvedTarget === resolvedVault;
}

import * as path from 'path';
import { isDangerousPath } from './util';

// `source` = the folder INSIDE the vault (real files live here, e.g. <vault>/AI-Brain)
// `target` = the folder on the OS the AI tool reads (e.g. ~/.gemini/config) -> becomes a link to `source`

export type LinkPlan =
  | { action: 'create' }
  | { action: 'noop' }
  | { action: 'replace-link'; currentDestination: string }
  | { action: 'backup-and-create'; backup: string; willMigrate: boolean }
  | { action: 'refuse'; reason: string };

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function safeLstatBigInt(p: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch {
    return null;
  }
}

function isEmptyOrMissing(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

/** Pure decision step: touches nothing. The wizard shows this to the user before applyLink(). */
export function planLink(source: string, target: string, home: string = os.homedir()): LinkPlan {
  const s = path.resolve(source);
  const t = path.resolve(target);

  if (isDangerousPath(t, home)) return { action: 'refuse', reason: 'Target folder is protected or outside your home directory.' };
  if (t === s || t.startsWith(s + path.sep) || s.startsWith(t + path.sep)) {
    return { action: 'refuse', reason: 'Source and target overlap (one is inside the other).' };
  }

  const st = safeLstat(t);
  if (!st) return { action: 'create' };

  if (st.isSymbolicLink()) {
    const dest = path.resolve(path.dirname(t), fs.readlinkSync(t)); // handles relative links
    let same = false;
    try {
      same = fs.realpathSync(dest) === fs.realpathSync(s);
    } catch {
      same = dest === s; // dangling link or missing source
    }
    return same ? { action: 'noop' } : { action: 'replace-link', currentDestination: dest };
  }

  // real file or folder: never delete, move aside
  return { action: 'backup-and-create', backup: `${t}_backup_${Date.now()}`, willMigrate: st.isDirectory() && isEmptyOrMissing(s) };
}

/** Executes a plan produced by planLink(). Call only after the user confirmed. */
export function applyLink(source: string, target: string, plan: LinkPlan, platform: NodeJS.Platform = process.platform): { backup?: string } {
  const s = path.resolve(source);
  const t = path.resolve(target);
  if (plan.action === 'refuse') throw new Error(plan.reason);
  if (plan.action === 'noop') return {};

  fs.mkdirSync(s, { recursive: true });
  fs.mkdirSync(path.dirname(t), { recursive: true });

  let backup: string | undefined;
  if (plan.action === 'replace-link') {
    try { fs.unlinkSync(t); } catch (e) { if (e.code === 'EPERM' || e.code === 'EISDIR') fs.rmdirSync(t); else throw e; } // safely remove junction or symlink, never the destination's contents
  } else if (plan.action === 'backup-and-create') {
    backup = plan.backup;
    fs.renameSync(t, backup);
    if (plan.willMigrate) fs.cpSync(backup, s, { recursive: true });
  }
  // junction on Windows needs no admin rights but requires an absolute path
  fs.symlinkSync(s, t, platform === 'win32' ? 'junction' : 'dir');
  return { backup };
}
function hasConflictMarkers(text: string): boolean {
  return /^<{7}/m.test(text) && /^={7}\r?$/m.test(text) && /^>{7}/m.test(text);
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // Short bounded wait safe in both Node.js and Electron renderer main thread
  }
}

function nextBackupPath(targetPath: string): string {
  const base = `${targetPath}.bak`;
  if (!fs.existsSync(base)) return base;
  const stamp = `${base}-${Date.now()}`;
  if (!fs.existsSync(stamp)) return stamp;
  let i = 1;
  while (fs.existsSync(`${stamp}-${i}`)) i++;
  return `${stamp}-${i}`;
}

export interface AtomicWriteOptions {
  mode?: number;
  renameFn?: (oldPath: string, newPath: string) => void;
  retryDelayMs?: number;
}

export function writeFileAtomic(targetPath: string, content: Buffer, opts: AtomicWriteOptions = {}): void {
  const dir = path.dirname(targetPath);
  const renameFn = opts.renameFn ?? fs.renameSync;
  const retryDelayMs = opts.retryDelayMs ?? 25;
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.av-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, new Uint8Array(content));
    if (opts.mode !== undefined) {
      try { fs.chmodSync(tmpPath, opts.mode); } catch { /* ignore on filesystems without POSIX modes */ }
    }
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        renameFn(tmpPath, targetPath);
        return;
      } catch (e: unknown) {
        const err = e as NodeJS.ErrnoException;
        const retryable = err.code === 'EPERM' || err.code === 'EBUSY';
        if (!retryable || attempt === maxAttempts) throw e;
        sleepSync(retryDelayMs * attempt);
      }
    }
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup errors */ }
    throw e;
  }
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface SyncMasterRulesOptions {
  backupFn?: (src: string, dest: string) => void;
  lastWrittenHashes?: Record<string, string>;
}

export interface SyncMasterRulesResult {
  linkedCount: number;
  failedCount?: number;
  backedUpPaths?: string[];
  hashesChanged?: boolean;
  error?: string;
}

export function syncMasterRules(
  vaultPath: string,
  ruleFilePath: string,
  aiTools: { id: string, enabled: boolean }[],
  brainFolder: string,
  home: string = os.homedir(),
  opts: SyncMasterRulesOptions = {},
): SyncMasterRulesResult {
  const backupFn = opts.backupFn ?? fs.copyFileSync;
  if (!ruleFilePath) return { linkedCount: 0 };
  const masterRuleSrc = path.resolve(vaultPath, ruleFilePath);
  if (!isPathInsideVault(vaultPath, masterRuleSrc)) return { linkedCount: 0, error: 'Path traversal detected' };
  if (!fs.existsSync(masterRuleSrc)) return { linkedCount: 0, error: 'Master rule file not found' };

  const masterContent = fs.readFileSync(masterRuleSrc);
  const masterText = masterContent.toString('utf8');
  if (masterContent.length === 0 || masterText.trim().length === 0) {
    return { linkedCount: 0, error: 'Master rule file is empty' };
  }
  if (hasConflictMarkers(masterText)) {
    return { linkedCount: 0, error: 'Master rule file contains merge conflict markers' };
  }

  const masterHash = sha256(masterContent);
  const statMaster = fs.statSync(masterRuleSrc, { bigint: true });
  let masterRealPath = masterRuleSrc;
  try { masterRealPath = fs.realpathSync(masterRuleSrc); } catch { /* use resolved path */ }

  const isWin = os.platform() === 'win32';
  const toolRules: Record<string, string> = {
    'gemini': path.join(home, '.gemini', 'config', 'GEMINI.md'),
    'claude': path.join(home, '.claude', 'CLAUDE.md'),
    'cursor': path.join(home, isWin ? 'AppData/Roaming/Cursor/User' : '.cursor', '.cursorrules'),
    'windsurf': path.join(home, isWin ? 'AppData/Roaming/Windsurf/User' : '.windsurf', '.windsurfrules'),
    'vscode': path.join(home, isWin ? 'AppData/Roaming/Code/User' : '.config/Code/User', 'copilot-instructions.md')
  };

  let linkedCount = 0;
  let failedCount = 0;
  const backedUpPaths: string[] = [];
  let hashesChanged = false;
  const recordHash = (toolId: string): void => {
    if (opts.lastWrittenHashes && opts.lastWrittenHashes[toolId] !== masterHash) {
      opts.lastWrittenHashes[toolId] = masterHash;
      hashesChanged = true;
    }
  };

  for (const tool of aiTools) {
    if (!tool.enabled) continue;
    const relPath = toolRules[tool.id];
    if (!relPath) continue;

    const targetPath = path.resolve(relPath);
    if (path.resolve(masterRuleSrc) === targetPath) continue;

    try {
      const targetDir = path.dirname(targetPath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const targetLstat = safeLstatBigInt(targetPath);
      let existingMode: number | undefined;
      if (targetLstat?.isSymbolicLink()) {
        let pointsToMaster = false;
        try {
          pointsToMaster = fs.realpathSync(targetPath) === masterRealPath;
        } catch {
          pointsToMaster = false; // dangling symlink
        }
        if (pointsToMaster) {
          if (opts.lastWrittenHashes && tool.id in opts.lastWrittenHashes) {
            delete opts.lastWrittenHashes[tool.id];
            hashesChanged = true;
          }
          linkedCount++;
          continue;
        }
        let prevDest = 'unknown';
        try { prevDest = fs.readlinkSync(targetPath); } catch { /* unreadable link target */ }
        console.warn(`Agentic Vault: replacing symlink at ${targetPath} (previously -> ${prevDest})`);
        try {
          fs.unlinkSync(targetPath);
        } catch (e) {
          console.error('Failed to remove stale symlink', e);
          failedCount++;
          continue;
        }
      } else if (targetLstat?.isDirectory()) {
        console.error('Refusing to overwrite directory at rule target:', targetPath);
        failedCount++;
        continue;
      } else if (targetLstat?.isFile()) {
        existingMode = Number(targetLstat.mode & BigInt(0o777));
        const isLegacyHardlink = targetLstat.nlink > BigInt(1) && statMaster.ino === targetLstat.ino && targetLstat.ino !== BigInt(0) && statMaster.dev === targetLstat.dev;
        if (!isLegacyHardlink) {
          try {
            const existing = fs.readFileSync(targetPath);
            if (existing.equals(masterContent)) {
              recordHash(tool.id);
              linkedCount++;
              continue;
            }
            const prevHash = opts.lastWrittenHashes?.[tool.id];
            const existingHash = sha256(existing);
            if (prevHash === undefined || existingHash !== prevHash) {
              const backupPath = nextBackupPath(targetPath);
              backupFn(targetPath, backupPath);
              backedUpPaths.push(backupPath);
            }
          } catch (e) {
            console.error('Failed to inspect or back up existing rule target', e);
            failedCount++;
            continue;
          }
        }
      }

      writeFileAtomic(targetPath, masterContent, { mode: existingMode });
      recordHash(tool.id);
      linkedCount++;
    } catch (e) {
      console.error('Failed to sync master rule file for target:', targetPath, e);
      failedCount++;
    }
  }
  const out: SyncMasterRulesResult = { linkedCount };
  if (failedCount > 0) out.failedCount = failedCount;
  if (backedUpPaths.length > 0) out.backedUpPaths = backedUpPaths;
  if (hashesChanged) out.hashesChanged = true;
  return out;
}

export function unlinkTarget(
  target: string,
  home: string = os.homedir(),
): { removed: boolean; reason?: 'protected' | 'not-found' | 'not-a-link' } {
  const t = path.resolve(target);
  if (isDangerousPath(t, home)) return { removed: false, reason: 'protected' };

  const st = safeLstat(t);
  if (!st) return { removed: false, reason: 'not-found' };
  if (!st.isSymbolicLink()) return { removed: false, reason: 'not-a-link' };

  try {
    fs.unlinkSync(t);
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'EPERM' || err.code === 'EISDIR') fs.rmdirSync(t);
    else throw e;
  }
  return { removed: true };
}

export function resetManagedLinks(
  vaultPath: string,
  home: string = os.homedir(),
): { removedCount: number; skippedCount: number } {
  let vaultReal = path.resolve(vaultPath);
  try { vaultReal = fs.realpathSync(vaultReal); } catch { /* use resolved path */ }

  const candidates = [
    path.join(home, '.agents', 'skills'),
    path.join(home, '.agents', 'scripts'),
  ];

  let removedCount = 0;
  let skippedCount = 0;
  for (const linkPath of candidates) {
    const st = safeLstat(linkPath);
    if (!st) continue;
    if (!st.isSymbolicLink()) {
      skippedCount++;
      continue;
    }

    let dest: string;
    try {
      dest = fs.realpathSync(linkPath);
    } catch {
      try {
        dest = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      } catch {
        skippedCount++;
        continue;
      }
    }

    const cmp = (s: string) => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
    if (!isPathInsideVault(cmp(vaultReal), cmp(dest))) {
      skippedCount++;
      continue;
    }

    const res = unlinkTarget(linkPath, home);
    if (res.removed) removedCount++;
    else skippedCount++;
  }

  return { removedCount, skippedCount };
}
