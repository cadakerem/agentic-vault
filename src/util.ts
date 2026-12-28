import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

export function toLiteralGitignorePattern(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!norm) return '';
  return '/' + norm
    .replace(/[\\*?[\]]/g, '\\$&')
    .replace(/ +$/g, (s) => '\\ '.repeat(s.length));
}

export function appendFilesToGitignore(vaultPath: string, files: string[]): void {
  const gitignorePath = path.join(vaultPath, '.gitignore');
  let content = '';
  if (fs.existsSync(gitignorePath)) {
    content = stripBom(fs.readFileSync(gitignorePath, 'utf8'));
  }
  const existing = new Set(content.split(/\r?\n/).map((line) => line.trim()));
  let changed = false;
  for (const file of files) {
    const pattern = toLiteralGitignorePattern(file);
    if (!pattern || existing.has(pattern)) continue;
    content += (content.endsWith('\n') || content === '' ? '' : '\n') + pattern + '\n';
    existing.add(pattern);
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(gitignorePath, content, 'utf8');
  }
}

// ---------- rules parser ----------
export interface Rules {
  system: string;
  project: string;
  coding: string;
}

function section(content: string, title: string): string {
  // Stops only at the next known major H2, so users can safely use "## " inside their rules.
  const knownHeaders = 'System Rules|Project Rules|Coding Standards';
  const re = new RegExp(`## ${title}\\r?\\n([\\s\\S]*?)(?=\\r?\\n## (?:${knownHeaders})|$)`);
  const m = content.match(re);
  return m ? m[1].trim() : '';
}

export function parseRules(content: string): Rules {
  return {
    system: section(content, 'System Rules'),
    project: section(content, 'Project Rules'),
    coding: section(content, 'Coding Standards'),
  };
}

export function serializeRules(r: Rules): string {
  return `# AI Brain Rules\n\n## System Rules\n${r.system}\n\n## Project Rules\n${r.project}\n\n## Coding Standards\n${r.coding}\n`;
}

// ---------- symlink target safety ----------
// Anything at or under these is refused; the "exact" ones are only refused as the folder itself.
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker'];
const EXACT_ONLY_DIRS = ['.config', 'Documents', 'Desktop', 'Downloads'];

/** `home` is injectable so tests do not depend on the machine. */
function realResolve(p: string): string {
  let cur = path.resolve(path.dirname(p));
  const tail: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail.reverse(), path.basename(p)); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isDangerousPath(p: string, home: string = os.homedir()): boolean {
  const cmp = (s: string) => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
  const norm = realResolve(p);
  const h = realResolve(home);
  if (path.parse(norm).root === norm) return true;
  if (cmp(norm) === cmp(h)) return true;
  if (!cmp(norm).startsWith(cmp(h))) return true;
  if (cmp(norm).length === cmp(h).length) return true;
  if (cmp(norm)[cmp(h).length] !== '\\' && cmp(norm)[cmp(h).length] !== '/') return true;
  const parts = cmp(norm).substring(cmp(h).length + 1).split(/[\\/]/);
  if (SECRET_DIRS.some((d) => cmp(d) === parts[0])) return true;
  if (parts.length === 1 && EXACT_ONLY_DIRS.some((d) => cmp(d) === parts[0])) return true;
  return false;
}
