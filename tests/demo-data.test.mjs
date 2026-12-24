// Tests for demo data helpers and model catalog (src/lib/demo-data.ts, src/lib/types.ts).
// The sources are TypeScript, so we load them with Node's built-in type stripping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { register } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));

// demo-data.ts uses extensionless relative imports (e.g. './types'), which
// Node's ESM loader cannot resolve on its own. Register the project's
// existing resolve hook before importing the TypeScript sources.
register('./ts-extension-hook.mjs', import.meta.url);

const demoData = pathToFileURL(path.join(here, '..', 'src', 'lib', 'demo-data.ts')).href;
const types = pathToFileURL(path.join(here, '..', 'src', 'lib', 'types.ts')).href;

const demo = await import(demoData);
const { MODELS } = await import(types);

// ---- demo data lookups ----

test('getDemoChat finds chats by id and returns undefined for unknown ids', () => {
  const chat = demo.getDemoChat('chat-1');
  assert.ok(chat);
  assert.equal(chat.id, 'chat-1');
  assert.ok(chat.messages.length > 0);
  assert.equal(demo.getDemoChat('no-such-chat'), undefined);
});

test('getDemoAgent finds agents by id and returns undefined for unknown ids', () => {
  const agent = demo.getDemoAgent('agent-coder');
  assert.ok(agent);
  assert.equal(agent.name, 'Coder');
  assert.equal(demo.getDemoAgent('no-such-agent'), undefined);
});

test('exactly one demo agent is marked as default', () => {
  const defaults = demo.DEMO_AGENTS.filter((a) => a.isDefault);
  assert.equal(defaults.length, 1);
});

test('getDemoSubtasks filters subtasks by chat id', () => {
  const chat1 = demo.getDemoSubtasks('chat-1');
  const chat2 = demo.getDemoSubtasks('chat-2');
  assert.ok(chat1.length > 0);
  assert.ok(chat2.length > 0);
  for (const task of chat1) assert.equal(task.chatId, 'chat-1');
  for (const task of chat2) assert.equal(task.chatId, 'chat-2');
  assert.deepEqual(demo.getDemoSubtasks('chat-999'), []);
});

test('getDemoFolder finds folders and returns undefined for unknown ids', () => {
  assert.ok(demo.getDemoFolder('folder-projects'));
  assert.equal(demo.getDemoFolder('no-such-folder'), undefined);
});

// ---- demo data integrity ----

test('every demo chat references a known agent', () => {
  for (const chat of demo.DEMO_CHATS) {
    if (chat.agentId) {
      assert.ok(
        demo.getDemoAgent(chat.agentId),
        `chat ${chat.id} references unknown agent ${chat.agentId}`
      );
    }
  }
});

test('every demo subtask references a known chat and message', () => {
  for (const task of demo.DEMO_SUBTASKS) {
    const chat = demo.getDemoChat(task.chatId);
    assert.ok(chat, `subtask ${task.id} references unknown chat ${task.chatId}`);
    assert.ok(
      chat.messages.some((m) => m.id === task.parentMessageId),
      `subtask ${task.id} references unknown message ${task.parentMessageId}`
    );
  }
});

test('completed demo subtasks have a completedAt timestamp', () => {
  for (const task of demo.DEMO_SUBTASKS) {
    if (task.status === 'completed') {
      assert.ok(typeof task.completedAt === 'number', `subtask ${task.id} completed without completedAt`);
    }
  }
});

test('demo security scan lists the same vulnerabilities as the vulnerability table', () => {
  const scan = demo.getSecurityScan();
  assert.equal(scan.vulnerabilities.length, demo.DEMO_SECURITY_VULNERABILITIES.length);
  assert.equal(scan.vulnerabilities.length, 10);
  const severities = new Set(scan.vulnerabilities.map((v) => v.severity));
  assert.ok(severities.has('critical'));
  assert.ok(severities.has('high'));
});

// ---- model catalog (src/lib/types.ts) ----

test('MODELS catalog covers all providers with consistent provider fields', () => {
  assert.deepEqual(Object.keys(MODELS).sort(), ['anthropic', 'minimax', 'openai']);
  for (const [provider, models] of Object.entries(MODELS)) {
    assert.ok(models.length > 0, `${provider} has no models`);
    for (const model of models) {
      assert.equal(model.provider, provider);
      assert.ok(model.contextWindow > 0);
      assert.ok(model.maxTokens > 0);
    }
  }
});

test('model ids are unique across the catalog', () => {
  const ids = Object.values(MODELS).flat().map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
});
