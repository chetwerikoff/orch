import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const start = '<!-- orch-policy:start -->';
const end = '<!-- orch-policy:end -->';
export const orchRoot = fileURLToPath(new URL('../..', import.meta.url));

// Returns the marker positions, or undefined when the text has no markers.
function markers(text: string, label: string) {
  const starts = text.split(start).length - 1;
  const ends = text.split(end).length - 1;
  if (!starts && !ends) return undefined;
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (starts !== 1 || ends !== 1 || from > to) throw new Error(`${label} must have no orch-policy markers or exactly one start marker before one end marker.`);
  return { from, to };
}

// Rewrites relative Markdown links of a file at `dir` (inside the orch root) to orch-root paths.
// Links to orch AGENTS.md stay relative: the target layout is the same, so they reach the target's own copy.
function rewriteLinks(text: string, dir: string, root: string, home: string) {
  const prefix = home && root.startsWith(home + path.sep) ? '~' + root.slice(home.length) : root;
  return text.replace(/\]\(([^)\s]+)\)/g, (whole, href: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return whole;
    const [file, ...anchor] = href.split('#');
    const resolved = path.resolve(dir, file);
    if (resolved === path.join(root, 'AGENTS.md')) return whole;
    return `](${prefix}/${path.relative(root, resolved)}${anchor.length ? '#' + anchor.join('#') : ''})`;
  });
}

function copySkill(from: string, to: string, root: string, home: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copySkill(source, target, root, home);
    else if (entry.name.endsWith('.md')) writeFileSync(target, rewriteLinks(readFileSync(source, 'utf8'), from, root, home));
    else cpSync(source, target);
  }
}

// Installs orch's shared policy and skills into another checkout; reruns refresh them in place.
export function bootstrap(targetArg: string, root = orchRoot, home = homedir()) {
  root = realpathSync(root);
  if (!existsSync(targetArg) || !statSync(targetArg).isDirectory()) throw new Error(`bootstrap target is not an existing directory: ${targetArg}`);
  const target = realpathSync(targetArg);
  if (target === root) throw new Error('bootstrap target is the orch root; copying skills onto themselves would delete them.');

  const source = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const policy = markers(source, 'orch AGENTS.md');
  if (!policy) throw new Error('orch AGENTS.md has no orch-policy markers.');
  const payload = rewriteLinks(source.slice(policy.from + start.length, policy.to).replace(/^\n+|\n+$/g, ''), root, root, home);
  const block = `${start}\n${payload}\n${end}`;

  const agents = path.join(target, 'AGENTS.md');
  const current = existsSync(agents) ? readFileSync(agents, 'utf8') : undefined;
  const found = current === undefined ? undefined : markers(current, `${agents}`);

  const names = existsSync(path.join(root, '.claude/skills'))
    ? readdirSync(path.join(root, '.claude/skills'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : [];
  for (const name of names) {
    const to = path.join(target, '.claude/skills', name);
    rmSync(to, { recursive: true, force: true });
    copySkill(path.join(root, '.claude/skills', name), to, root, home);
  }

  const next = current === undefined ? `${block}\n`
    : found ? current.slice(0, found.from) + block + current.slice(found.to + end.length)
    : `${current}${current && !current.endsWith('\n') ? '\n' : ''}${current ? '\n' : ''}${block}\n`;
  if (next !== current) writeFileSync(agents, next);
}
