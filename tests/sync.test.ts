import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { simpleGit, SimpleGit } from 'simple-git';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncVault, maskSecrets, uncommitUnpushedCommits, untrackAndIgnoreFiles, SyncOptions } from '../src/sync';

// Requires git >= 2.28 (for `init -b`).
// Hermetic: never read the developer's global git config / global excludes (a global ignore for .env once made (l) fail).
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'av-xdg-'));
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-test-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- helpers ----------
async function configure(git: SimpleGit) {
  await git.addConfig('user.name', 'Test');
  await git.addConfig('user.email', 'test@example.com');
  await git.addConfig('commit.gpgsign', 'false');
  await git.addConfig('core.autocrlf', 'false');
}

const mkGit = (dir: string): SimpleGit =>
  simpleGit({
    baseDir: dir,
    allowEnvironment: ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'],
    allowConfig: ['commit.gpgsign'],
  });

async function makeRemote(): Promise<string> {
  const dir = path.join(root, 'remote.git');
  fs.mkdirSync(dir);
  await mkGit(dir).raw(['init', '--bare', '-b', 'main']);
  return dir;
}

/** A brand-new vault: `git init`, remote optional, NO commits, NO upstream. */
async function makeVault(name: string, remote?: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const git = mkGit(dir);
  await git.raw(['init', '-b', 'main']);
  await configure(git);
  if (remote) await git.addRemote('origin', remote);
  return { dir, git };
}

/** A vault cloned from a remote that already has history (upstream is set). */
async function cloneVault(remote: string, name: string) {
  const dir = path.join(root, name);
  await mkGit(root).clone(remote, dir);
  const git = mkGit(dir);
  await configure(git);
  return { dir, git };
}

/** Put the remote into a state with history: one commit containing `files`. */
async function seedRemote(remote: string, files: Record<string, string>) {
  const seed = await makeVault('seed', remote);
  for (const [f, c] of Object.entries(files)) write(seed.dir, f, c);
  await seed.git.add('.');
  await seed.git.commit('seed');
  await seed.git.push(['-u', 'origin', 'main']);
  fs.rmSync(seed.dir, { recursive: true, force: true });
}

const write = (dir: string, file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
const opts = (dir: string, over: Partial<SyncOptions> = {}): SyncOptions => ({
  vaultPath: dir,
  allowPublicRemote: true,
  commitMessage: 'auto sync',
  autoPush: true,
  ...over,
});
const remoteFiles = async (remote: string) =>
  (await simpleGit(remote).raw(['ls-tree', '-r', '--name-only', 'main'])).trim().split('\n').filter(Boolean);
const remoteFile = (remote: string, file: string) => simpleGit(remote).raw(['show', `main:${file}`]);
const midRebase = (dir: string) =>
  ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.join(dir, '.git', d)));

// ---------- 1. first sync ----------
describe('first sync', () => {
  it('(a) pushes a brand-new vault to an EMPTY remote and sets upstream', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'note.md', 'hello');

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('ok');
    expect(res.pushed).toBe(true);
    expect(await remoteFiles(remote)).toEqual(['note.md']);
    expect((await git.status()).tracking).toBe('origin/main');
  });

  it('(b) merges into a remote that already has history (e.g. GitHub created a README)', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'README.md': '# repo' });
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'note.md', 'hello');

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('ok');
    expect((await remoteFiles(remote)).sort()).toEqual(['README.md', 'note.md']);
    expect(midRebase(dir)).toBe(false);
  });

  it('(b2) same file on both sides on first sync -> conflict, repo is left clean', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'README.md': 'remote version' });
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'README.md', 'local version');

    const res = await syncVault(git, opts(dir, { conflictStrategy: 'abort' }));

    expect(res.status).toBe('conflict');
    expect(midRebase(dir)).toBe(false);
    expect(read(dir, 'README.md')).not.toContain('<<<<<<<');
    expect(read(dir, 'README.md')).toBe('local version');
    expect(await remoteFile(remote, 'README.md')).toBe('remote version'); // remote untouched
  });

  it('(c) empty vault, nothing to commit, empty remote -> no crash', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('ok');
    expect(res.committed).toBe(false);
    expect(res.pushed).toBe(false);
  });

  it('(d) no remote configured -> commits locally, reports no-remote', async () => {
    const { dir, git } = await makeVault('vault');
    write(dir, 'note.md', 'hello');

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('no-remote');
    expect(res.committed).toBe(true);
    expect((await git.log()).total).toBe(1);
  });

  it('(e) autoPush=false commits but never pushes', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'note.md', 'hello');

    const res = await syncVault(git, opts(dir, { autoPush: false }));

    expect(res.status).toBe('ok');
    expect(res.committed).toBe(true);
    expect(res.pushed).toBe(false);
    expect((await simpleGit(remote).raw(['branch', '--list'])).trim()).toBe('');
  });

  it('(f) not a git repo -> not-a-repo, nothing thrown', async () => {
    const dir = path.join(root, 'plain');
    fs.mkdirSync(dir);
    const res = await syncVault(mkGit(dir), opts(dir));
    expect(res.status).toBe('not-a-repo');
  });
});

// ---------- 2. two devices ----------
describe('two devices', () => {
  it('non-overlapping edits from two clones both end up on the remote', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'a.md': 'a' });
    const A = await cloneVault(remote, 'A');
    const B = await cloneVault(remote, 'B');

    write(A.dir, 'from-a.md', '1');
    expect((await syncVault(A.git, opts(A.dir))).status).toBe('ok');
    write(B.dir, 'from-b.md', '2');
    expect((await syncVault(B.git, opts(B.dir))).status).toBe('ok');

    expect((await remoteFiles(remote)).sort()).toEqual(['a.md', 'from-a.md', 'from-b.md']);
  });

  it('(g) rebase conflict: aborted, no markers in files, local commit kept, remote untouched', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'shared.md': 'base' });
    const A = await cloneVault(remote, 'A');
    const B = await cloneVault(remote, 'B');

    write(A.dir, 'shared.md', 'edited on A');
    expect((await syncVault(A.git, opts(A.dir))).status).toBe('ok');

    write(B.dir, 'shared.md', 'edited on B');
    const res = await syncVault(B.git, opts(B.dir, { conflictStrategy: 'abort' }));

    expect(res.status).toBe('conflict');
    expect(midRebase(B.dir)).toBe(false);
    expect(read(B.dir, 'shared.md')).toBe('edited on B'); // no <<<<<<< markers
    expect((await B.git.log()).latest?.message).toBe('auto sync'); // local work preserved
    expect(await remoteFile(remote, 'shared.md')).toBe('edited on A');
  });

  it('(h) after a conflict, the NEXT auto-sync stays safe (still conflict, never commits markers)', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'shared.md': 'base' });
    const A = await cloneVault(remote, 'A');
    const B = await cloneVault(remote, 'B');
    write(A.dir, 'shared.md', 'A');
    await syncVault(A.git, opts(A.dir));
    write(B.dir, 'shared.md', 'B');
    await syncVault(B.git, opts(B.dir, { conflictStrategy: 'abort' }));

    const again = await syncVault(B.git, opts(B.dir, { conflictStrategy: 'abort' }));

    expect(again.status).toBe('conflict');
    expect(read(B.dir, 'shared.md')).toBe('B');
    expect(await remoteFile(remote, 'shared.md')).toBe('A');
  });
});

// ---------- 3. silent-mode safety ----------
describe('interrupted repo state', () => {
  it('(i) mid-rebase repo: sync refuses, does not commit new files', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'a.md': 'a' });
    const { dir, git } = await cloneVault(remote, 'vault');
    fs.mkdirSync(path.join(dir, '.git', 'rebase-merge')); // simulate a stuck rebase
    write(dir, 'new.md', 'x');
    const before = (await git.log()).total;

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('rebase-in-progress');
    expect((await git.log()).total).toBe(before);
    expect((await git.status()).not_added).toContain('new.md');
  });
});

// ---------- 4. error masking ----------
describe('maskSecrets', () => {
  it('hides credentials in URLs', () => {
    const out = maskSecrets('fatal: unable to access https://ghp_SECRET123@github.com/u/r.git/: 403');
    expect(out).not.toContain('ghp_SECRET123');
    expect(out).toContain('https://***@github.com/u/r.git');
  });
  it('hides user:password pairs', () => {
    expect(maskSecrets('https://user:pw@host/x')).toBe('https://***@host/x');
  });
  it('does not eat text between a URL and a later @', () => {
    const msg = 'see https://github.com/u/r.git\ncontact me@example.com';
    expect(maskSecrets(msg)).toBe(msg);
  });
});

// ---------- 5. secret scan ----------
const FAKE_GH = 'ghp' + '_' + 'a1B2'.repeat(9); // built at runtime: no token-shaped literal in the repo

describe('secret scan in the sync flow', () => {
  it('(j) blocks a first sync that contains a token: nothing committed, nothing pushed, index clean', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'ok.md', 'fine');
    write(dir, 'notes/keys.md', `my token ${FAKE_GH}`);

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('secrets-found');
    expect(res.findings?.[0]).toMatchObject({ file: 'notes/keys.md', rule: 'github-token' });
    expect(res.message).toContain('notes/keys.md');
      expect(JSON.stringify(res)).not.toContain(FAKE_GH); // result/message never carries the secret
    expect(res.committed).toBe(false);
    expect(res.pushed).toBe(false);
    expect((await git.status()).staged).toEqual([]); // unstaged again (files stay on disk)
    expect(read(dir, 'notes/keys.md')).toContain(FAKE_GH);
    expect((await simpleGit(remote).raw(['branch', '--list'])).trim()).toBe('');
  });

  it('(k) stays blocked while the secret is there, and syncs normally once it is removed', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'keys.md', FAKE_GH);
    expect((await syncVault(git, opts(dir))).status).toBe('secrets-found');
    expect((await syncVault(git, opts(dir))).status).toBe('secrets-found');

    write(dir, 'keys.md', 'removed');
    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('ok');
    expect(await remoteFile(remote, 'keys.md')).toBe('removed');
  });

  it('(l) blocks sensitive file names such as .env', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, '.env', 'A=1');
    const res = await syncVault(git, opts(dir));
    expect(res.status).toBe('secrets-found');
    expect(res.findings?.[0].rule).toBe('sensitive-filename');
  });

  it('(m) a hit on an already-cloned repo leaves history and remote untouched', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'a.md': 'a' });
    const { dir, git } = await cloneVault(remote, 'vault');
    write(dir, 'leak.md', FAKE_GH);
    const before = (await git.log()).total;

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('secrets-found');
    expect((await git.log()).total).toBe(before);
    expect(await remoteFiles(remote)).toEqual(['a.md']);
  });

  it('(n) removing a secret does not trigger the scanner (only added lines are scanned)', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'keys.md', FAKE_GH);
    expect((await syncVault(git, opts(dir, { scanSecrets: false }))).status).toBe('ok'); // simulate old leak
    write(dir, 'keys.md', 'cleaned');

    const res = await syncVault(git, opts(dir));

    expect(res.status).toBe('ok');
    expect(res.pushed).toBe(true);
  });

  it('(o) scanSecrets:false disables the check', async () => {
    const remote = await makeRemote();
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'keys.md', FAKE_GH);
    expect((await syncVault(git, opts(dir, { scanSecrets: false }))).status).toBe('ok');
  });
});

// ---------- 6. conflict copies (default strategy) ----------
import { isConflictCopy } from '../src/conflict';

const FIXED = () => new Date(Date.UTC(2026, 8, 24, 10, 15, 0));
const copts = (dir: string, over: Partial<SyncOptions> = {}) => opts(dir, { device: 'Kerem-PC', now: FIXED, ...over });
const COPY = (base: string, ext = '.md') => `${base}.conflict-local-kerem-pc-20260924-101500000${ext}`;
const twoClones = async (files: Record<string, string | Buffer>) => {
  const remote = await makeRemote();
  await seedRemote(remote, files as Record<string, string>);
  return { remote, A: await cloneVault(remote, 'A'), B: await cloneVault(remote, 'B') };
};
const treeOf = async (dir: string) => (await simpleGit(dir).raw(['ls-files'])).trim().split('\n').filter(Boolean).sort();

describe('conflict copies', () => {
  it('(p) same-file edit: remote version wins, local version saved as a copy, both pushed, repo clean', async () => {
    const { remote, A, B } = await twoClones({ 'shared.md': 'base' });
    write(A.dir, 'shared.md', 'edited on A');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'shared.md', 'edited on B');
    write(B.dir, 'extra.md', 'non-conflicting local file');

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    expect(res.pushed).toBe(true);
    expect(res.conflictCopies).toEqual([COPY('shared')]);
    expect(read(B.dir, 'shared.md')).toBe('edited on A'); // remote version at the original path
    expect(read(B.dir, COPY('shared'))).toBe('edited on B'); // local version preserved
    expect(read(B.dir, 'extra.md')).toBe('non-conflicting local file');
    expect(midRebase(B.dir)).toBe(false);
    expect((await B.git.status()).isClean()).toBe(true);
    expect(await remoteFile(remote, 'shared.md')).toBe('edited on A');
    expect((await remoteFiles(remote)).sort()).toEqual(['extra.md', COPY('shared'), 'shared.md'].sort());
    for (const f of ['shared.md', COPY('shared')]) expect(read(B.dir, f)).not.toContain('<<<<<<<');
  });

  it('(q) the pre-rebase state is kept under refs/av-backup so nothing is unreachable', async () => {
    const { A, B } = await twoClones({ 'shared.md': 'base' });
    write(A.dir, 'shared.md', 'A');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'shared.md', 'B');
    await syncVault(B.git, copts(B.dir));

    const refs = (await B.git.raw(['for-each-ref', '--format=%(refname)', 'refs/av-backup'])).trim();
    expect(refs).toMatch(/^refs\/av-backup\/conflict-20260924-101500000-[a-z0-9]+$/m);
    const backupContent = await B.git.raw(['show', refs + ':shared.md']);
    expect(backupContent).toBe('B');
  });

  it('(r) a second sync afterwards is a no-op and does not conflict again', async () => {
    const { remote, A, B } = await twoClones({ 'shared.md': 'base' });
    write(A.dir, 'shared.md', 'A');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'shared.md', 'B');
    await syncVault(B.git, copts(B.dir));
    const before = await remoteFiles(remote);

    const again = await syncVault(B.git, copts(B.dir));

    expect(again.status).toBe('ok');
    expect(again.conflictCopies).toBeUndefined();
    expect(await remoteFiles(remote)).toEqual(before);
    // the other device receives the copy as an ordinary file
    const pulled = await syncVault(A.git, copts(A.dir));
    expect(pulled.status).toBe('ok');
    expect(read(A.dir, COPY('shared'))).toBe('B');
  });

  it('(s) several conflicting files -> one copy each, nested folders preserved', async () => {
    const { remote, A, B } = await twoClones({ 'a.md': '0', 'deep/dir/b.md': '0', 'keep.md': 'same' });
    write(A.dir, 'a.md', 'A-a');
    write(A.dir, 'deep/dir/b.md', 'A-b');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'a.md', 'B-a');
    write(B.dir, 'deep/dir/b.md', 'B-b');

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    expect((res.conflictCopies ?? []).sort()).toEqual([COPY('a'), COPY('deep/dir/b')].sort());
    expect(read(B.dir, 'deep/dir/' + COPY('b'))).toBe('B-b');
    expect(read(B.dir, 'a.md')).toBe('A-a');
    expect((await remoteFiles(remote)).filter(isConflictCopy).length).toBe(2);
  });

  it('(t) BINARY file conflict: the copy is byte-identical to the local file', async () => {
    const bin = (n: number) => Buffer.from(Array.from({ length: 256 }, (_, i) => (i + n) % 256));
    const { A, B } = await twoClones({ 'img.bin': bin(0) });
    fs.writeFileSync(path.join(A.dir, 'img.bin'), new Uint8Array(bin(1)));
    await syncVault(A.git, copts(A.dir));
    fs.writeFileSync(path.join(B.dir, 'img.bin'), new Uint8Array(bin(2)));

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    const read1 = Array.from(fs.readFileSync(path.join(B.dir, 'img.bin'))).join(',');
    const read2 = Array.from(fs.readFileSync(path.join(B.dir, COPY('img', '.bin')))).join(',');
    expect(read1).toBe(Array.from(bin(1)).join(','));
    expect(read2).toBe(Array.from(bin(2)).join(','));
  });

  it('(u) remote DELETED the file, local edited it: file is removed, local content survives as a copy', async () => {
    const { remote, A, B } = await twoClones({ 'gone.md': 'base', 'stay.md': 's' });
    fs.rmSync(path.join(A.dir, 'gone.md'));
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'gone.md', 'local edit');

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    expect(fs.existsSync(path.join(B.dir, 'gone.md'))).toBe(false);
    expect(read(B.dir, COPY('gone'))).toBe('local edit');
    expect(await remoteFiles(remote)).toContain(COPY('gone'));
    expect(await remoteFiles(remote)).not.toContain('gone.md');
  });

  it('(v) local DELETED the file, remote edited it: remote version comes back, no copy needed', async () => {
    const { remote, A, B } = await twoClones({ 'doc.md': 'base' });
    write(A.dir, 'doc.md', 'remote edit');
    await syncVault(A.git, copts(A.dir));
    fs.rmSync(path.join(B.dir, 'doc.md'));

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    expect(res.conflictCopies).toBeUndefined();
    expect(read(B.dir, 'doc.md')).toBe('remote edit');
    expect(midRebase(B.dir)).toBe(false);
    expect(await remoteFile(remote, 'doc.md')).toBe('remote edit');
  });

  it('(w) several LOCAL commits touching the conflicting file: rebase still finishes', async () => {
    const { remote, A, B } = await twoClones({ 'shared.md': 'base' });
    write(A.dir, 'shared.md', 'A');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'shared.md', 'B1');
    await B.git.add('.');
    await B.git.commit('local 1');
    write(B.dir, 'shared.md', 'B2');
    await B.git.add('.');
    await B.git.commit('local 2');

    const res = await syncVault(B.git, copts(B.dir));

    expect(res.status).toBe('ok');
    expect(midRebase(B.dir)).toBe(false);
    expect(read(B.dir, 'shared.md')).toBe('A');
    expect((res.conflictCopies ?? []).length).toBeGreaterThanOrEqual(1);
    for (const c of res.conflictCopies ?? []) expect(await remoteFiles(remote)).toContain(c);
    expect((await B.git.status()).isClean()).toBe(true);
  });

  it('(x) first sync into a remote that already has the same file name: README stays, local one is copied', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'README.md': 'remote version' });
    const { dir, git } = await makeVault('vault', remote);
    write(dir, 'README.md', 'local version');
    write(dir, 'note.md', 'other');

    const res = await syncVault(git, copts(dir));

    expect(res.status).toBe('ok');
    expect(read(dir, 'README.md')).toBe('remote version');
    expect(read(dir, COPY('README'))).toBe('local version');
    expect((await remoteFiles(remote)).sort()).toEqual(['README.md', COPY('README'), 'note.md'].sort());
  });

  it("(y) strategy 'abort' still gives the old behaviour", async () => {
    const { A, B } = await twoClones({ 'shared.md': 'base' });
    write(A.dir, 'shared.md', 'A');
    await syncVault(A.git, copts(A.dir));
    write(B.dir, 'shared.md', 'B');

    const res = await syncVault(B.git, copts(B.dir, { conflictStrategy: 'abort' }));

    expect(res.status).toBe('conflict');
    expect(res.conflictCopies).toBeUndefined();
    expect(midRebase(B.dir)).toBe(false);
    expect((await treeOf(B.dir)).filter(isConflictCopy)).toEqual([]);
  });
});

// ---- regression: hasStaged must not throw on unborn HEAD ----
describe('hasStaged on unborn repo (regression)', () => {
  it('commits successfully when HEAD does not exist yet (first ever commit)', async () => {
    // Regression for "bad revision HEAD" bug.
    // Previously git diff --cached --quiet would throw on a fresh git init.
    // Now we use git diff --cached --name-only -z + ls-files fallback.
    const dir = path.join(root, 'unborn');
    fs.mkdirSync(dir);
    const git = simpleGit(dir);
    await git.raw(['init', '-b', 'main']);
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.com');
    await git.addConfig('commit.gpgsign', 'false');
    await git.addConfig('core.autocrlf', 'false');

    // Write + stage a file with no prior commit (unborn HEAD)
    fs.writeFileSync(path.join(dir, 'hello.md'), 'world');

    const res = await syncVault(git, {
      vaultPath: dir,
      commitMessage: 'init',
      autoPush: false,
      scanSecrets: false,
      conflictStrategy: 'keep-local-copy',
    });

    // When there's no remote, status is 'no-remote' (same as test (d)).
    // The key regression check: 'committed' must be true Ã¢â‚¬â€ the old bug caused
    // "git diff --cached --quiet" to throw on unborn HEAD, so nothing was committed.
    expect(res.status).toBe('no-remote');
    expect(res.committed).toBe(true);
    expect(res.pushed).toBe(false);

    const log = await git.log();
    expect(log.total).toBe(1);
    expect(log.latest?.message).toBe('init');
  });
});

// ---- upgrade / settings-independence tests (v2.0.0 regression) ----
// These tests verify that scanSecrets and allowPublicRemote are truly independent,
// both at the sync logic level (sync.ts shouldScan) and in the upgrade path
// where an old data.json may be missing the scanSecrets field.
describe('scanSecrets independence (v2.0.0 upgrade regression)', () => {
  async function makeCommittedVault(name: string, remote: string) {
    const { dir, git } = await makeVault(name, remote);
    write(dir, 'note.md', 'hello');
    await git.add('.');
    await git.commit('init');
    await git.push(['-u', 'origin', 'main']);
    return { dir, git };
  }



  it('scanSecrets:true still blocks secrets when allowPublicRemote:false', async () => {
    // Sanity check: the existing protection still works when scanner is ON.
    const remote = await makeRemote();
    const { dir, git } = await makeCommittedVault('vault2', remote);

    write(dir, 'test.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890');

    const res = await syncVault(git, {
      vaultPath: dir,
      allowPublicRemote: false,
      scanSecrets: true,
      commitMessage: 'add env',
      autoPush: true,
    });

    expect(res.status).toBe('secrets-found');
    expect(res.committed).toBe(false);
  });

  it('upgrade path: old data.json without scanSecrets field defaults to scanning ON', async () => {
    // Simulates an old data.json that never had scanSecrets written to it.
    // Object.assign({}, DEFAULT_SETTINGS, savedData) means scanSecrets gets the default (true).
    // Here we pass undefined explicitly to mirror that scenario at the sync layer.
    const remote = await makeRemote();
    const { dir, git } = await makeCommittedVault('vault3', remote);

    write(dir, 'test.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890');

    const res = await syncVault(git, {
      vaultPath: dir,
      allowPublicRemote: true,
      scanSecrets: undefined,   // missing from old data.json Ã¢â€ â€™ should default to true (scan ON)
      commitMessage: 'add env',
      autoPush: true,
    });

    // undefined means opt-in: scanning should block
    expect(res.status).toBe('secrets-found');
    expect(res.committed).toBe(false);
  });
});

describe('inbound sync (ters yÃƒÂ¶n) - Known Limitations', () => {
  it('KNOWN LIMITATION: does not scan secrets pulled from the remote', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'README.md': 'init' });
    const { dir: dirA, git: gitA } = await cloneVault(remote, 'vaultA');
    const { dir: dirB, git: gitB } = await cloneVault(remote, 'vaultB');

    // User A commits a secret and pushes it (disabling their scanner to force it through)
    write(dirA, 'inbound.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890abcdef1234567890');
    await syncVault(gitA, opts(dirA, { scanSecrets: false }));

    // User B runs sync with scanning ENABLED. 
    // They will pull User A's commit. It should succeed without blocking.
    const res = await syncVault(gitB, opts(dirB, { scanSecrets: true }));

    expect(res.status).toBe('ok');
    // Verify the secret is now on User B's disk
    const content = fs.readFileSync(path.join(dirB, 'inbound.env'), 'utf8');
    expect(content).toContain('OPENAI_API_KEY');
  });

  it('KNOWN LIMITATION: scans outbound but ignores inbound in the same sync (merge scenario)', async () => {
    const remote = await makeRemote();
    await seedRemote(remote, { 'README.md': 'init' });
    const { dir: dirA, git: gitA } = await cloneVault(remote, 'vaultA2');
    const { dir: dirB, git: gitB } = await cloneVault(remote, 'vaultB2');

    // A pushes a secret
    write(dirA, 'inbound.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890abcdef1234567890');
    await syncVault(gitA, opts(dirA, { scanSecrets: false }));

    // B has a LOCAL secret, and runs sync
    write(dirB, 'outbound.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890abcdef1234567890');
    
    // B's sync should fail because of their OUTBOUND secret.
    const res = await syncVault(gitB, opts(dirB, { scanSecrets: true }));

    expect(res.status).toBe('secrets-found');
    expect(res.committed).toBe(false);
  });

  it('scanSecrets:true blocks secrets when allowPublicRemote:true', async () => {
    // Sanity check: Explicitly testing the other side of the logic matrix.
    const remote = await makeRemote();
    const { dir, git } = await cloneVault(remote, 'vault-matrix');

    write(dir, 'test.env', 'OPENAI_API_KEY=sk-abcdef1234567890abcdef1234567890abcdef1234567890');

    const res = await syncVault(git, {
      vaultPath: dir,
      allowPublicRemote: true,
      scanSecrets: true,
      commitMessage: 'add env',
      autoPush: true,
    });

    expect(res.status).toBe('secrets-found');
    expect(res.committed).toBe(false);
  });

  describe('allowlist feature', () => {
    it('(a1) bypasses scanning for allowed paths with normalization', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('vault', remote);
      write(dir, '.npmrc', 'fake');
      write(dir, 'config/.env', 'fake');
      
      const res = await syncVault(git, opts(dir, { allowedPaths: ['.npmrc', '.\\config\\.env'] }));
      expect(res.status).toBe('ok');
      expect(res.skippedByAllowlist).toContain('.npmrc');
      expect(res.skippedByAllowlist).toContain('config/.env');
    });

    it('(a2) still blocks sensitive files that are not explicitly allowed', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('vault', remote);
      write(dir, '.npmrc', 'fake');
      write(dir, '.env', 'fake');
      
      const res = await syncVault(git, opts(dir, { allowedPaths: ['.npmrc'] }));
      expect(res.status).toBe('secrets-found');
      expect(res.skippedByAllowlist).toContain('.npmrc');
      expect(res.findings?.map(f => f.file)).toContain('.env');
    });
  });

  describe('plugin files exclusion', () => {
    it('excludes plugin secrets.json when the repo is at vault root', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('vault', remote);
      write(dir, 'README.md', 'test');
      write(dir, '.obsidian/plugins/agentic-vault/secrets.json', 'secret');
      
      const res = await syncVault(git, opts(dir, { commitMessage: 't', autoPush: false }));
      expect(res.status).toBe('ok');
      
      const status = await git.status();
      // README should be committed, so not in status
      // secrets.json should be untracked because it was excluded from 'git add'
      expect(status.not_added).toContain('.obsidian/plugins/agentic-vault/secrets.json');
    });

    it('excludes plugin secrets.json when the repo is at .obsidian root', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('obsidian', remote); // simulating .obsidian as the git repo
      write(dir, 'plugins/agentic-vault/secrets.json', 'secret');
      
      const res = await syncVault(git, opts(dir, { commitMessage: 't', autoPush: false }));
      // It might say 'Nothing to commit' if no other files exist
      const status = await git.status();
      expect(status.not_added).toContain('plugins/agentic-vault/secrets.json');
    });
  });

  describe('unpushed commit recovery', () => {
    it('flags hasUnpushedSecrets when a secret lives only in an unpushed local commit', async () => {
      const remote = await makeRemote();
      await seedRemote(remote, { 'base.md': 'base' });
      const { dir, git } = await cloneVault(remote, 'unpushed-flag');

      write(dir, 'leak.md', FAKE_GH);
      await git.add('leak.md');
      await git.commit('accidental leak');

      // User removes secret from working tree, commits clean state, and retries sync
      write(dir, 'leak.md', 'cleaned');
      const res = await syncVault(git, opts(dir));

      expect(res.status).toBe('secrets-found');
      expect(res.hasUnpushedSecrets).toBe(true);
      expect(res.message).toContain('merge-base');
      expect(JSON.stringify(res)).not.toContain(FAKE_GH);
    });

    it('uncommitUnpushedCommits uses merge-base on diverged branches without reverting remote work', async () => {
      const remote = await makeRemote();
      await seedRemote(remote, { 'base.md': 'base' });
      const A = await cloneVault(remote, 'div-A');
      const B = await cloneVault(remote, 'div-B');

      // Remote advances with A's commit
      write(A.dir, 'from-remote.md', 'remote content');
      await syncVault(A.git, opts(A.dir));

      // B commits a secret locally without pulling (diverged branch)
      write(B.dir, 'leak.md', FAKE_GH);
      await B.git.add('leak.md');
      await B.git.commit('local leak');
      await B.git.fetch();

      const rec = await uncommitUnpushedCommits(B.git);
      expect(rec).toEqual({ uncommitted: true, mode: 'merge-base' });
      expect((await B.git.status()).staged).toEqual([]);
      expect(read(B.dir, 'leak.md')).toContain(FAKE_GH);

      // Cleaning the secret lets sync succeed and pull remote commit cleanly
      write(B.dir, 'leak.md', 'cleaned');
      const res = await syncVault(B.git, opts(B.dir));
      expect(res.status).toBe('ok');
      expect(res.pushed).toBe(true);
      expect(read(B.dir, 'from-remote.md')).toBe('remote content');
      expect(read(B.dir, 'leak.md')).toBe('cleaned');
    });

    it('uncommitUnpushedCommits handles a local repo with no upstream branch', async () => {
      const { dir, git } = await makeVault('no-upstream-rec');
      write(dir, 'leak.md', FAKE_GH);
      await git.add('leak.md');
      await git.commit('initial leak');

      const rec = await uncommitUnpushedCommits(git);
      expect(rec).toEqual({ uncommitted: true, mode: 'root' });
      expect((await git.raw(['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('main');
      expect(read(dir, 'leak.md')).toContain(FAKE_GH);

      write(dir, 'leak.md', 'cleaned');
      const res = await syncVault(git, opts(dir, { autoPush: false }));
      expect(res.status).toBe('no-remote');
      expect(res.committed).toBe(true);
      expect((await git.log()).total).toBe(1);
    });

    it('uncommitUnpushedCommits preserves pushed history when @{u} is unset but origin/main exists', async () => {
      const remote = await makeRemote();
      await seedRemote(remote, { 'base.md': 'pushed' });
      const { dir, git } = await cloneVault(remote, 'unset-upstream');
      await git.raw(['branch', '--unset-upstream']);

      write(dir, 'leak.md', FAKE_GH);
      await git.add('leak.md');
      await git.commit('unpushed leak');

      const rec = await uncommitUnpushedCommits(git);
      expect(rec).toEqual({ uncommitted: true, mode: 'merge-base' });
      expect((await git.log()).total).toBe(1);
      expect((await git.log()).latest?.message).toBe('seed');
      expect(read(dir, 'leak.md')).toContain(FAKE_GH);
    });
  });

  describe('non-ASCII and special filenames', () => {
    it('detects, allows, and untracks Turkish filenames without quotePath escaping', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('turkish-names', remote);
      const rel = 'Notlar/şifre.md';
      write(dir, 'ok.md', 'clean');
      write(dir, rel, `token ${FAKE_GH}`);

      const blocked = await syncVault(git, opts(dir));
      expect(blocked.status).toBe('secrets-found');
      expect(blocked.findings?.[0].file).toBe(rel);

      const allowed = await syncVault(git, opts(dir, { allowedPaths: [rel], autoPush: false }));
      expect(allowed.status).toBe('ok');
      expect(allowed.skippedByAllowlist).toContain(rel);

      // Now untrack & ignore the Turkish filename cleanly
      await untrackAndIgnoreFiles(git, dir, [rel]);
      expect(read(dir, '.gitignore')).toContain('/Notlar/şifre.md');
      const tracked = (await git.raw(['-c', 'core.quotePath=false', 'ls-files', '--', rel])).trim();
      expect(tracked).toBe('');
      expect(read(dir, rel)).toContain(FAKE_GH); // kept locally
    });

    it('ignores literal special filenames and anchors root config.json without hiding sub/config.json', async () => {
      const remote = await makeRemote();
      const { dir, git } = await makeVault('special-names', remote);
      const files = ['[x].md', '#x.md', '!k.md', 'config.json'];
      for (const f of files) write(dir, f, `secret ${FAKE_GH}`);
      write(dir, 'sub/config.json', 'harmless nested config');

      await git.raw(['add', '.']);
      await untrackAndIgnoreFiles(git, dir, files);

      const gitignore = read(dir, '.gitignore');
      expect(gitignore).toContain('/\\[x\\].md');
      expect(gitignore).toContain('/#x.md');
      expect(gitignore).toContain('/!k.md');
      expect(gitignore).toContain('/config.json');

      const res = await syncVault(git, opts(dir));
      expect(res.status).toBe('ok');
      expect(await remoteFiles(remote)).toEqual(['.gitignore', 'sub/config.json']);
    });
  });
});