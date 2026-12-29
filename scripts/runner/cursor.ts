import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readTranscript, RELAUNCH_STOP_TIMEOUT_MS, stopUnit, unitStopped, workerModelLine } from './backends.ts';
import type { ReadTranscript, Transcript, Wait, WorkerBackend } from './backends.ts';
import { chatPattern } from './project.ts';
import { isSmokeStart } from './decide.ts';
import type { Run } from './runtime.ts';
import type { WorkerModel } from './models.ts';

export type ListChats = (path: string) => Promise<string[]>;
export const listChats: ListChats = async path => {
  try { return await readdir(path); }
  catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
};
const text = (e: any): string => typeof e.message?.content === 'string' ? e.message.content
  : (e.message?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
const messageID = (e: any) => {
  if (e.role !== 'user') return undefined;
  // Print-mode transcripts prepend Cursor metadata to the original prompt.
  // Strip only that prefix, not arbitrary lines containing quoted message IDs.
  const prompt = text(e).replace(/^(?:<timestamp>[^\n]*<\/timestamp>\n)?<user_query>\n/, '');
  return /^orch-msg: ([^\n]+)(?:\n|$)/.exec(prompt)?.[1];
};
const months = 'JanFebMarAprMayJunJulAugSepOctNovDec';
// `<timestamp>Saturday, Nov 7, 2026, 12:15 PM (UTC+7)</timestamp>`, minute precision.
// `Date.parse` ignores the parenthesised offset, so it is applied here.
export function promptTime(prompt: string): number | undefined {
  const m = /^<timestamp>[^<\n]*?\b([A-Z][a-z]{2})[a-z]* (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) ([AP])M \(UTC(?:([+-])(\d{1,2})(?::(\d{2}))?)?\)<\/timestamp>/.exec(prompt);
  if (!m) return;
  const month = months.indexOf(m[1]) / 3;
  if (!Number.isInteger(month) || month < 0) return;
  const offset = (m[7] === '-' ? -1 : 1) * (Number(m[8] ?? 0) * 60 + Number(m[9] ?? 0));
  return Date.UTC(Number(m[3]), month, Number(m[2]), Number(m[4]) % 12 + (m[6] === 'P' ? 12 : 0), Number(m[5])) - offset * 60_000;
}
const firstUser = (t: Transcript) => t.entries.find(e => e.role === 'user');
type Chat = { id: string; path: string; transcript: Transcript };

export class CursorBackend implements WorkerBackend {
  name: string;
  key: string;
  directory: string;
  run: Run;
  read: ReadTranscript;
  list: ListChats;
  project: string;
  bootstrap?: string;
  launchModel?: WorkerModel;
  orchestratorName?: string;
  constructor(name: string, key: string, directory: string, run: Run, read = readTranscript, home = homedir(), list = listChats, orchestratorName?: string) {
    this.name = name; this.key = key; this.directory = directory; this.run = run; this.read = read; this.list = list;
    this.orchestratorName = orchestratorName;
    this.project = join(home, '.cursor/projects', directory.replace(/^\//, '').replace(/[\/._]/g, '-'), 'agent-transcripts');
  }
  async chats() {
    const chats = new Map<string, Chat[]>();
    for (const id of await this.list(this.project)) {
      const path = join(this.project, id, `${id}.jsonl`);
      const transcript = await this.read(path);
      if (!transcript) continue;
      const first = firstUser(transcript);
      const name = first && [...text(first).matchAll(/^orch-worker: ([^\r\n]+)$/gm)].map(m => m[1])
        .find(name => chatPattern(this.key).test(name) || name === this.orchestratorName);
      if (name) chats.set(name, [...(chats.get(name) ?? []), { id, path, transcript }]);
    }
    return chats;
  }
  async chat() {
    const matches = (await this.chats()).get(this.name) ?? [];
    if (matches.length > 1) throw new Error(`Ambiguous Cursor worker ${this.name}: ${matches.map(c => c.id).join(', ')}`);
    return matches[0];
  }
  async unit() {
    const id = (await this.chat())?.id ?? this.bootstrap;
    if (!id) throw new Error(`No Cursor transcript for ${this.name}; inspect the worker before retrying start.`);
    return `orch-cursor-${id}`;
  }
  async active() {
    const unit = await this.unit();
    try { return (await this.run('systemctl', ['--user', 'is-active', unit])).trim() === 'active'; }
    catch (error: any) {
      if (error.code !== undefined && error.code !== 3 && error.code !== 4) throw error;
      return false;
    }
  }
  async create(model: WorkerModel) {
    if (model.variant) throw new Error('Cursor models do not accept #<variant>');
    await this.chat(); // Duplicate identities must fail even during creation.
    this.launchModel = model;
    const id = (await this.run('cursor-agent', ['create-chat'], this.directory)).trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error(`cursor-agent create-chat did not return a bare UUID: ${id}`);
    this.bootstrap = id;
  }
  async hasMessage(id: string) { return (await this.chat())?.transcript.entries.some(e => messageID(e) === id) ?? false; }
  async smokeStarted(number: number) {
    return (await this.chat())?.transcript.entries.some(e => {
      return isSmokeStart(this.key, number, messageID(e) ?? '');
    }) ?? false;
  }
  async pendingRequests() { await this.chat(); return []; }
  async messages() {
    return ((await this.chat())?.transcript.entries ?? []).flatMap(e => {
      const id = messageID(e), at = id ? promptTime(text(e)) : undefined;
      return id ? [{ id, ...(at === undefined ? {} : { at }) }] : [];
    });
  }
  async compactions() { return undefined; }
  async model() {
    const t = (await this.chat())?.transcript;
    return t ? workerModelLine(text(firstUser(t))) : undefined;
  }
  async stop(wait?: Wait) {
    const unit = await this.unit();
    if (!await unitStopped(this.run, unit, RELAUNCH_STOP_TIMEOUT_MS)) await stopUnit(this.run, unit, wait, RELAUNCH_STOP_TIMEOUT_MS);
  }
  async state() {
    const t = (await this.chat())?.transcript;
    if (!t?.birthtime) throw new Error(`Missing Cursor transcript birth time for ${this.name}`);
    return { id: this.name, active: await this.active(), created: t.birthtime, idle: t.mtime };
  }
  async prompt(id: string, body: string) {
    if (await this.active()) throw new Error(`Cursor worker ${this.name} is active; retry after ${await this.unit()} stops.`);
    if (await this.hasMessage(id)) return;
    const chat = await this.chat();
    const saved = chat && /^orch-worker-model: cursor\/([^\n]+)$/m.exec(text(firstUser(chat.transcript)));
    const model = saved?.[1] ?? this.launchModel?.id;
    if (!model) throw new Error(`Missing orch-worker-model for ${this.name}; inspect the Cursor transcript.`);
    const instructions = chat ? '' : `orch-worker: ${this.name}\norch-worker-model: cursor/${model}\n`;
    await this.run('systemd-run', ['--user', '--collect', '--unit', await this.unit(), '--expand-environment=no', '--setenv=PATH', '--working-directory', this.directory,
      'cursor-agent', '-p', '--resume', chat?.id ?? this.bootstrap!, '--model', model, '--force', '--trust', '--output-format', 'text', `orch-msg: ${id}\n${instructions}${body}`], this.directory);
  }
  async promptNow(id: string, body: string, wait?: Wait) {
    if (await this.active()) await stopUnit(this.run, await this.unit(), wait);
    await this.prompt(id, body);
  }
}
