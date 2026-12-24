import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODEL_LIST_TIMEOUT_MS, envModel, mergeModels, parseModel, resolveModel, validateModelForm } from './models.ts';
import type { RunModelList } from './models.ts';
import { runCommand } from './runtime.ts';

const list = (output: string, calls: string[][] = []): RunModelList => async (file, args) => {
  calls.push([file, ...args]);
  return output;
};

test('a model family resolves to the highest dotted version and ignores non-version variants', async () => {
  const calls: string[][] = [];
  const run = list([
    'openai/gpt-6-sol',
    'openai/gpt-6.1-sol',
    'openai/gpt-6.2-sol',
    'openai/gpt-6.10-sol',
    'openai/gpt-6.11-fast-sol',
    'openai/gpt-6.11-sol-fast',
    'openai/other-9.0-sol',
  ].join('\n'), calls);
  assert.deepEqual(await resolveModel(parseModel('openai/gpt-*-sol#medium')!, 'ORCH_REVIEW_GPT_MODEL', run), {
    providerID: 'openai', id: 'gpt-6.10-sol', variant: 'medium',
  });
  assert.deepEqual(calls, [['opencode2', 'models']]);
  // Number-by-number ordering, not lexical.
  assert.equal((await resolveModel(parseModel('openai/gpt-*-sol')!, 'x', list('openai/gpt-6.9-sol\nopenai/gpt-6.10-sol'))).id, 'gpt-6.10-sol');
  assert.equal((await resolveModel(parseModel('openai/gpt-*-sol')!, 'x', list('openai/gpt-6-sol\nopenai/gpt-6.1-sol'))).id, 'gpt-6.1-sol');
  // `*` never matches a variant suffix.
  assert.equal((await resolveModel(parseModel('openai/gpt-*')!, 'x', list('openai/gpt-6.10\nopenai/gpt-6.11-fast\nopenai/gpt-6.11-exp'))).id, 'gpt-6.10');
});

test('Cursor family patterns parse <id> - <name> lines and ignore list chrome and -fast variants', async () => {
  const calls: string[][] = [];
  const output = [
    'Available models',
    '',
    'gpt-6-sol-medium - GPT-6 Sol Medium',
    'gpt-6.1-sol-medium - GPT-6.1 Sol Medium',
    'gpt-6.2-sol-medium - GPT-6.2 Sol Medium',
    'gpt-6.2-sol-medium-fast - GPT-6.2 Sol Medium Fast',
    'glm-5p3-high - GLM 5.3 High',
    'Tip: use --model <id> (or /model <id> in interactive mode) to switch.',
  ].join('\n');
  assert.deepEqual(await resolveModel(parseModel('cursor/gpt-*-sol-medium')!, 'ORCH_REVIEW_FALLBACK_MODEL', list(output, calls)), {
    providerID: 'cursor', id: 'gpt-6.2-sol-medium',
  });
  assert.deepEqual(calls, [['cursor-agent', '--list-models']]);
  // An undotted Cursor version never matches a pattern.
  await assert.rejects(resolveModel(parseModel('cursor/glm-*')!, 'ORCH_MERGE_MODELS', list(output)), /ORCH_MERGE_MODELS/);
});

test('an exact model ID reads no list and launches unchanged', async () => {
  const fail: RunModelList = async () => { throw new Error('must not list'); };
  for (const value of ['openai/gpt-6.10-sol#medium', 'cursor/claude-opus-5-6-high', 'anthropic/opus#high']) {
    const model = parseModel(value)!;
    assert.deepEqual(await resolveModel(model, 'EXACT', fail), model);
  }
});

test('unreadable lists and no matches error naming the variable', async () => {
  const down: RunModelList = async () => { throw new Error('cli down'); };
  await assert.rejects(resolveModel(parseModel('openai/gpt-*-sol')!, 'ORCH_REVIEW_GPT_MODEL', down), /ORCH_REVIEW_GPT_MODEL.*cli down/);
  await assert.rejects(resolveModel(parseModel('cursor/gpt-*-sol-medium')!, 'ORCH_REVIEW_FALLBACK_MODEL', down), /ORCH_REVIEW_FALLBACK_MODEL.*cli down/);
  await assert.rejects(resolveModel(parseModel('openai/gpt-*-sol')!, '--model', list('openai/gpt-6-fast')), /--model.*no model matches/);
  await assert.rejects(resolveModel(parseModel('cursor/gpt-*-sol-medium')!, 'ORCH_REVIEW_THIRD_MODEL', list('gpt-6.2-sol-high - GPT 6.2 High')), /ORCH_REVIEW_THIRD_MODEL.*no model matches/);
});

test('catalog reads pass a bounded timeout and timeout errors become unreadable-list errors naming the variable', async () => {
  const calls: any[][] = [];
  const run: RunModelList = async (file, args, cwd, input, timeoutMs) => {
    calls.push([file, args, cwd, input, timeoutMs]);
    return 'openai/gpt-6.1-sol';
  };
  await resolveModel(parseModel('openai/gpt-*-sol')!, 'ORCH_REVIEW_GPT_MODEL', run);
  assert.equal(calls[0][4], MODEL_LIST_TIMEOUT_MS);
  const timeout: RunModelList = async () => { throw new Error('Command timed out after 30000 ms: opencode2 models'); };
  await assert.rejects(resolveModel(parseModel('openai/gpt-*-sol')!, 'ORCH_REVIEW_GPT_MODEL', timeout), /ORCH_REVIEW_GPT_MODEL: cannot read opencode2 models: Command timed out/);
  const cursorTimeout: RunModelList = async () => { throw new Error('Command timed out after 30000 ms: cursor-agent --list-models'); };
  await assert.rejects(resolveModel(parseModel('cursor/gpt-*-sol-medium')!, 'ORCH_REVIEW_FALLBACK_MODEL', cursorTimeout), /ORCH_REVIEW_FALLBACK_MODEL: cannot read cursor-agent --list-models: Command timed out/);
});

test('resolveModel works directly with runCommand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-model-list-'));
  const oldPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'opencode2'), '#!/bin/sh\necho openai/gpt-6.1-sol\n');
    chmodSync(join(dir, 'opencode2'), 0o755);
    process.env.PATH = `${dir}:${oldPath ?? ''}`;
    assert.deepEqual(await resolveModel(parseModel('openai/gpt-*-sol')!, 'ORCH_REVIEW_GPT_MODEL', runCommand, process.cwd()), {
      providerID: 'openai', id: 'gpt-6.1-sol',
    });
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cursor merge patterns are refused naming ORCH_MERGE_MODELS', () => {
  assert.throws(() => mergeModels({ ORCH_MERGE_MODELS: 'openai/gpt-*-luna#medium,cursor/gpt-*-sol-medium' }), /ORCH_MERGE_MODELS.*cursor\/ merge patterns are refused/);
  assert.doesNotThrow(() => mergeModels({ ORCH_MERGE_MODELS: 'openai/gpt-*-luna#medium' }));
});

test('anthropic and cursor/claude- patterns are refused naming the variable', () => {
  for (const [value, name] of [
    ['anthropic/claude-opus-*-high', 'ORCH_REVIEW_GPT_MODEL'],
    ['anthropic/opus*', 'ORCH_WORKER_MODEL'],
    ['cursor/claude-opus-*-high', 'ORCH_WORKER_FALLBACK_MODEL'],
    ['cursor/claude-*', 'ORCH_MERGE_MODELS'],
  ]) {
    const model = parseModel(value)!;
    assert.throws(() => validateModelForm(model, name), new RegExp(name));
    assert.throws(() => envModel({ [name]: value }, name), new RegExp(name));
  }
  assert.doesNotThrow(() => envModel({ ORCH_WORKER_MODEL: 'openai/gpt-*-sol#medium' }, 'ORCH_WORKER_MODEL'));
  assert.doesNotThrow(() => envModel({ ORCH_WORKER_MODEL: 'anthropic/opus#high' }, 'ORCH_WORKER_MODEL'));
  assert.doesNotThrow(() => envModel({ ORCH_WORKER_MODEL: 'cursor/claude-opus-5-6-high' }, 'ORCH_WORKER_MODEL'));
  for (const value of ['openai/gpt-6#*', 'openai*/gpt-6', 'openai/gpt-6-*-sol*']) {
    assert.throws(() => validateModelForm(parseModel(value)!, 'ORCH_REVIEW_GPT_MODEL'), /ORCH_REVIEW_GPT_MODEL/);
  }
});
