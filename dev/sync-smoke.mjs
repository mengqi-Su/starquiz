// 云端同步的离线回归：不打数据库、不要凭据，跑的是线上那两条路由。
//
// 分两层，各查各的：
//   A. functions/database.ts —— 用假 supabase 客户端验「查询拼得对不对、出站请求被钉在哪」，
//      这是 SDK 用法与凭据外泄的边界；
//   B. functions/handler.ts 的 /sync/* —— 用内存版 store 验业务语义：
//      新版本号建、旧版本号顶不进去、冲突回 409、超限的快照根本不落库。
//
// 运行：node dev/sync-smoke.mjs
import assert from 'node:assert/strict';

// 函数按 Deno 运行时写；本机用 node 的类型剥离跑同一段代码，只需要一个 env 读取垫片。
globalThis.Deno = { env: { get: (name) => process.env[name] ?? '' } };

process.env.SUPABASE_URL = 'https://db.internal.example';
process.env.SUPABASE_ANON_KEY = 'anon-key-abc';

const { createStore } = await import('../functions/database.ts');
const { handler } = await import('../functions/handler.ts');

const TENANT = '0f1e2d3c-4b5a-6978-8a9b-cd1e2f304152';
const CODE = 'k7qm3xrt9vbn2p5d8wcf';
const TABLE = 'sync_workspaces';
const env = (name) => process.env[name];

console.log('starquiz sync checks (no database, no credentials)');

/* ================= A. 数据层 ================= */

/**
 * 假 supabase 客户端：记下每次链式调用（表名、列、条件、写进去的行），await 时返回预设结果。
 * reply 用 getter 每次现取，好让一个客户端能按调用顺序演多步不同的返回。
 */
function fakeCreateClient(reply, calls, seen) {
  return (url, key, options) => {
    seen.url = url;
    seen.key = key;
    seen.options = options;
    return {
      from: (table) => {
        const record = { table };
        calls.push(record);
        const api = {
          select: (cols) => { record.select = cols; return api; },
          insert: (row) => { record.insert = row; return api; },
          update: (row) => { record.update = row; return api; },
          eq: (column, value) => { (record.filters ||= []).push([column, value]); return api; },
          limit: (n) => { record.limit = n; return api; },
          then: (resolve, reject) => Promise.resolve(typeof reply === 'function' ? reply(record) : reply).then(resolve, reject),
        };
        return api;
      },
    };
  };
}

const goodRequest = () => new Request('https://starquiz.qoder.zone/functions/v1/app/sync/pull', {
  headers: { 'x-instance-id': TENANT },
});

// 前提不齐就一个都别建：缺实例号、实例号不像 UUID、缺凭据、URL 多带路径，统统不给 store。
for (const [label, request, environment] of [
  ['没有 x-instance-id', new Request('https://x/y'), env],
  ['实例号不像 UUID', new Request('https://x/y', { headers: { 'x-instance-id': 'not-a-uuid' } }), env],
  ['没有 SUPABASE_URL', goodRequest(), (name) => (name === 'SUPABASE_URL' ? '' : 'anon-key-abc')],
  ['没有 anon key', goodRequest(), (name) => (name === 'SUPABASE_ANON_KEY' ? '' : 'https://db.internal.example')],
  ['URL 多带路径', goodRequest(), (name) => (name === 'SUPABASE_URL' ? 'https://db.internal.example/other' : 'anon-key-abc')],
  ['URL 里塞了凭据', goodRequest(), (name) => (name === 'SUPABASE_URL' ? 'https://u:p@db.internal.example' : 'anon-key-abc')],
]) {
  assert.equal(createStore(request, fakeCreateClient({ data: [], error: null }, [], {}), environment), null, label);
}
console.log('  ok  数据层：运行时前提不齐时不建客户端，直接判定为不可用');

const calls = [];
const seen = {};
const store = createStore(
  goodRequest(),
  fakeCreateClient({ data: [{ rev: 7, payload: { sets: [] }, updated_at: '2026-11-19T00:00:00Z' }], error: null }, calls, seen),
  env,
);
assert.ok(store, '前提齐全时应当建出 store');
assert.equal(seen.url, 'https://db.internal.example', '客户端只认注入的数据库地址');
assert.equal(seen.key, 'anon-key-abc');
assert.equal(seen.options.auth.persistSession, false, '函数里不能开会话持久化');

const outbound = [];
let routed = null;
assert.ok(createStore(goodRequest(), (url, key, options) => {
  routed = options.global.fetch;
  return { from: () => ({ then: (resolve) => resolve({ data: [], error: null }) }) };
}, env, async (input) => {
  outbound.push(input instanceof Request ? input : new Request(input));
  return new Response('{}', { status: 200 });
}));

await routed(new Request('https://db.internal.example/rest/v1/sync_workspaces?select=rev'), {
  headers: { cookie: 'session=leak', 'x-qsites-origin': 'somewhere', 'x-instance-id': 'stale' },
});
assert.equal(outbound.length, 1);
assert.equal(outbound[0].headers.get('apikey'), 'anon-key-abc');
assert.equal(outbound[0].headers.get('authorization'), 'Bearer anon-key-abc');
assert.equal(outbound[0].headers.get('x-instance-id'), TENANT, '实例号必须换成这次请求带进来的那个');
assert.equal(outbound[0].headers.get('cookie'), null, 'cookie 不该顺路带进数据库');
assert.equal(outbound[0].headers.get('x-qsites-origin'), null);
console.log('  ok  数据层：出站请求带上 apikey 与本次实例号，cookie 一类的杂头清干净');

for (const bad of ['https://evil.example/rest/v1/x', 'https://db.internal.example/storage/v1/object', 'https://db.internal.example/admin']) {
  await assert.rejects(routed(new Request(bad)), '应当拦住 ' + bad);
}
console.log('  ok  数据层：换域名、换接口、非 REST 路径，三种出站都拒掉');

const row = await store.read(CODE);
assert.equal(calls[0].table, TABLE);
assert.equal(calls[0].select, 'rev,payload,updated_at');
assert.deepEqual(calls[0].filters, [['code', CODE]]);
assert.equal(calls[0].limit, 1, '读一份快照要带 limit');
assert.equal(row.rev, 7);
assert.deepEqual(row.payload.sets, []);

const writeCalls = [];
const insertStore = createStore(goodRequest(), fakeCreateClient({ data: null, error: null }, writeCalls, {}), env);
assert.equal(await insertStore.create(CODE, { sets: [] }), 'ok');
assert.equal(writeCalls[0].insert.rev, 1, '新建的快照版本号从 1 开始');
assert.equal(writeCalls[0].insert.code, CODE);
assert.ok(typeof writeCalls[0].insert.updated_at === 'string');

const clashStore = createStore(goodRequest(), fakeCreateClient({ data: null, error: { code: '23505' } }, [], {}), env);
assert.equal(await clashStore.create(CODE, {}), 'conflict', '主键撞车是「码已被占用」，不是数据库故障');

const brokenStore = createStore(goodRequest(), fakeCreateClient({ data: null, error: { code: 'P0001' } }, [], {}), env);
assert.equal(await brokenStore.create(CODE, {}), 'failed');
assert.equal(await brokenStore.replaceIfRev(CODE, 3, {}), 'failed');
assert.equal(await brokenStore.read(CODE), null, '数据库报错时读出来是「没有」，不是半条数据');
console.log('  ok  数据层：读写三种结果分得清——成功 / 版本或主键冲突 / 数据库没答上话');

const casCalls = [];
const casStore = createStore(goodRequest(), fakeCreateClient({ data: [{ rev: 4 }], error: null }, casCalls, {}), env);
assert.equal(await casStore.replaceIfRev(CODE, 3, { sets: [] }), 'ok');
assert.deepEqual(casCalls[0].filters, [['code', CODE], ['rev', 3]], 'CAS 必须把版本条件写在同一条更新里');
assert.equal(casCalls[0].update.rev, 4);
assert.equal(casCalls[0].select, 'rev', '要回读改到的行，才知道这次写到底成没成');

const lostStore = createStore(goodRequest(), fakeCreateClient({ data: [], error: null }, [], {}), env);
assert.equal(await lostStore.replaceIfRev(CODE, 3, {}), 'conflict', '没改到任何行就是版本对不上，不能说成功');
console.log('  ok  数据层：换版本时把 code+rev 一起当条件，并按改到的行数判定成败');

/* ================= B. 路由 ================= */

/** 内存版 store：把 CAS 的语义如实演出来，两台设备同时推就只有一台能推上。 */
function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async read(code) {
      const row = rows.get(code);
      return row ? { rev: row.rev, updatedAt: row.updatedAt, payload: row.payload } : null;
    },
    async create(code, payload) {
      if (rows.has(code)) return 'conflict';
      rows.set(code, { rev: 1, updatedAt: new Date().toISOString(), payload });
      return 'ok';
    },
    async replaceIfRev(code, baseRev, payload) {
      const row = rows.get(code);
      if (!row || row.rev !== baseRev) return 'conflict';
      row.rev = baseRev + 1;
      row.updatedAt = new Date().toISOString();
      row.payload = payload;
      return 'ok';
    },
  };
}

const base = 'https://starquiz-zfc3er164xi.qoder.zone/functions/v1/app';
const jsonType = {
  'Content-Type': 'application/json',
  Origin: 'https://starquiz-zfc3er164xi.qoder.zone',
  'Sec-Fetch-Site': 'same-origin',
  'X-Forwarded-For': '203.0.113.60',
};

async function call(store, path, body, headers = jsonType) {
  const res = await handler(new Request(`${base}${path}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), store ? { workspaces: store } : undefined);
  return { status: res.status, retryAfter: res.headers.get('Retry-After'), data: await res.json() };
}

const snapshot = (savedAt = Date.now()) => ({
  schemaVersion: 1,
  savedAt,
  sets: [{ id: 'custom-1', name: '导游业务', questions: [] }],
  history: [],
  subjects: [{ id: 'sub-1', name: '导游业务', createdAt: Date.now() }],
  materials: [],
  wrongBank: { version: 2, bySet: {} },
  planLinks: { schemaVersion: 1, links: {} },
  deleted: { sets: {}, subjects: {}, materials: {} },
  // 「清空练习记录」的时间戳：合并时它要能压住另一台设备还留着的老记录，所以必须落库
  recordsClearedAt: 1700000000000,
  // 服务端不该认识这个字段：白名单要把它挡在数据库门外
  smuggled: '不该落库的东西',
});

const noStore = await call(null, '/sync/pull', { code: CODE });
assert.equal(noStore.status, 503);
assert.equal(noStore.data.error.code, 'sync_unavailable', '数据库没配好要单独说，不能混进「服务暂时不可用」');

const fresh = memoryStore();
const pull0 = await call(fresh, '/sync/pull', { code: CODE });
assert.equal(pull0.status, 200);
assert.equal(pull0.data.found, false);
assert.equal(pull0.data.rev, 0, '码还没有数据时回 rev 0，客户端才敢直接建');

const push1 = await call(fresh, '/sync/push', { code: CODE, baseRev: 0, payload: snapshot() });
assert.equal(push1.status, 200);
assert.equal(push1.data.rev, 1);
assert.equal(fresh.rows.get(CODE).payload.smuggled, undefined, '白名单外的字段不落库');
assert.equal(fresh.rows.get(CODE).payload.sets.length, 1);

const stale = await call(fresh, '/sync/push', { code: CODE, baseRev: 0, payload: snapshot() });
assert.equal(stale.status, 409);
assert.equal(stale.data.error.code, 'sync_conflict');
assert.equal(stale.data.current.rev, 1, '冲突要告诉客户端云端现在是第几版，它才知道下一步是拉不是猜');
assert.equal(stale.data.current.payload, undefined, '冲突响应不附带快照，合并走 pull');

const push2 = await call(fresh, '/sync/push', { code: CODE, baseRev: 1, payload: snapshot() });
assert.equal(push2.status, 200);
assert.equal(push2.data.rev, 2);
const pullBack = await call(fresh, '/sync/pull', { code: CODE });
assert.equal(pullBack.data.rev, 2);
assert.equal(pullBack.data.payload.sets[0].name, '导游业务');
console.log('  ok  路由：新建、旧版本号顶不进去、按版本换新各得其所，冲突只报版本号');

// recordsClearedAt：认得下来的才留，认不下一律归 0（归 0 等于「没清过」，不会误删别人的记录）。
// 用独立的 store：这一段要连着推三次，不能把后面用例赖以断言的 rev 2 顶上去。
const clearedStore = memoryStore();
assert.equal(fresh.rows.get(CODE).payload.recordsClearedAt, 1700000000000, '清空记录的时间戳要落库');
const badCleared = await call(clearedStore, '/sync/push', {
  code: CODE,
  baseRev: 0,
  payload: { ...snapshot(), recordsClearedAt: '昨天' },
});
assert.equal(badCleared.status, 200);
assert.equal(clearedStore.rows.get(CODE).payload.recordsClearedAt, 0, '非数字的清空时间戳归 0，不写进快照');
const futureCleared = await call(clearedStore, '/sync/push', {
  code: CODE,
  baseRev: 1,
  payload: { ...snapshot(), recordsClearedAt: Date.now() + 999 * 86400000 },
});
assert.equal(futureCleared.status, 200);
assert.equal(clearedStore.rows.get(CODE).payload.recordsClearedAt, 0, '来自未来的清空时间戳同样不认');
console.log('  ok  recordsClearedAt：只认落在合理时间窗内的整数');

const badCode = await call(fresh, '/sync/pull', { code: 'short' });
assert.equal(badCode.status, 400);
assert.equal(badCode.data.error.code, 'invalid_code');
const badRev = await call(fresh, '/sync/push', { code: CODE, baseRev: -1, payload: snapshot() });
assert.equal(badRev.data.error.code, 'invalid_revision');
const badSnapshot = await call(fresh, '/sync/push', { code: CODE, baseRev: 2, payload: { schemaVersion: 1, savedAt: 123 } });
assert.equal(badSnapshot.data.error.code, 'bad_snapshot', 'savedAt 早得不可能是刚存的快照');
const tooMany = await call(fresh, '/sync/push', {
  code: CODE, baseRev: 2, payload: { ...snapshot(), sets: new Array(401).fill({ id: 'x', name: 'y' }) },
});
assert.equal(tooMany.status, 413);
assert.equal(tooMany.data.error.code, 'snapshot_too_large', '条数超限在门口就挡下，不进数据库');
assert.equal(fresh.rows.get(CODE).rev, 2, '被拒的推送不动云端已有的快照');

const notJson = await call(fresh, '/sync/pull', '{}', { ...jsonType, 'Content-Type': 'text/plain' });
assert.equal(notJson.status, 415);
const crossSite = await call(fresh, '/sync/pull', { code: CODE }, {
  ...jsonType, Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site',
});
assert.equal(crossSite.status, 403);
assert.equal(crossSite.data.error.code, 'cross_origin');
const wrongMethod = await handler(new Request(`${base}/sync/pull`, { method: 'GET', headers: jsonType }));
assert.equal(wrongMethod.status, 405);
console.log('  ok  路由：闸门照旧——非 JSON、跨站、GET 都进不来');

// 同步用自己的桶：狂拉快照不该把出题与判题的额度一起吃光（用例打在独立 IP 上，不污染别人）。
const spamIp = { ...jsonType, 'X-Forwarded-For': '203.0.113.61' };
let limited = null;
const spamStore = memoryStore();
for (let i = 0; i < 70; i++) {
  const attempt = await call(spamStore, '/sync/pull', { code: CODE }, spamIp);
  if (attempt.status === 429) limited = attempt;
  else assert.equal(attempt.status, 200, `第 ${i + 1} 次拉取不该被限流：${JSON.stringify(attempt.data)}`);
}
assert.ok(limited, '连拉 70 次应当撞到同步桶');
assert.equal(limited.data.error.code, 'rate_limited');
assert.ok(Number(limited.retryAfter) >= 1, `429 要带 Retry-After，实际 ${limited.retryAfter}`);
const judgeAfterSpam = await handler(new Request(`${base}/judge/run`, { method: 'POST', headers: spamIp, body: '{}' }));
assert.equal(judgeAfterSpam.status, 503, '同步桶用完不能牵连判题');
const aiAfterSpam = await handler(new Request(`${base}/ai/start`, { method: 'POST', headers: spamIp, body: '{}' }));
assert.equal(aiAfterSpam.status, 503, '同步桶用完不能牵连出题');
console.log('  ok  路由：同步单独一个额度桶，用完不牵连出题与判题');

// 两个设备同时从同一版往上推：只有一个能成，另一个必须拿到冲突而不是把对方抹掉。
const raceStore = memoryStore();
await call(raceStore, '/sync/push', { code: CODE, baseRev: 0, payload: snapshot() });
const [a, b] = await Promise.all([
  call(raceStore, '/sync/push', { code: CODE, baseRev: 1, payload: { ...snapshot(), sets: [{ id: 'a', name: 'A', questions: [] }] } }),
  call(raceStore, '/sync/push', { code: CODE, baseRev: 1, payload: { ...snapshot(), sets: [{ id: 'b', name: 'B', questions: [] }] } }),
]);
assert.equal([a.status, b.status].filter((s) => s === 200).length, 1, '并发推送只能有一个成功');
assert.equal(raceStore.rows.get(CODE).rev, 2, '版本号只推进一次');
assert.equal(raceStore.rows.get(CODE).payload.sets[0].questions.length, 0);
console.log('  ok  路由：两台设备同时推，落库的是其中一份，另一份收到 409 去合并');

const health = await (async () => {
  const res = await handler(new Request(`${base}/health`, { method: 'GET' }));
  return res.json();
})();
assert.equal(health.sync.configured, false, '探活要说清同步在不在，但不报地址与凭证');
console.log('  ok  /health 顺带报出同步能力是否就绪');

console.log('\nstarquiz sync checks passed');
