import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { planLink, applyLink, syncMasterRules, writeFileAtomic, unlinkTarget, resetManagedLinks } from '../src/link';

let root: string, home: string, source: string;
const target = () => path.join(home, '.gemini', 'config');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-link-'));
  home = path.join(root, 'home');
  source = path.join(home, 'vault', 'AI-Brain');
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// Unprivileged Windows users can create junctions, not symlinks; junctions need ABSOLUTE targets.
const mkLink = (dest: string, at: string) =>
  fs.symlinkSync(path.resolve(dest), at, process.platform === 'win32' ? 'junction' : 'dir');

const isLinkTo = (link: string, dest: string) =>
  fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === fs.realpathSync(dest);

describe('planLink / applyLink', () => {
  it('creates a link when the target does not exist (and makes missing parents)', () => {
    const plan = planLink(source, target(), home);
    expect(plan.action).toBe('create');
    applyLink(source, target(), plan);
    expect(isLinkTo(target(), source)).toBe(true);
  });

  it('existing real folder: moved to a backup, contents migrated into the vault, nothing lost', () => {
    fs.mkdirSync(target(), { recursive: true });
    fs.writeFileSync(path.join(target(), 'settings.json'), '{"a":1}');

    const plan = planLink(source, target(), home);
    expect(plan.action).toBe('backup-and-create');
    const { backup } = applyLink(source, target(), plan);

    expect(fs.readFileSync(path.join(backup!, 'settings.json'), 'utf8')).toBe('{"a":1}');
    expect(fs.readFileSync(path.join(source, 'settings.json'), 'utf8')).toBe('{"a":1}');
    expect(isLinkTo(target(), source)).toBe(true);
  });

  it('does NOT overwrite a non-empty vault folder with the old OS folder', () => {
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'Rules.md'), 'vault rules');
    fs.mkdirSync(target(), { recursive: true });
    fs.writeFileSync(path.join(target(), 'Rules.md'), 'os rules');

    const plan = planLink(source, target(), home);
    expect(plan).toMatchObject({ action: 'backup-and-create', willMigrate: false });
    applyLink(source, target(), plan);

    expect(fs.readFileSync(path.join(source, 'Rules.md'), 'utf8')).toBe('vault rules');
  });

  it('is a noop when the link already points at the source, and idempotent', () => {
    applyLink(source, target(), planLink(source, target(), home));
    expect(planLink(source, target(), home).action).toBe('noop');
    expect(() => applyLink(source, target(), planLink(source, target(), home))).not.toThrow();
  });

  // relative links are POSIX-only (junctions must be absolute; plain symlinks need privileges on Windows)
  it.skipIf(process.platform === 'win32')('a RELATIVE link to the same source also counts as noop', () => {
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(target()), source), target(), 'dir');
    expect(planLink(source, target(), home).action).toBe('noop');
  });

  it('replaces a link pointing elsewhere, without touching what it pointed to', () => {
    const other = path.join(home, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep.txt'), 'keep');
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    mkLink(other, target());

    const plan = planLink(source, target(), home);
    expect(plan).toMatchObject({ action: 'replace-link', currentDestination: other });
    applyLink(source, target(), plan);

    expect(isLinkTo(target(), source)).toBe(true);
    expect(fs.readFileSync(path.join(other, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('refuses protected targets and changes nothing', () => {
    const ssh = path.join(home, '.ssh');
    fs.mkdirSync(ssh);
    fs.writeFileSync(path.join(ssh, 'id_ed25519'), 'PRIVATE');
    const plan = planLink(source, ssh, home);
    expect(plan.action).toBe('refuse');
    expect(() => applyLink(source, ssh, plan)).toThrow();
    expect(fs.readFileSync(path.join(ssh, 'id_ed25519'), 'utf8')).toBe('PRIVATE');
    expect(fs.lstatSync(ssh).isSymbolicLink()).toBe(false);
  });

  
  it('Hedef ~/sym_ssh (symlink -> .ssh) -> yalnizca link degisir, .ssh icerigi dokunulmadan kalir', () => {
    const ssh = path.join(home, '.ssh');
    if (!fs.existsSync(ssh)) fs.mkdirSync(ssh);
    fs.writeFileSync(path.join(ssh, 'id_ed25519'), 'PRIVATE');
    
    const symSsh = path.join(home, 'sym_ssh');
    mkLink(ssh, symSsh);
    
    const plan = planLink(source, symSsh, home);
    expect(plan.action).toBe('replace-link');
    applyLink(source, symSsh, plan);
    expect(isLinkTo(symSsh, source)).toBe(true);
    expect(fs.readFileSync(path.join(ssh, 'id_ed25519'), 'utf8')).toBe('PRIVATE');
  });

  it('sym_ssh/yeni -> refuse (ust klasor cozuluyor)', () => {
    const ssh = path.join(home, '.ssh');
    if (!fs.existsSync(ssh)) fs.mkdirSync(ssh);
    const symSsh = path.join(home, 'sym_ssh');
    if (!fs.existsSync(symSsh)) mkLink(ssh, symSsh);
    
    const targetInsideSymSsh = path.join(symSsh, 'yeni');
    const plan = planLink(source, targetInsideSymSsh, home);
    expect(plan.action).toBe('refuse');
  });

  it('refuses when target and source overlap', () => {
    const inside = path.join(home, 'vault');
    expect(planLink(inside, path.join(inside, 'sub'), home).action).toBe('refuse');
    expect(planLink(path.join(home, 'a', 'b'), path.join(home, 'a'), home).action).toBe('refuse');
  });

  it('uses a junction on Windows (absolute path, no admin rights needed)', () => {
    // fs.symlinkSync's type arg is ignored on POSIX, so this only proves nothing throws there.
    // The real Windows check is in the manual checklist.
    const plan = planLink(source, target(), home);
    expect(() => applyLink(source, target(), plan, 'win32')).not.toThrow();
  });

  it('replaces an EXISTING junction/symlink without EPERM (covers Windows fallback rmdirSync)', () => {
    // Create source and an existing link pointing somewhere else
    fs.mkdirSync(source, { recursive: true });
    const other = path.join(root, 'other-source');
    fs.mkdirSync(other);
    // Create an existing link at target() pointing to 'other'
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.resolve(other), target(), linkType);
    expect(fs.lstatSync(target()).isSymbolicLink() || (process.platform === 'win32')).toBe(true);

    // Now applyLink should replace it without throwing
    const plan = planLink(source, target(), home);
    expect(plan.action).toBe('replace-link'); // existing link pointing elsewhere → replace
    expect(() => applyLink(source, target(), plan)).not.toThrow();
    // After: target points to source
    expect(fs.realpathSync(target())).toBe(fs.realpathSync(source));
  });

});

describe('syncMasterRules (atomic copy)', () => {
  const tryFileSymlink = (src: string, dst: string): boolean => {
    try {
      fs.symlinkSync(src, dst, 'file');
      return true;
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
        return false;
      }
      throw e;
    }
  };

  const setupVault = (content = '# shared rules') => {
    const vault = path.join(root, 'vault');
    const master = path.join(vault, 'AI-Brain', 'Rules.md');
    fs.mkdirSync(path.dirname(master), { recursive: true });
    fs.writeFileSync(master, content);
    return { vault, master };
  };

  const tools = [
    { id: 'gemini', enabled: true },
    { id: 'claude', enabled: true },
  ];

  it('copies one canonical Rules.md file to Gemini and Claude targets as independent files', () => {
    const { vault, master } = setupVault('# shared rules');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 2 });
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    const claude = path.join(home, '.claude', 'CLAUDE.md');
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# shared rules');
    expect(fs.readFileSync(claude, 'utf8')).toBe('# shared rules');
    expect(fs.lstatSync(gemini).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(claude).isSymbolicLink()).toBe(false);
    expect(fs.statSync(gemini, { bigint: true }).ino).not.toBe(fs.statSync(master, { bigint: true }).ino);
    expect(fs.statSync(claude, { bigint: true }).ino).not.toBe(fs.statSync(master, { bigint: true }).ino);
  });

  it('updates target copies when Rules.md is atomically replaced (simulating git pull)', () => {
    const { vault, master } = setupVault('# v1');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    const claude = path.join(home, '.claude', 'CLAUDE.md');

    expect(syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home)).toEqual({ linkedCount: 2 });

    // Simulate git pull atomic replace (new inode)
    const tmpMaster = path.join(path.dirname(master), '.Rules.md.pull-tmp');
    fs.writeFileSync(tmpMaster, '# v2 from remote');
    fs.renameSync(tmpMaster, master);

    expect(syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home)).toEqual({
      linkedCount: 2,
      backedUpPaths: [gemini + '.bak', claude + '.bak'],
    });
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# v2 from remote');
    expect(fs.readFileSync(claude, 'utf8')).toBe('# v2 from remote');
    expect(fs.statSync(gemini, { bigint: true }).ino).not.toBe(fs.statSync(master, { bigint: true }).ino);
  });

  it('migrates an existing legacy hardlink to an independent copy without creating .bak', () => {
    const { vault, master } = setupVault('# shared');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.linkSync(master, gemini);
    expect(fs.statSync(gemini, { bigint: true }).ino).toBe(fs.statSync(master, { bigint: true }).ino);

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1 });
    expect(fs.statSync(gemini, { bigint: true }).ino).not.toBe(fs.statSync(master, { bigint: true }).ino);
    expect(fs.existsSync(gemini + '.bak')).toBe(false);

    // Modifying target must not affect master after migration
    fs.writeFileSync(gemini, '# edited target');
    expect(fs.readFileSync(master, 'utf8')).toBe('# shared');
  });

  it('preserves an existing valid symlink pointing to master', () => {
    const { vault, master } = setupVault('# shared');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    if (!tryFileSymlink(master, gemini)) return;

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1 });
    expect(fs.lstatSync(gemini).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(gemini)).toBe(fs.realpathSync(master));
  });

  it('replaces a dangling or wrong-target symlink with a valid copy of master', () => {
    const { vault } = setupVault('# master rules');
    const other = path.join(root, 'other.md');
    fs.writeFileSync(other, '# wrong');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    const claude = path.join(home, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    if (!tryFileSymlink(other, gemini)) return;
    if (!tryFileSymlink(path.join(root, 'missing.md'), claude)) return;

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 2 });
    expect(fs.lstatSync(gemini).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(claude).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# master rules');
    expect(fs.readFileSync(claude, 'utf8')).toBe('# master rules');
    expect(fs.readFileSync(other, 'utf8')).toBe('# wrong');
  });

  it('is idempotent when target already has identical content and creates no .bak', () => {
    const { vault } = setupVault('# identical');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    const claude = path.join(home, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    fs.writeFileSync(gemini, '# identical');
    fs.writeFileSync(claude, '# identical');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 2 });
    expect(fs.existsSync(gemini + '.bak')).toBe(false);
    expect(fs.existsSync(claude + '.bak')).toBe(false);
  });

  it('backs up an existing differing regular file to .bak before overwriting', () => {
    const { vault } = setupVault('# new rules');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.writeFileSync(gemini, '# old local rules');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1, backedUpPaths: [gemini + '.bak'] });
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# new rules');
    expect(fs.readFileSync(gemini + '.bak', 'utf8')).toBe('# old local rules');
  });

  it('leaves no .av-tmp- temp files in target directories after sync', () => {
    const { vault } = setupVault('# clean copy');

    syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    for (const dir of [path.join(home, '.gemini', 'config'), path.join(home, '.claude')]) {
      const leftover = fs.readdirSync(dir).filter(f => f.includes('.av-tmp-'));
      expect(leftover).toEqual([]);
    }
  });

  it('skips safely without throwing if a target path is a directory', () => {
    const { vault } = setupVault('# shared');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(gemini, { recursive: true });

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1, failedCount: 1 });
    expect(fs.lstatSync(gemini).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# shared');
  });

  it('aborts overwriting a target when backup creation fails and still syncs other targets', () => {
    const { vault } = setupVault('# new remote rules');
    const geminiDir = path.join(home, '.gemini', 'config');
    const gemini = path.join(geminiDir, 'GEMINI.md');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(gemini, '# precious local rules');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, {
      backupFn: (src, dest) => {
        if (path.resolve(src) === path.resolve(gemini)) {
          const err = new Error('permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        fs.copyFileSync(src, dest);
      },
    });

    expect(result).toEqual({ linkedCount: 1, failedCount: 1 });
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# precious local rules');
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# new remote rules');
  });

  it('continues syncing remaining targets if mkdirSync fails for one target', () => {
    const { vault } = setupVault('# shared rules');
    // Put a regular file where ~/.gemini directory would be created so mkdirSync fails
    fs.writeFileSync(path.join(home, '.gemini'), 'not a directory');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1, failedCount: 1 });
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# shared rules');
  });

  it('refuses to overwrite targets when Rules.md is empty or whitespace-only', () => {
    const { vault, master } = setupVault('# old valid rules');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.writeFileSync(gemini, '# existing target');

    for (const bad of ['', '   \n\t\r\n']) {
      fs.writeFileSync(master, bad);
      const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);
      expect(result.linkedCount).toBe(0);
      expect(result.error).toBeDefined();
      expect(fs.readFileSync(gemini, 'utf8')).toBe('# existing target');
    }
  });

  it('refuses to overwrite targets when Rules.md contains git conflict markers', () => {
    const conflictText = [
      '# Rules',
      '<<<<<<< HEAD',
      '- local rule',
      '=======',
      '- remote rule',
      '>>>>>>> origin/main',
    ].join('\n');
    const { vault } = setupVault(conflictText);
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.writeFileSync(gemini, '# clean target');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(result.linkedCount).toBe(0);
    expect(result.error).toBeDefined();
    expect(fs.readFileSync(gemini, 'utf8')).toBe('# clean target');
  });

  it('allows normal markdown setext headings containing =======', () => {
    const setext = 'Rules Title\n=======\n\n- keep coding cleanly\n';
    const { vault } = setupVault(setext);
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');

    const result = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(result).toEqual({ linkedCount: 1 });
    expect(fs.readFileSync(gemini, 'utf8')).toBe(setext);
  });

  it('preserves prior .bak backup on consecutive local edits using timestamped backups', () => {
    const { vault, master } = setupVault('# v1');
    const geminiDir = path.join(home, '.gemini', 'config');
    const gemini = path.join(geminiDir, 'GEMINI.md');
    fs.mkdirSync(geminiDir, { recursive: true });

    fs.writeFileSync(gemini, '# local 1');
    const first = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);
    expect(first.linkedCount).toBe(1);
    expect(first.backedUpPaths?.length).toBe(1);
    expect(fs.readFileSync(gemini + '.bak', 'utf8')).toBe('# local 1');

    fs.writeFileSync(gemini, '# local 2');
    fs.writeFileSync(master, '# v2');
    const second = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);
    expect(second.linkedCount).toBe(1);
    expect(second.backedUpPaths?.length).toBe(1);

    expect(fs.readFileSync(gemini, 'utf8')).toBe('# v2');
    expect(fs.readFileSync(gemini + '.bak', 'utf8')).toBe('# local 1');
    const extraBackups = fs.readdirSync(geminiDir).filter(f => f.startsWith('GEMINI.md.bak-'));
    expect(extraBackups.length).toBe(1);
    expect(fs.readFileSync(path.join(geminiDir, extraBackups[0]), 'utf8')).toBe('# local 2');
  });

  it('creates 0 backups across 10 consecutive Rules.md edits when lastWrittenHashes is tracked', () => {
    const { vault, master } = setupVault('# Rule v0');
    const geminiDir = path.join(home, '.gemini', 'config');
    const claudeDir = path.join(home, '.claude');
    const gemini = path.join(geminiDir, 'GEMINI.md');
    const claude = path.join(claudeDir, 'CLAUDE.md');
    const hashes: Record<string, string> = {};

    const init = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(init.linkedCount).toBe(2);
    expect(init.hashesChanged).toBe(true);
    expect(init.backedUpPaths).toBeUndefined();

    for (let i = 1; i <= 10; i++) {
      fs.writeFileSync(master, `# Rule v${i}`);
      const res = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, { lastWrittenHashes: hashes });
      expect(res.linkedCount).toBe(2);
      expect(res.backedUpPaths).toBeUndefined();
      expect(res.hashesChanged).toBe(true);
    }

    expect(fs.readFileSync(gemini, 'utf8')).toBe('# Rule v10');
    expect(fs.readFileSync(claude, 'utf8')).toBe('# Rule v10');
    expect(fs.readdirSync(geminiDir).filter(f => f.includes('.bak'))).toEqual([]);
    expect(fs.readdirSync(claudeDir).filter(f => f.includes('.bak'))).toEqual([]);
  });

  it('creates 1 backup on genuine local target edit and 0 on subsequent source edits', () => {
    const { vault, master } = setupVault('# v1');
    const geminiDir = path.join(home, '.gemini', 'config');
    const claudeDir = path.join(home, '.claude');
    const claude = path.join(claudeDir, 'CLAUDE.md');
    const hashes: Record<string, string> = {};

    syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, { lastWrittenHashes: hashes });

    // Simulate a local /learn addition in CLAUDE.md
    fs.writeFileSync(claude, '# v1\n- local learn rule\n');
    fs.writeFileSync(master, '# v2');
    const res1 = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(res1.linkedCount).toBe(2);
    expect(res1.backedUpPaths).toEqual([claude + '.bak']);
    expect(fs.readFileSync(claude + '.bak', 'utf8')).toBe('# v1\n- local learn rule\n');
    expect(fs.readdirSync(geminiDir).filter(f => f.includes('.bak'))).toEqual([]);

    // Next source edit without local changes produces no additional backups
    fs.writeFileSync(master, '# v3');
    const res2 = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(res2.linkedCount).toBe(2);
    expect(res2.backedUpPaths).toBeUndefined();
    expect(fs.readdirSync(claudeDir).filter(f => f.includes('.bak')).length).toBe(1);
  });

  it('backs up a pre-existing differing file once when no hash record exists, then 0 times afterwards', () => {
    const { vault, master } = setupVault('# v1');
    const claudeDir = path.join(home, '.claude');
    const claude = path.join(claudeDir, 'CLAUDE.md');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claude, '# pre-existing local rules');
    const hashes: Record<string, string> = {};

    const first = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'claude', enabled: true }], 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(first.backedUpPaths).toEqual([claude + '.bak']);

    for (let i = 2; i <= 4; i++) {
      fs.writeFileSync(master, `# v${i}`);
      const next = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'claude', enabled: true }], 'AI-Brain', home, { lastWrittenHashes: hashes });
      expect(next.backedUpPaths).toBeUndefined();
    }
    expect(fs.readdirSync(claudeDir).filter(f => f.includes('.bak')).length).toBe(1);
  });

  it('seeds lastWrittenHashes on upgrade when target already matches master, avoiding backup on next edit', () => {
    const { vault, master } = setupVault('# synced before upgrade');
    const claudeDir = path.join(home, '.claude');
    const claude = path.join(claudeDir, 'CLAUDE.md');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claude, '# synced before upgrade');
    const hashes: Record<string, string> = {};

    const upgrade = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'claude', enabled: true }], 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(upgrade).toEqual({ linkedCount: 1, hashesChanged: true });
    expect(hashes.claude).toBeDefined();

    fs.writeFileSync(master, '# edited after upgrade');
    const after = syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'claude', enabled: true }], 'AI-Brain', home, { lastWrittenHashes: hashes });
    expect(after.linkedCount).toBe(1);
    expect(after.backedUpPaths).toBeUndefined();
    expect(fs.readdirSync(claudeDir).filter(f => f.includes('.bak'))).toEqual([]);
  });

  it('writeFileAtomic retries transient EBUSY errors and cleans up temp files on persistent failure', () => {
    const dir = path.join(home, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    const targetFile = path.join(dir, 'GEMINI.md');

    let calls = 0;
    writeFileAtomic(targetFile, Buffer.from('# retried'), {
      retryDelayMs: 0,
      renameFn: (oldPath, newPath) => {
        calls++;
        if (calls < 3) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        fs.renameSync(oldPath, newPath);
      },
    });
    expect(calls).toBe(3);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('# retried');

    expect(() =>
      writeFileAtomic(targetFile, Buffer.from('# fail'), {
        retryDelayMs: 0,
        renameFn: () => {
          const err = new Error('always busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        },
      })
    ).toThrow('always busy');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('# retried');
    expect(fs.readdirSync(dir).filter(f => f.includes('.av-tmp-'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('preserves existing POSIX file mode when overwriting target', () => {
    const { vault } = setupVault('# updated');
    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    fs.writeFileSync(gemini, '# original');
    fs.chmodSync(gemini, 0o600);

    syncMasterRules(vault, 'AI-Brain/Rules.md', [{ id: 'gemini', enabled: true }], 'AI-Brain', home);

    expect(fs.statSync(gemini).mode & 0o777).toBe(0o600);
  });
});

describe('unlinkTarget / resetManagedLinks', () => {
  it('safely removes a junction/symlink without touching vault files', () => {
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'skill.md'), 'keep me');
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    mkLink(source, target());

    const res = unlinkTarget(target(), home);

    expect(res).toEqual({ removed: true });
    expect(fs.existsSync(target())).toBe(false);
    expect(fs.readFileSync(path.join(source, 'skill.md'), 'utf8')).toBe('keep me');
  });

  it('refuses to delete a real directory or protected path', () => {
    fs.mkdirSync(target(), { recursive: true });
    fs.writeFileSync(path.join(target(), 'real.txt'), 'safe');
    expect(unlinkTarget(target(), home)).toEqual({ removed: false, reason: 'not-a-link' });
    expect(fs.readFileSync(path.join(target(), 'real.txt'), 'utf8')).toBe('safe');

    const ssh = path.join(home, '.ssh');
    fs.mkdirSync(ssh, { recursive: true });
    expect(unlinkTarget(ssh, home)).toEqual({ removed: false, reason: 'protected' });
    expect(fs.existsSync(ssh)).toBe(true);
  });

  it('resetManagedLinks removes only vault-pointing links and skips links pointing elsewhere', () => {
    const vault = path.join(home, 'vault');
    const skillsSrc = path.join(vault, 'AI-Agent-System', 'skills');
    const other = path.join(home, 'other-scripts');
    fs.mkdirSync(skillsSrc, { recursive: true });
    fs.writeFileSync(path.join(skillsSrc, 'SKILL.md'), 'keep skill');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'run.sh'), 'keep other');

    const agentsDir = path.join(home, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const skillsDst = path.join(agentsDir, 'skills');
    const scriptsDst = path.join(agentsDir, 'scripts');
    mkLink(skillsSrc, skillsDst);
    mkLink(other, scriptsDst);

    const res = resetManagedLinks(vault, home);

    expect(res).toEqual({ removedCount: 1, skippedCount: 1 });
    expect(fs.existsSync(skillsDst)).toBe(false);
    expect(fs.existsSync(scriptsDst)).toBe(true);
    expect(fs.readFileSync(path.join(skillsSrc, 'SKILL.md'), 'utf8')).toBe('keep skill');
    expect(fs.readFileSync(path.join(other, 'run.sh'), 'utf8')).toBe('keep other');
  });
});
