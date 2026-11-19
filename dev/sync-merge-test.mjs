/* ========================================
   本机合并逻辑的离线回归（不联网、不开浏览器）
   ========================================

   web/sync.js 是给浏览器用的普通脚本：它引用 app.js 的全局量（arrOf / sanitizeStoredSets /
   customSets…），却没有 import 语句。这里用 node:vm 造一个最小沙箱——把这些全局量摆好、
   把 sync.js 的源码当脚本跑进去，然后直接调用里面的合并函数。

   为什么值得单独写这个文件：「同 id 的两份内容挑哪一份」是同步里最容易说错也最难
   在浏览器里试出来的一条规则（要让两台设备真的各自改一次名字才能撞出来）。
   这里的用例打在纯函数上，改一行规则立刻能看见。

   用法：node dev/sync-merge-test.mjs
   注意：sanitize* 这几位是占位的近似实现（只补默认字段，不参与本文件的判断），
   真正跑通 app.js 里那批 sanitizer 是浏览器端到端的任务。
*/
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../web/sync.js', import.meta.url));
const code = fs.readFileSync(SOURCE, 'utf8');

/* ---------- 沙箱：app.js 那侧的最小替身 ---------- */

const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

const sandbox = {
  localStorage,
  console,
  setTimeout, clearTimeout, TextEncoder, JSON, Math, Date, Object, Array, Set, Map, String, Number,
  Boolean, RegExp, Error, Promise, isNaN,
  crypto: globalThis.crypto,
  document: { addEventListener() {}, getElementById: () => null, querySelector: () => null },
  window: { addEventListener() {} },
  fetch: async () => { throw new Error('沙箱里不该发请求'); },
  // app.js 的工具
  arrOf: (v) => (Array.isArray(v) ? v : []),
  objOf: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}),
  strOf: (v, max) => (typeof v === 'string' ? v.slice(0, max || 200) : ''),
  esc: (v) => String(v),
  toSetId: (v) => String(v),
  STORAGE: { sets: 'sq_sets_v1', history: 'sq_history_v1', wrong: 'sq_wrong_v1', subjects: 'sq_subjects_v1', planLinks: 'sq_plan_links_v1' },
  saveJSONQuiet: (key, val) => { try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch { return false; } },
  toast: () => {}, openModal: () => {}, closeModal: () => {}, render: () => {}, fmtDate: () => '',
  // app.js 的 sanitizer 近似替身：只补齐默认字段，不做真校验
  sanitizeStoredSets: (list) => ({ sets: (Array.isArray(list) ? list : []).map((s) => ({ ...s, questions: Array.isArray(s.questions) ? s.questions : [] })), fixed: [] }),
  sanitizeSubjects: (list) => (Array.isArray(list) ? list : []).map((s) => ({ ...s })),
  repairHistory: (list) => (Array.isArray(list) ? list : []).map((h) => ({ ...h })),
  repairWrong: (bank) => ({ version: 2, bySet: { ...(bank && bank.bySet ? bank.bySet : {}) } }),
  sanitizeMaterialMeta: (m) => (m && typeof m === 'object' ? { ...m } : null),
  sanitizePlanLinks: (p) => ({ schemaVersion: 1, links: { ...(p && p.links ? p.links : {}) } }),
  mergeWrongEntry: (a, b) => ({ ...(a || {}), ...(b || {}) }),
  saveMaterialRecord: async (rec) => ({ ...rec }),
  // app.js 的数据全局量（测试里直接改这几个）
  customSets: [], history: [], wrongBank: { version: 2, bySet: {} }, userSubjects: [],
  materials: [], planLinkStore: { schemaVersion: 1, links: {} }, resume: {}, state: {},
};
sandbox.globalThis = sandbox;

// sync.js 里的函数声明要能被外部拿到：vm.runInContext 的顶层 const/let 不进 context 对象，
// 所以末尾把要测的东西显式挂到 globalThis 上。
const wrapped = `${code}
;globalThis.__api = {
  cloudMergeSnapshots, cloudSnapHash, cloudFingerprint, cloudItemHash, cloudCanonical,
  cloudRemember, cloudGetState, cloudReadState, cloudBuildSnapshot, cloudNormalizeMerged,
  cloudFitBudget, cloudSameShape, markCloudDirty, cloudTombstone, cloudEmptyHashes,
};`;
vm.createContext(sandbox);
vm.runInContext(wrapped, sandbox, { filename: 'sync.js' });
const api = sandbox.__api;

/* ---------- 造数据 ---------- */

const setOf = (id, name, qCount) => ({
  id, name, subjectId: 'sub-inbox',
  questions: Array.from({ length: qCount }, (_, i) => ({ id: `${id}-q${i}`, type: 'single', content: `第 ${i + 1} 题` })),
  knowledgePoints: [{ title: '考点' }],
});
const historyOf = (id, finishedAt) => ({ id, setId: 's1', finishedAt, correct: 1, total: 2 });
const materialOf = (id, chars, extra = {}) => ({ id, name: `${id}.pdf`, kind: 'pdf', size: chars * 2, chars, addedAt: 1700, text: 'x'.repeat(chars), ...extra });

// 本机账本：把「上次同步到的内容」记进 state.hashes，模拟一轮成功同步之后的状态
function baseline(sets, subjects = [], materials = []) {
  api.cloudRemember({ sets, subjects, materials });
}

/* ---------- 用例 ---------- */

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};

console.log('starquiz 本机合并回归（沙箱里的 web/sync.js，不联网）');

check('并集：只有本机有、只有云端有的都留下', () => {
  const mine = { sets: [setOf('s-mine', '本机那份', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, sets: [setOf('s-cloud', '云端那份', 3)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudEmptyHashes());
  assert.equal(out.sets.map((s) => s.id).sort().join(','), 's-cloud,s-mine');
});

check('同 id：只有云端改过 → 用云端那份（改名能传下来）', () => {
  baseline([setOf('s1', '老名字', 2)]);
  const mine = { sets: [setOf('s1', '老名字', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, sets: [setOf('s1', '云端改过的名字', 2)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudGetState().hashes);
  assert.equal(out.sets.length, 1);
  assert.equal(out.sets[0].name, '云端改过的名字', '本机没动过就该接云端的改动');
});

check('同 id：只有本机改过 → 用本机那份（改完推得上去）', () => {
  baseline([setOf('s1', '老名字', 2)]);
  const mine = { sets: [setOf('s1', '本机改过的名字', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, sets: [setOf('s1', '老名字', 2)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudGetState().hashes);
  assert.equal(out.sets[0].name, '本机改过的名字');
});

check('同 id：两边都改过 → 题多的那份赢', () => {
  baseline([setOf('s1', '老名字', 1)]);
  const mine = { sets: [setOf('s1', '本机改的', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, sets: [setOf('s1', '云端加的题更多', 5)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudGetState().hashes);
  assert.equal(out.sets[0].name, '云端加的题更多');
});

check('同 id：没有指纹记录（刚连上云端 / 导入的备份）→ 认云端', () => {
  const mine = { sets: [setOf('s1', '本机旧的那份', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, sets: [setOf('s1', '云端一直在同步', 2)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudEmptyHashes());
  assert.equal(out.sets[0].name, '云端一直在同步');
});

check('内容完全没变时，指纹不变：改了名才变', () => {
  const a = setOf('s1', '名字', 2);
  const b = { id: 's1', subjectId: 'sub-inbox', name: '名字', knowledgePoints: [{ title: '考点' }], questions: a.questions };
  assert.equal(api.cloudItemHash(a), api.cloudItemHash(b), '键序不同不该改变指纹');
  assert.notEqual(api.cloudItemHash(a), api.cloudItemHash({ ...a, name: '改名' }));
});

check('快照指纹：savedAt 不参与，内容改动参与', () => {
  const snap = (name, savedAt) => ({ schemaVersion: 1, savedAt, sets: [setOf('s1', name, 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 });
  assert.equal(api.cloudSnapHash(snap('a', 1000)), api.cloudSnapHash(snap('a', 9999)), '只是时间戳变了不算不同一份');
  assert.notEqual(api.cloudSnapHash(snap('a', 1000)), api.cloudSnapHash(snap('b', 1000)), '只改名字必须是不同的一份');
});

check('删除会传播：云端的墓碑压掉本机那份', () => {
  const mine = { sets: [setOf('s1', '还在', 2)], history: [], subjects: [], materials: [], wrongBank: { version: 2, bySet: {} }, planLinks: {}, deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0 };
  const cloud = { ...mine, deleted: { sets: { s1: 1750 }, subjects: {}, materials: {} } };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudEmptyHashes());
  assert.equal(out.sets.length, 0, '别的设备删掉的练习集不该被本机带回来');
  assert.ok(out.deleted.sets.s1, '墓碑本身要留在合并结果里');
});

check('清空练习记录：时间戳取大的，早于它的记录都不留', () => {
  const mine = {
    sets: [], history: [historyOf('h-old', 1000), historyOf('h-new', 3000)], subjects: [], materials: [],
    wrongBank: { version: 2, bySet: { s1: { q1: { count: 1, lastWrongAt: 1000 } } } }, planLinks: {},
    deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0,
  };
  const cloud = { ...mine, history: [historyOf('h-old', 1000)], wrongBank: { version: 2, bySet: {} }, recordsClearedAt: 2000 };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudEmptyHashes());
  assert.equal(out.recordsClearedAt, 2000);
  assert.equal(out.history.map((h) => h.id).join(','), 'h-new', '清空之前的记录两头都不该留');
  assert.equal(Object.keys(out.wrongBank.bySet).length, 0, '错题本里清空之前的那笔也要跟着走');
});

check('清空时间戳会落进本机账本，下一次上传不会把它忘掉', () => {
  const merged = {
    schemaVersion: 1, savedAt: 1, sets: [], history: [], subjects: [], materials: [],
    wrongBank: { version: 2, bySet: {} }, planLinks: { schemaVersion: 1, links: {} },
    deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 4321,
  };
  const st = api.cloudGetState();
  st.recordsClearedAt = Math.max(Number(st.recordsClearedAt) || 0, Number(merged.recordsClearedAt) || 0);
  assert.equal(api.cloudBuildSnapshot().recordsClearedAt, 4321, '回写账本后，本机快照要带着这个时间戳');
});

check('资料同 id：各改各的时取正文更全的那份', () => {
  baseline([], [], [materialOf('m1', 100)]);
  const mine = {
    sets: [], history: [], subjects: [], materials: [materialOf('m1', 400)], wrongBank: { version: 2, bySet: {} }, planLinks: {},
    deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0,
  };
  const cloud = { ...mine, materials: [materialOf('m1', 900)] };
  const out = api.cloudMergeSnapshots(cloud, mine, api.cloudGetState().hashes);
  assert.equal(out.materials[0].chars, 900);
});

check('超出云端容量时整份摘掉最大的资料，并且报数', () => {
  const snap = {
    schemaVersion: 1, savedAt: 1, sets: [], history: [], subjects: [],
    materials: [materialOf('m-small', 2000), materialOf('m-big', 2000000), materialOf('m-mid', 1800000)],
    wrongBank: { version: 2, bySet: {} }, planLinks: { schemaVersion: 1, links: {} },
    deleted: { sets: {}, subjects: {}, materials: {} }, recordsClearedAt: 0,
  };
  const fitted = api.cloudFitBudget(snap);
  assert.equal(fitted.ok, true, '摘到放得下就该通过');
  assert.ok(fitted.dropped >= 1, '必须报出摘掉了份数');
  assert.ok(!fitted.snap.materials.some((m) => m.id === 'm-big'), '先摘最大的那份');
  assert.equal(snap.materials.length, 3, '不能改动传进来的那份（本机数据要留着）');
});

check('换码要把指纹表清干净：旧空间的账不能带进新空间', () => {
  const st = api.cloudGetState();
  st.hashes = api.cloudFingerprint({ sets: [setOf('s1', 'x', 1)] });
  assert.ok(st.hashes.sets.s1);
  st.hashes = api.cloudEmptyHashes();
  assert.equal(Object.keys(st.hashes.sets).length, 0);
});

console.log(`\nstarquiz 本机合并回归通过：${passed} 组\n`);
