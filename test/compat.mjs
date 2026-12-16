import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const target = process.argv[2]
  ? pathToFileURL(process.argv[2]).href
  : new URL('../lib/index.js', import.meta.url).href;
const mod = await import(target);

const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function makeAgent({ id = 'session-test', provider = 'deepseek-account', model = 'deepseek-flash', reasoningEffort } = {}) {
  let state = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
  const selected = [];
  return {
    id,
    session: { id },
    selected,
    model: {
      current: () => ({ ...state }),
      select: (selection) => {
        selected.push({ ...selection });
        state = { ...selection };
      },
    },
    setCurrent(selection) { state = { ...selection }; },
  };
}

function message(text, source = { kind: 'user', rpcId: 'rpc-test' }) {
  return { id: 'msg-test', role: 'user', content: [{ type: 'text', text }], source };
}

function makeHarness({ agents = [], config = {}, resolveModelInfo } = {}) {
  const handlers = new Map();
  const logs = [];
  const routes = new Map();
  const calls = [];
  const llm = {
    resolveModelInfo: resolveModelInfo ?? (async (provider, model) => {
      calls.push([provider, model]);
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
      };
    }),
  };
  const services = new Map([
    ['llm', llm],
    ['agents', { list: () => agents }],
  ]);
  const ctx = {
    logger: { info: (value) => logs.push(String(value)) },
    get: (name) => services.get(name),
    reflect: { get: (name) => services.get(name) },
    inject: (_deps, callback) => callback(ctx),
    effect: (fn) => fn(),
    on: (name, handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => {};
      },
    },
  };
  const cfg = { enabled: true, autoEffort: true, defaultEffort: 'auto', ...config };
  mod.apply(ctx, cfg);
  const emit = (name, ...args) => {
    for (const handler of handlers.get(name) ?? []) handler(...args);
  };
  return { ctx, cfg, emit, handlers, logs, routes, calls };
}

let passed = 0;
async function test(name, body) {
  try {
    await body();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`FAIL - ${name}`);
    throw error;
  }
}

// The replacement path must not leave any request-time listener behind.
await test('registers claim-time selection and no deprecated request/pre-step listeners', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent] });
  assert.equal(h.handlers.has('agent/request'), false);
  assert.equal(h.handlers.has('agent/pre-step'), false);
  assert.equal(h.handlers.has('agent/inbox/claimed'), true);
  assert.equal(h.handlers.has('agent/created'), true);
  assert.equal(h.handlers.has('session/event'), true);
  await flush();
  assert.deepEqual(h.calls[0], ['deepseek-account', 'deepseek-flash']);
});

await test('claim listener selects high synchronously before the loop captures the step', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent] });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  const preparedSelection = agent.model.current();
  assert.equal(agent.selected.length, 1);
  assert.deepEqual(agent.selected[0], { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' });
  assert.deepEqual(preparedSelection, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' });
  assert.equal(h.handlers.has('agent/request'), false);
});

await test('next claimed prompt gets its own semantic effort without changing provider/model', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent] });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  h.emit('agent/inbox/claimed', { agent, message: message('翻译这段文字'), turn: 2 });
  assert.equal(agent.selected.length, 2);
  assert.deepEqual(agent.selected[1], { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });
});

await test('autoEffort=false leaves the user selection untouched', async () => {
  const agent = makeAgent({ reasoningEffort: 'low' });
  const h = makeHarness({ agents: [agent], config: { autoEffort: false } });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  assert.equal(agent.selected.length, 0);
});

await test('enabled=false leaves the user selection untouched', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent], config: { enabled: false } });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  assert.equal(agent.selected.length, 0);
});

await test('models without reasoning metadata are skipped', async () => {
  const agent = makeAgent({ model: 'plain-model' });
  const h = makeHarness({
    agents: [agent],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
  });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  assert.equal(agent.selected.length, 0);
});

await test('unknown capability is skipped (never guesses) and works after prefetch resolves', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const agent = makeAgent();
  const h = makeHarness({
    agents: [agent],
    resolveModelInfo: async (provider, model) => {
      await gate;
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } };
    },
  });
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  assert.equal(agent.selected.length, 0, 'must not guess an unvalidated effort');
  release();
  await flush(12);
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 2 });
  assert.equal(agent.selected.length, 1);
  assert.equal(agent.selected[0].reasoningEffort, 'high');
});

await test('unsupported medium maps to a supported effort', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent], config: { defaultEffort: 'medium' } });
  await flush();
  h.emit('agent/inbox/claimed', { agent, message: message('普通任务'), turn: 1 });
  assert.equal(agent.selected.length, 1);
  assert.equal(agent.selected[0].reasoningEffort, 'high');
});

await test('model selection event pre-fetches the new route', async () => {
  const agent = makeAgent();
  const h = makeHarness({ agents: [agent] });
  await flush();
  h.emit('session/event', agent.session, { type: 'model/selection', data: { provider: 'other-provider', model: 'other-model' } });
  await flush();
  assert.ok(h.calls.some(([provider, model]) => provider === 'other-provider' && model === 'other-model'));
  agent.setCurrent({ provider: 'other-provider', model: 'other-model' });
  h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 });
  assert.deepEqual(agent.selected.at(-1), { provider: 'other-provider', model: 'other-model', reasoningEffort: 'high' });
});

await test('a select() failure is logged and does not escape the claim dispatch', async () => {
  const agent = makeAgent();
  agent.model.select = () => { throw new Error('selection unavailable'); };
  const h = makeHarness({ agents: [agent] });
  await flush();
  assert.doesNotThrow(() => h.emit('agent/inbox/claimed', { agent, message: message('请排查这个报错的根因'), turn: 1 }));
  assert.ok(h.logs.some((line) => line.includes('设置思考强度失败')));
});

console.log(`\n${passed} compatibility tests passed`);
