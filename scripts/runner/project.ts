import { fileURLToPath } from 'node:url';

// The repository the runner drives, read from the checkout's `origin`.
export type Project = { owner: string; repo: string; key: string };

export function parseOrigin(url: string): Project {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(url.trim());
  if (!match) throw new Error(`Configuration error: origin ${url.trim() || '(empty)'} is not a GitHub repository; use https://github.com/<owner>/<name> or git@github.com:<owner>/<name>.`);
  return { owner: match[1], repo: match[2], key: projectKey(match[2]) };
}

// Names, message IDs and discovery patterns of two projects on one machine stay
// disjoint only when their keys are distinct and none starts with another key
// followed by `_` (docs/runner.md#project-key); the runner does not enforce it.
export const projectKey = (repo: string) => repo.toLowerCase().replace(/[^a-z0-9]/g, '_');

export const workerSession = (key: string, number: number, attempt = 1) => `ses_${key}_${number}${attempt === 1 ? '' : `_${attempt}`}`;
export const workerPattern = (key: string, number: number) => new RegExp(`^ses_${key}_${number}(?:_([2-9]|[1-9][0-9]+))?$`);
export const chatPattern = (key: string) => new RegExp(`^ses_${key}_\\d+(?:_\\d+)?$`);
export const mergePrefix = (key: string, number: number) => `ses_${key}_${number}_merge_`;
export const mergeSession = (key: string, number: number, head: string) => `${mergePrefix(key, number)}${head.slice(0, 7)}`;
export const specSession = (key: string, number: number, stage: 'editor' | 'lens', round: number) => `ses_${key}_${number}_spec_${stage}_${round}`;
export const trainSession = (key: string, sha: string) => `ses_${key}_train_${sha.slice(0, 7)}`;

// orch-owned files are addressed from this module, never from the target checkout.
export const orchPath = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));
export const orchCli = () => orchPath('scripts/runner/cli.ts');
// A path as one shell word; plain paths stay unquoted.
export const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
