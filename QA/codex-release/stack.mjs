import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, readdir, readlink, stat, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = fileURLToPath(import.meta.url);
const dir = '/tmp/QA-target-server-' + process.getuid() + '-8995';
const state = join(dir, 'owner.json');
export const base = 'http://127.0.0.1:8995';

async function owner() {
  const info = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return null;
  assert.ok(info.isDirectory());
  assert.equal(info.uid, process.getuid());
  assert.equal(info.mode & 0o077, 0);
  const data = JSON.parse(await readFile(state, 'utf8'));
  assert.equal(data.root, root);
  assert.ok(Number.isInteger(data.pid) && data.pid > 1 && data.id);
  return data;
}

async function alive(data) {
  try {
    const env = await readFile('/proc/' + data.pid + '/environ', 'utf8');
    return env.split('\0').includes('QA_SERVER_ID=' + data.id);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

async function ownsListener(data) {
  if (!await alive(data)) return false;
  const rows = (await readFile('/proc/net/tcp', 'utf8')).split('\n');
  const socket = rows.map(row => row.trim().split(/\s+/))
    .find(fields => fields[1] === '0100007F:' + (8995).toString(16).toUpperCase() && fields[3] === '0A');
  if (!socket) return false;
  const fd = '/proc/' + data.pid + '/fd';
  for (const name of await readdir(fd)) {
    if (await readlink(join(fd, name)).catch(() => '') === 'socket:[' + socket[9] + ']') return true;
  }
  return false;
}

async function mainBranch() {
  let git = join(root, '.git');
  if ((await stat(git)).isFile()) {
    const { resolve } = await import('node:path');
    git = resolve(root, (await readFile(git, 'utf8')).trim().replace(/^gitdir: /, ''));
  }
  assert.equal((await readFile(join(git, 'HEAD'), 'utf8')).trim(), 'ref: refs/heads/main');
}

export async function probe() {
  await mainBranch();
  const data = await owner();
  assert.ok(data && await ownsListener(data));
  const health = await fetch(base + '/health', { redirect: 'error', signal: AbortSignal.timeout(2000) });
  assert.equal(health.status, 200);
  await health.body?.cancel();
  return data;
}

async function stop() {
  const data = await owner();
  if (!data) return;
  if (await alive(data)) {
    process.kill(data.pid, 'SIGTERM');
    for (let i = 0; i < 100 && await alive(data); i++) await delay(100);
    assert.ok(!await alive(data));
  }
  await rm(dir, { recursive: true });
}

async function start() {
  await mainBranch();
  const existing = await owner();
  if (existing && await alive(existing)) {
    try { return await probe(); } catch { /* Replace only the tracked fixture below. */ }
  }
  if (existing) await stop();
  await mkdir(dir, { mode: 0o700 });
  const id = randomUUID();
  // The server seeds a fixed administrator in the disposable database.
  const email = 'admin@admin.com';
  const password = randomUUID() + 'Aa1!';
  const child = spawn(process.execPath, [join(root, 'server.mjs')], {
    cwd: dir, detached: true, stdio: 'ignore',
    env: {
      PATH: process.env.PATH, HOME: dir, TARGET_HOME: join(dir, 'target'),
      AWB_HOME: join(dir, 'awb'), TARGET_SERVER_DB: join(dir, 'qa.sqlite'),
      HOST: '127.0.0.1', PORT: '8995', TARGET_SERVER_HOST: '127.0.0.1',
      TARGET_SERVER_PORT: '8995', QA_SERVER_ID: id,
      TARGET_SEED_ADMIN_PASSWORD: password,
      TARGET_SERVER_MAIL_MODE: 'file', TARGET_SERVER_MAIL_DIR: join(dir, 'mail')
    }
  });
  child.unref();
  try {
    await writeFile(state, JSON.stringify({ root, id, pid: child.pid, email, password }), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
  try {
    for (let i = 0; i < 120; i++) {
      await delay(125);
      if (child.exitCode !== null) break;
      if (await ownsListener({ id, pid: child.pid })) return await probe();
    }
    throw new Error('Startup failed');
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] === script) {
  try {
    const action = process.argv[2];
    assert.ok(['start', 'stop', 'probe'].includes(action));
    await ({ start, stop, probe })[action]();
    console.log('QA server 8995 ' + action + ' passed');
  } catch {
    console.error('QA server 8995 failed. Check main branch, fixture ownership and readiness.');
    process.exitCode = 1;
  }
}
