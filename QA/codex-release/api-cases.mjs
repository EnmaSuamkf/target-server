import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { base, probe } from './stack.mjs';

const name = 'QA-' + randomUUID();
const results = { planned: 3, executed: 0, passed: 0, failed: 0, cases: [] };
let cookie, chosen, workflowId;

async function request(path, body, token) {
  await probe();
  const headers = { 'content-type': 'application/json', origin: base };
  if (token) headers.authorization = 'Bearer ' + token;
  else if (cookie) headers.cookie = cookie;
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) {
    console.error(body === undefined ? 'GET' : 'POST', path.split('?')[0], response.status);
    throw new Error('QA request failed');
  }
  if (path === '/api/auth/login') cookie = response.headers.get('set-cookie')?.split(';')[0];
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function login() {
  const { email, password } = await probe();
  await request('/api/auth/login', { email, password });
  assert.ok(cookie);
  const list = await request('/api/workflows');
  assert.ok(Array.isArray(list.workflows ?? list));
}

async function dispatch() {
  assert.ok(cookie);
  async function register(suffix) {
    const id = name + suffix;
    const result = await request('/api/sync/register', {
      instance_id: id, name: id,
      capabilities: {
        commands: ['workflow.create', 'workflow.set_context', 'step.add'],
        runners: [{ id: 'codex', installed: true }],
        step_kinds: ['task', 'standalone']
      }
    });
    assert.ok(result.client_id && result.client_token);
    return { id: result.client_id, token: result.client_token, instance: id };
  }
  chosen = await register('-chosen');
  const other = await register('-other');
  assert.notEqual(chosen.id, other.id);
  const context = name + '-context';
  const created = await request('/api/sync/remote-workflows', {
    client_id: chosen.id, name, agent: 'codex', conversation_context: context,
    steps: [
      { kind: 'task', description: name + '-main', use_subagent: false },
      { kind: 'standalone', standalone_runner: 'codex', description: name + '-standalone', use_subagent: false }
    ]
  });
  const remote = created.remote_workflow;
  assert.ok(remote.id);
  assert.equal(remote.agent, 'codex');
  assert.ok(created.command?.id);
  async function commands(client) {
    const result = await request('/api/sync/commands?client_id=' + encodeURIComponent(client.id), undefined, client.token);
    assert.ok(Array.isArray(result.commands));
    // Both clients are new and have no other queued work.
    return result.commands;
  }
  const selected = [];
  // The server releases each successor only after the previous command is acknowledged.
  for (const type of ['workflow.create', 'workflow.set_context', 'step.add', 'step.add']) {
    assert.equal((await commands(other)).length, 0);
    const pending = await commands(chosen);
    assert.equal(pending.length, 1);
    const [command] = pending;
    assert.equal(command.remote_id, remote.id);
    assert.equal(command.type, type);
    assert.ok(command.id);
    await request('/api/sync/commands/' + encodeURIComponent(command.id) + '/ack',
      { status: 'applied' }, chosen.token);
    selected.push(command);
  }
  assert.equal((await commands(other)).length, 0);
  assert.equal((await commands(chosen)).length, 0);
  const create = selected.find(command => command.type === 'workflow.create');
  assert.equal(create.id, created.command.id);
  assert.equal(create.payload.agent, 'codex');
  const setContext = selected.find(command => command.type === 'workflow.set_context');
  assert.equal(setContext.payload.conversation_context, context);
  const steps = selected.filter(command => command.type === 'step.add').map(command => command.payload);
  assert.ok(steps.some(step => step.description === name + '-main'));
  const standalone = steps.find(step => step.description === name + '-standalone');
  assert.equal(standalone.standalone_runner, 'codex');
  workflowId = name + '-local';
}

async function usage() {
  assert.ok(workflowId);
  const main = name + '-main';
  const standalone = name + '-standalone';
  let seq = 0;
  async function ingest(kind, data, sessionId) {
    const event = {
      id: randomUUID(), seq: ++seq, workflow_id: workflowId,
      kind, session_id: sessionId, created_at: new Date().toISOString(), data
    };
    const result = await request('/ingest', {
      instance_id: chosen.instance, events: [event]
    });
    assert.equal(result.rejected?.length ?? 0, 0, 'QA event rejected');
    assert.ok(result.accepted?.includes(event.id), 'QA event was not acknowledged');
  }
  await ingest('workflow.created', { name, agent: 'codex' });
  for (const input of [100, 150, 150]) {
    await ingest('usage.snapshot', {
      agent: 'codex', input_tokens: input, output_tokens: 12, context_tokens: 80, context_window: 400
    }, main);
    await ingest('usage.snapshot', {
      agent: 'codex', standalone: true,
      step_id: name + '-step', input_tokens: 30, output_tokens: 4
    }, standalone);
  }
  const list = await request('/api/workflows?agent=codex');
  const rows = list.workflows ?? list;
  assert.ok(rows.some(row => row.workflowId === workflowId));
  assert.ok(rows.every(row => row.agent === 'codex'));
  const detail = await request('/api/workflows/' + encodeURIComponent(workflowId));
  const data = detail.usage;
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].sessionId, main);
  assert.equal(data.sessions[0].contextTokens, 80);
  assert.equal(data.sessions[0].contextWindow, 400);
  assert.equal(data.standaloneSessions.length, 1);
  assert.equal(data.standaloneSessions[0].sessionId, standalone);
  assert.equal(data.standaloneSessions[0].stepId, name + '-step');
  assert.equal(data.inputTokens, 180);
  assert.equal(data.outputTokens, 16);
}

for (const [id, run] of Object.entries({ C1: login, C2: dispatch, C3: usage })) {
  results.executed++;
  try {
    await run();
    results.passed++;
    results.cases.push({ id, passed: true });
  } catch {
    results.failed++;
    results.cases.push({ id, passed: false });
    console.error(id + ' failed');
  }
}
await writeFile(new URL('api-results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n');
console.log('QA planned %d, executed %d, passed %d, failed %d',
  results.planned, results.executed, results.passed, results.failed);
if (results.failed) process.exitCode = 1;
