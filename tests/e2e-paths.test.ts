import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { simpleGit, SimpleGit } from 'simple-git';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { planLink, applyLink, syncMasterRules, resetManagedLinks } from '../src/link';
import { syncVault, SyncOptions } from '../src/sync';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const mkGit = (dir: string): SimpleGit =>
  simpleGit({
    baseDir: dir,
    allowEnvironment: ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'],
    allowConfig: ['commit.gpgsign'],
  });

async function configure(git: SimpleGit): Promise<void> {
  await git.addConfig('user.name', 'Türkçe Kullanıcı');
  await git.addConfig('user.email', 'test@example.com');
  await git.addConfig('commit.gpgsign', 'false');
  await git.addConfig('core.autocrlf', 'false');
}

const syncOpts = (dir: string, over: Partial<SyncOptions> = {}): SyncOptions => ({
  vaultPath: dir,
  allowPublicRemote: true,
  commitMessage: 'auto sync',
  autoPush: true,
  ...over,
});

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-e2e-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('P4 E2E: spaces & Turkish characters + multi-device rule sync', () => {
  it('completes fresh machine setup and safe unlink with spaces and Turkish characters in paths', () => {
    const home = path.join(root, 'Türkçe Kullanıcı');
    const vault = path.join(home, 'Belgelerim', 'Obsidian Kasası (2026)');
    const skillsSrc = path.join(vault, 'AI-Agent-System', 'skills');
    const scriptsSrc = path.join(vault, 'AI-Agent-System', 'scripts');
    const masterRule = path.join(vault, 'AI-Brain', 'Rules.md');

    fs.mkdirSync(skillsSrc, { recursive: true });
    fs.mkdirSync(scriptsSrc, { recursive: true });
    fs.mkdirSync(path.dirname(masterRule), { recursive: true });
    fs.writeFileSync(path.join(skillsSrc, 'SKILL.md'), '# türkçe skill');
    fs.writeFileSync(path.join(scriptsSrc, 'araç.js'), 'console.log("ok");');
    fs.writeFileSync(masterRule, '# Ortak Kurallar\n- Türkçe karakter testi: çğıİöşü\n');

    const skillsDst = path.join(home, '.agents', 'skills');
    const scriptsDst = path.join(home, '.agents', 'scripts');
    applyLink(skillsSrc, skillsDst, planLink(skillsSrc, skillsDst, home));
    applyLink(scriptsSrc, scriptsDst, planLink(scriptsSrc, scriptsDst, home));

    expect(fs.readFileSync(path.join(skillsDst, 'SKILL.md'), 'utf8')).toBe('# türkçe skill');
    expect(fs.readFileSync(path.join(scriptsDst, 'araç.js'), 'utf8')).toBe('console.log("ok");');

    const tools = [
      { id: 'gemini', enabled: true },
      { id: 'claude', enabled: true },
    ];
    const linkRes = syncMasterRules(vault, 'AI-Brain/Rules.md', tools, 'AI-Brain', home);
    expect(linkRes).toEqual({ linkedCount: 2 });

    const gemini = path.join(home, '.gemini', 'config', 'GEMINI.md');
    const claude = path.join(home, '.claude', 'CLAUDE.md');
    expect(fs.readFileSync(gemini, 'utf8')).toContain('çğıİöşü');
    expect(fs.readFileSync(claude, 'utf8')).toContain('çğıİöşü');
    expect(fs.statSync(gemini, { bigint: true }).ino).not.toBe(fs.statSync(masterRule, { bigint: true }).ino);

    const reset = resetManagedLinks(vault, home);
    expect(reset).toEqual({ removedCount: 2, skippedCount: 0 });
    expect(fs.existsSync(skillsDst)).toBe(false);
    expect(fs.existsSync(scriptsDst)).toBe(false);
    expect(fs.readFileSync(path.join(skillsSrc, 'SKILL.md'), 'utf8')).toBe('# türkçe skill');
    expect(fs.readFileSync(path.join(scriptsSrc, 'araç.js'), 'utf8')).toBe('console.log("ok");');
  });

  it('handles concurrent multi-device Rules.md edits cleanly and propagates resolved rules', async () => {
    const remoteDir = path.join(root, 'Uzak Depo.git');
    fs.mkdirSync(remoteDir, { recursive: true });
    await mkGit(remoteDir).raw(['init', '--bare', '-b', 'main']);

    // Seed remote with initial Rules.md
    const seedDir = path.join(root, 'seed');
    fs.mkdirSync(seedDir, { recursive: true });
    const seedGit = mkGit(seedDir);
    await seedGit.raw(['init', '-b', 'main']);
    await configure(seedGit);
    await seedGit.addRemote('origin', remoteDir);
    fs.mkdirSync(path.join(seedDir, 'AI-Brain'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'AI-Brain', 'Rules.md'), '# Temel Kurallar\n');
    await seedGit.add('.');
    await seedGit.commit('seed rules');
    await seedGit.push(['-u', 'origin', 'main']);

    // Two devices with Turkish/spaced paths
    const homeA = path.join(root, 'Kullanıcı A');
    const vaultA = path.join(homeA, 'Kasa A');
    const homeB = path.join(root, 'Kullanıcı B');
    const vaultB = path.join(homeB, 'Kasa B');
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });

    await mkGit(homeA).clone(remoteDir, vaultA);
    await mkGit(homeB).clone(remoteDir, vaultB);
    const gitA = mkGit(vaultA);
    const gitB = mkGit(vaultB);
    await configure(gitA);
    await configure(gitB);

    // Both devices concurrently edit Rules.md
    fs.writeFileSync(path.join(vaultA, 'AI-Brain', 'Rules.md'), '# Kurallar (Cihaz A)\n- Kural A\n');
    fs.writeFileSync(path.join(vaultB, 'AI-Brain', 'Rules.md'), '# Kurallar (Cihaz B)\n- Kural B\n');

    const resA = await syncVault(gitA, syncOpts(vaultA, { device: 'Cihaz-A' }));
    expect(resA.status).toBe('ok');

    const resB = await syncVault(gitB, syncOpts(vaultB, { device: 'Cihaz-B' }));
    expect(resB.status).toBe('ok');
    expect(resB.conflictCopies?.length).toBe(1);
    const copy = fs.readFileSync(path.join(vaultB, resB.conflictCopies![0]), 'utf8');
    expect(copy).toContain('Kural B');

    const resolvedB = fs.readFileSync(path.join(vaultB, 'AI-Brain', 'Rules.md'), 'utf8');
    expect(resolvedB).toBe('# Kurallar (Cihaz A)\n- Kural A\n');
    expect(resolvedB).not.toContain('<<<<<<<');

    // Propagate resolved Rules.md to Device B AI tool targets
    const tools = [
      { id: 'gemini', enabled: true },
      { id: 'claude', enabled: true },
    ];
    const synced = syncMasterRules(vaultB, 'AI-Brain/Rules.md', tools, 'AI-Brain', homeB);
    expect(synced).toEqual({ linkedCount: 2 });
    expect(fs.readFileSync(path.join(homeB, '.gemini', 'config', 'GEMINI.md'), 'utf8')).toBe(resolvedB);
    expect(fs.readFileSync(path.join(homeB, '.claude', 'CLAUDE.md'), 'utf8')).toBe(resolvedB);
  });
});
