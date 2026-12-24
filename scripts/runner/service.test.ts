import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, probeOpenCodeService } from './runtime.ts';
import type { Run } from './runtime.ts';

function stateDir(service: any) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-service-'));
  mkdirSync(join(dir, 'opencode'), { recursive: true });
  writeFileSync(join(dir, 'opencode', 'service.json'), JSON.stringify(service));
  return dir;
}
async function withHttpServer(handler: (req: any, res: any) => void, fn: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try { await fn(`http://127.0.0.1:${port}`); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
function serviceRunner(env: Record<string, string | undefined>, run: Run) {
  const runner = new Runner('/repo', env, run);
  let clock = 0;
  runner.now = () => clock;
  runner.wait = async ms => { clock += ms; };
  return { runner, clock: () => clock };
}

test('probeOpenCodeService checks the registered service directly with its password', async () => {
  let auth = '';
  await withHttpServer((req, res) => {
    auth = req.headers.authorization ?? '';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: '2.6.7', pid: 4242, urls: [], paths: { tmp: '/tmp' } }));
  }, async url => {
    const dir = stateDir({ url, pid: 4242, version: '2.6.7', password: 'secret' });
    try {
      assert.equal(await probeOpenCodeService({ XDG_STATE_HOME: dir }), true);
      assert.equal(auth, `Basic ${Buffer.from('opencode:secret').toString('base64')}`);
      writeFileSync(join(dir, 'opencode', 'service.json'), JSON.stringify({ url, pid: 9999, version: '2.6.7', password: 'secret' }));
      assert.equal(await probeOpenCodeService({ XDG_STATE_HOME: dir }), false);
      writeFileSync(join(dir, 'opencode', 'service.json'), JSON.stringify({ url, pid: 4242, version: '2.6.8', password: 'secret' }));
      assert.equal(await probeOpenCodeService({ XDG_STATE_HOME: dir }), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
test('probeOpenCodeService returns false without a registration or when the request hangs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-service-'));
  try { assert.equal(await probeOpenCodeService({ XDG_STATE_HOME: dir }), false); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  await withHttpServer(() => {}, async url => {
    const dir2 = stateDir({ url, pid: 4242, version: '2.6.7', password: 'secret' });
    try { assert.equal(await probeOpenCodeService({ XDG_STATE_HOME: dir2 }, 50), false); }
    finally { rmSync(dir2, { recursive: true, force: true }); }
  });
});
test('ensureService leaves a healthy service alone', async () => {
  const calls: string[] = [];
  const { runner } = serviceRunner({}, async (file, args) => { calls.push(`${file} ${args.join(' ')}`); return ''; });
  runner.probeService = async () => true;
  await runner.ensureService();
  assert.deepEqual(calls, []);
});
test('ensureService waits up to 60s for a slow service without restarting it', async () => {
  const calls: string[] = [];
  const { runner, clock } = serviceRunner({}, async (file, args) => { calls.push(`${file} ${args.join(' ')}`); return ''; });
  runner.probeService = async () => clock() >= 30_000;
  await runner.ensureService();
  assert.ok(clock() >= 30_000 && clock() < 60_000);
  assert.deepEqual(calls, []);
});
test('ensureService restarts opencode2-service once when unresponsive and continues', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-service-'));
  try {
    const calls: string[] = [];
    let restarted = false;
    const { runner, clock } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      if (file === 'systemctl' && args.includes('restart')) { restarted = true; return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.probeService = async () => restarted;
    await runner.ensureService();
    assert.deepEqual(calls, ['systemctl --user restart opencode2-service']);
    assert.ok(clock() >= 60_000);
    await runner.ensureService();
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService stops the registered port owner outside the unit before restarting', async () => {
  const dir = stateDir({ url: 'http://127.0.0.1:49374', pid: 4242, version: '2.6.7', password: 'secret' });
  try {
    const events: string[] = [];
    let killed = false, restarted = false;
    const { runner } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      events.push(`${file} ${args.join(' ')}`);
      if (file === 'systemctl' && args[1] === 'show') return '999\n';
      if (file === 'ss') return killed ? '' : 'LISTEN 0 512 127.0.0.1:49374 0.0.0.0:* users:(("opencode.exe",pid=4242,fd=9))\n';
      if (file === 'systemctl' && args.includes('restart')) { restarted = true; return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.kill = (pid, signal) => { events.push(`kill ${signal} ${pid}`); if (pid === 4242 && signal === 'SIGTERM') killed = true; };
    runner.probeService = async () => restarted;
    await runner.ensureService();
    assert.deepEqual(events.filter(e => e.startsWith('kill')), ['kill SIGTERM 4242']);
    assert.equal(events.filter(e => e.includes('systemctl --user restart opencode2-service')).length, 1);
    assert.ok(events.indexOf('kill SIGTERM 4242') < events.indexOf('systemctl --user restart opencode2-service'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService tolerates an outside process that exits before the signal', async () => {
  const dir = stateDir({ url: 'http://127.0.0.1:49374', pid: 4242, version: '2.6.7', password: 'secret' });
  try {
    let killed = false, restarted = false;
    const { runner } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      if (file === 'systemctl' && args[1] === 'show') return '999\n';
      if (file === 'ss') return killed ? '' : 'LISTEN 0 512 127.0.0.1:49374 0.0.0.0:* users:(("opencode.exe",pid=4242,fd=9))\n';
      if (file === 'systemctl' && args.includes('restart')) { restarted = true; return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.kill = () => { killed = true; throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
    runner.probeService = async () => restarted;
    await runner.ensureService();
    assert.equal(restarted, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService never kills a registered PID that does not own the port', async () => {
  const dir = stateDir({ url: 'http://127.0.0.1:49374', pid: 4242, version: '2.6.7', password: 'secret' });
  try {
    let restarted = false;
    const kills: string[] = [];
    const { runner } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      if (file === 'systemctl' && args[1] === 'show') return '999\n';
      if (file === 'ss') return 'LISTEN 0 512 127.0.0.1:49374 0.0.0.0:* users:(("opencode.exe",pid=7777,fd=9))\n';
      if (file === 'systemctl' && args.includes('restart')) { restarted = true; return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.kill = (pid, signal) => { kills.push(`${signal} ${pid}`); };
    runner.probeService = async () => restarted;
    await runner.ensureService();
    assert.deepEqual(kills, []);
    assert.equal(restarted, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService restarts the unit without killing its own MainPID', async () => {
  const dir = stateDir({ url: 'http://127.0.0.1:49374', pid: 4242, version: '2.6.7', password: 'secret' });
  try {
    let restarted = false;
    const kills: string[] = [];
    const { runner } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      if (file === 'systemctl' && args[1] === 'show') return '4242\n';
      if (file === 'systemctl' && args.includes('restart')) { restarted = true; return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.kill = (pid, signal) => { kills.push(`${signal} ${pid}`); };
    runner.probeService = async () => restarted;
    await runner.ensureService();
    assert.deepEqual(kills, []);
    assert.equal(restarted, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService fails naming opencode2-service when it never answers after one restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-service-'));
  try {
    const restarts: string[] = [];
    const { runner, clock } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      if (file === 'systemctl' && args.includes('restart')) { restarts.push(args.join(' ')); return ''; }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.probeService = async () => false;
    await assert.rejects(() => runner.ensureService(), /opencode2-service.*did not answer/);
    assert.equal(restarts.length, 1);
    assert.ok(clock() >= 120_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('ensureService names opencode2-service when the restart command fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-service-'));
  try {
    const { runner } = serviceRunner({ XDG_STATE_HOME: dir }, async (file, args) => {
      if (file === 'systemctl' && args.includes('restart')) throw new Error('unit missing');
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    });
    runner.probeService = async () => false;
    await assert.rejects(() => runner.ensureService(), /opencode2-service.*unit missing/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
