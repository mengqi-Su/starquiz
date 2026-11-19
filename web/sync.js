/* ========================================
   云端同步：一个「工作空间码」= 一份学习数据
   ========================================

   为什么不是登录：这个应用从 v3.0.0 起就没有账号体系，数据全在这台设备的
   localStorage / IndexedDB 里。手机和电脑打不开同一份数据，是因为它们本来就是两份。
   要跨设备只需要一个「两端都知道的钥匙」，不需要邮箱、验证码、密码找回那一整套。
   随机 24 位码（字母表去掉 i/l/o/0/1 这类易混字符）有约 118 位熵，穷举不成立，
   于是「知道码」就等于「有权读写这份数据」——这既是全部的安全边界，也是全部的复杂度来源。

   边界要说清楚（设置页里也照这个说法写给用户）：
     · 快照在云端是明文 JSON。拿到码的人能读到练习集、资料正文和作答记录。
     · 原始上传的文件不上云，只同步解析出来的文字；换设备后要重新导入 PDF/Word 原件才能重新解析。
     · 停用同步只停这台设备，云端那份还在；换一串码就等于换另一个空间。

   一轮同步 = pull → merge → push：
     pull   拿到云端那份快照和它的版本号 rev
     merge  和本机那份按 id 求并集；同 id 两份内容不一样时看指纹表（state.hashes）：
            和上次同步记下的基准比，谁改了听谁的，两边都改了才退回「更完整的那份」。
            删除记成墓碑，清空记录记成一个时间戳。
     push   带 baseRev=rev 做交换写（compare-and-swap）。版本被别人抢先就吃 409，
            重新 pull-merge-push 一次。
   并集部分是幂等且可交换的，同 id 的取舍带设备记忆（指纹表记录的是「本机上次同步到什么」），
   所以收敛靠的是 CAS 之后那一次写入：后推上去的那份成为云端基准，其他设备下一轮认下来，
   不会再各自坚持。

   墓碑是这套设计里唯一「反直觉」的部分，但没有它，一台设备上删掉的练习集
   会被另一台设备的下一次上传原样带回来——删除永远传不出去。

   执行顺序的约定：index.html 里 sync.js 排在 app.js 之前，好让 app.js 启动阶段就能调用
   markCloudDirty；代价是这个文件的顶层不能引用 app.js 的全局量（那时它们还在 TDZ 里）。
   所以这里顶层只有常量和函数声明，所有对 customSets / STORAGE / sanitize* 的引用都写在函数体里。
*/

const CLOUD_STATE_KEY = 'sq_cloud_v1';
const CLOUD_API = '/functions/v1/app/sync/';
const CLOUD_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CLOUD_CODE_LEN = 24;
const CLOUD_CODE_RE = /^[a-z0-9]{16,40}$/;
// 服务端 sync 桶每分钟补 20 次令牌：本机最少隔 6 秒推一次，几台设备一起开着也不会把桶打空
const CLOUD_PUSH_MIN_MS = 6000;
const CLOUD_DEBOUNCE_MS = 9000;
const CLOUD_HEARTBEAT_MS = 5 * 60 * 1000;
// 快照在服务端封顶 4 MB；本机按 3.2 MB 收，包装字段和编码差异都留在那 0.8 MB 里
const CLOUD_BUDGET_BYTES = 3.2 * 1024 * 1024;
const CLOUD_REQUEST_TIMEOUT_MS = 25000;
// 关页面前沿走补一发用 keepalive：浏览器对它的 body 有几十 KB 的硬上限，超了就当没发
const CLOUD_KEEPALIVE_MAX_BYTES = 56 * 1024;
const CLOUD_TOMBSTONE_KEEP = 2000;
// 指纹表按条记，一条十几个字符；4000 条已经把「几百个练习集」这类极端用量包住了，
// 再多就整张丢弃不管——代价只是退回「同 id 取云端」，不会把数据弄丢
const CLOUD_HASH_KEEP = 4000;

let cloudState = null;
// boot() 里那批「把本地数据修一修再写回去」不算用户的新改动：开机阶段先别记账，
// 否则每次刷新都会白推一次同样的数据、把云端版本号顶高一格。
// 首轮的快照是现拼的，所以真在这几百毫秒里改了东西也不会漏。
let cloudWatching = false;
let cloudDirty = false;
let cloudBusy = false;
let cloudApplying = false;
let cloudPushTimer = null;
let cloudHeartbeatTimer = null;
let cloudLastPushAt = 0;
let cloudLastResult = '';

/* ---------- 本机那份同步状态：码、版本、墓碑、清空时间戳 ---------- */

function cloudNormalizeCode(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s\-_.,，、]/g, '');
  return CLOUD_CODE_RE.test(s) ? s : '';
}

function cloudTombstonesOf(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  Object.keys(src).slice(0, CLOUD_TOMBSTONE_KEEP * 2).forEach((id) => {
    const key = String(id).slice(0, 64);
    const at = Number(src[id]);
    if (!key || !Number.isFinite(at) || at <= 0) return;
    out[key] = Math.round(at);
  });
  // 墓碑只增不减，但也不能无限长：留下最新的那批。撞上上限后旧墓碑被挤掉，
  // 代价是「很久没上线的设备」可能把早就删掉的那份内容带回来——id 里带时间戳，
  // 新生成的内容不会撞上留下的那 2000 条，所以这里赌的是陈旧设备，不是当前数据。
  const keys = Object.keys(out);
  if (keys.length > CLOUD_TOMBSTONE_KEEP) {
    keys.sort((a, b) => out[b] - out[a]).slice(CLOUD_TOMBSTONE_KEEP).forEach((k) => { delete out[k]; });
  }
  return out;
}

function cloudEmptyTombstones() {
  return { sets: {}, subjects: {}, materials: {} };
}

function cloudEmptyHashes() {
  return { sets: {}, subjects: {}, materials: {} };
}

/**
 * 本机账本里那张指纹表的读法：只留长得像指纹的值，条数封顶。
 * 存错了不至于炸——顶多下一轮把某些条目当成「没有记录」，退回认云端那份。
 */
function cloudHashesOf(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const one = (map) => {
    const out = {};
    const m = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    Object.keys(m).slice(0, CLOUD_HASH_KEEP).forEach((id) => {
      const key = String(id).slice(0, 64);
      const val = String(m[id] ?? '');
      if (key && /^[0-9a-z]{1,13}$/.test(val)) out[key] = val;
    });
    return out;
  };
  return { sets: one(src.sets), subjects: one(src.subjects), materials: one(src.materials) };
}

function cloudReadState() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(CLOUD_STATE_KEY) || 'null');
  } catch {
    raw = null;
  }
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const deleted = s.deleted && typeof s.deleted === 'object' && !Array.isArray(s.deleted) ? s.deleted : {};
  return {
    code: cloudNormalizeCode(s.code),
    rev: Number.isSafeInteger(Number(s.rev)) && Number(s.rev) >= 0 ? Number(s.rev) : 0,
    lastSyncAt: Number(s.lastSyncAt) || 0,
    recordsClearedAt: Number(s.recordsClearedAt) || 0,
    hashes: cloudHashesOf(s.hashes),
    deleted: {
      sets: cloudTombstonesOf(deleted.sets),
      subjects: cloudTombstonesOf(deleted.subjects),
      materials: cloudTombstonesOf(deleted.materials)
    }
  };
}

function cloudGetState() {
  if (!cloudState) cloudState = cloudReadState();
  return cloudState;
}

/** 走 saveJSONQuiet：这里写失败只说明本地存不下，不该在同步中途弹一个和用户动作无关的错。 */
function cloudSaveState() {
  return saveJSONQuiet(CLOUD_STATE_KEY, cloudGetState());
}

function cloudEnabled() {
  return Boolean(cloudGetState().code);
}

/* ---------- 写入钩子：app.js 每次落盘都会经过这里 ---------- */

function cloudIsSyncedKey(key) {
  return key === STORAGE.sets || key === STORAGE.history || key === STORAGE.wrong
    || key === STORAGE.subjects || key === STORAGE.planLinks;
}

/**
 * 「本机有了新东西，待会儿要推上去」。
 * cloudApplying 那道闸是给合并回写用的：把云端的数据写进本地也算一次改动的话，
 * 每轮同步都会自己把自己弄脏，然后没完没了地再推一遍。
 */
function markCloudDirty(reason) {
  if (cloudApplying || !cloudWatching) return;
  if (reason && !cloudIsSyncedKey(reason) && reason !== 'materials'
    && reason !== 'tombstone' && reason !== 'cleared') return;
  cloudDirty = true;
  // 改动刚落地就要把「待上传」显示出来：一轮同步要到 9 秒后才开始，
  // 中间这段时间设置页不该还写着「已开启」
  cloudPaintStatus();
  cloudSchedulePush();
}

function cloudSchedulePush() {
  if (!cloudEnabled() || cloudPushTimer) return;
  cloudPushTimer = setTimeout(() => {
    cloudPushTimer = null;
    void cloudAutoSync();
  }, CLOUD_DEBOUNCE_MS);
}

/** 删除墓碑：没有它，删除这个动作在云端根本不存在。 */
function cloudTombstone(kind, id) {
  const st = cloudGetState();
  const bucket = st.deleted[kind];
  const key = String(id ?? '').slice(0, 64);
  if (!bucket || !key) return;
  bucket[key] = Date.now();
  cloudSaveState();
  markCloudDirty('tombstone');
}

function cloudTombstoneMany(kind, ids) {
  const st = cloudGetState();
  const bucket = st.deleted[kind];
  if (!bucket) return;
  const at = Date.now();
  arrOf(ids).forEach((id) => {
    const key = String(id ?? '').slice(0, 64);
    if (key) bucket[key] = at;
  });
  cloudSaveState();
  markCloudDirty('tombstone');
}

/** 「清空练习记录」要能被另一台设备看见，否则它下次上传会把那 200 条老记录又带回云端。 */
function cloudMarkRecordsCleared() {
  const st = cloudGetState();
  st.recordsClearedAt = Date.now();
  cloudSaveState();
  markCloudDirty('cleared');
}

/** 恢复初始状态：本机清空的所有内容都要留下墓碑，否则下一次合并会把它们接回来。 */
function cloudTombstoneEverything() {
  const st = cloudGetState();
  const at = Date.now();
  arrOf(customSets).forEach((s) => { if (s && s.id) st.deleted.sets[String(s.id).slice(0, 64)] = at; });
  arrOf(userSubjects).forEach((s) => { if (s && s.id) st.deleted.subjects[String(s.id).slice(0, 64)] = at; });
  arrOf(materials).forEach((m) => { if (m && m.id) st.deleted.materials[String(m.id).slice(0, 64)] = at; });
  st.recordsClearedAt = at;
  cloudSaveState();
  markCloudDirty('tombstone');
}

/* ---------- 拼快照 ---------- */

function cloudWrongBank() {
  const bank = wrongBank && typeof wrongBank === 'object' ? wrongBank : null;
  return bank && bank.bySet && typeof bank.bySet === 'object' ? bank : { version: 2, bySet: {} };
}

function cloudSnapshotBytes(snap) {
  try {
    return new TextEncoder().encode(JSON.stringify(snap)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** 本机全部可同步的数据。资料只带元数据和提取出来的文字，原始文件留在本机。 */
function cloudBuildSnapshot() {
  const st = cloudGetState();
  return {
    schemaVersion: 1,
    savedAt: Date.now(),
    sets: arrOf(customSets),
    history: arrOf(history),
    subjects: arrOf(userSubjects),
    materials: arrOf(materials).map((m) => ({ ...m })),
    wrongBank: cloudWrongBank(),
    planLinks: planLinkStore && planLinkStore.links ? planLinkStore : { schemaVersion: 1, links: {} },
    deleted: {
      sets: { ...st.deleted.sets },
      subjects: { ...st.deleted.subjects },
      materials: { ...st.deleted.materials }
    },
    recordsClearedAt: st.recordsClearedAt
  };
}

/* ---------- 合并：并集 + 墓碑 + 清空时间戳 ---------- */

function cloudMaxTombstones(a, b) {
  const out = {};
  [a, b].forEach((src) => {
    const map = src && typeof src === 'object' && !Array.isArray(src) ? src : {};
    Object.keys(map).forEach((id) => {
      const at = Number(map[id]);
      if (!Number.isFinite(at) || at <= 0) return;
      out[id] = Math.max(out[id] || 0, Math.round(at));
    });
  });
  return out;
}

function cloudMergeDeleted(a, b) {
  const left = a && typeof a === 'object' ? a : {};
  const right = b && typeof b === 'object' ? b : {};
  return {
    sets: cloudMaxTombstones(left.sets, right.sets),
    subjects: cloudMaxTombstones(left.subjects, right.subjects),
    materials: cloudMaxTombstones(left.materials, right.materials)
  };
}

/* ---------- 内容指纹：分清「本机改了」和「本机只是没跟上云端」 ---------- */

/**
 * 稳定的序列化：键按名字排，不受对象属性顺序影响。
 * 同一份内容从 localStorage 读出来、和从云端 JSON 里解出来，键序可能不一样，
 * 不排序的话指纹会假装它们是两条不同的数据。
 */
function cloudCanonical(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return String(value);
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(cloudCanonical).join(',') + ']';
  const obj = value;
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + cloudCanonical(obj[k])).join(',') + '}';
}

/** FNV-1a：不用加密强度，只要「同内容必同指纹、不同内容几乎不同指纹」，而且要快。 */
function cloudHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function cloudItemHash(item) {
  return cloudHash(cloudCanonical(item));
}

/** 整份快照的指纹表：每类内容 id → 内容指纹。删掉的内容下次不再记，表不会一直长。 */
function cloudFingerprint(snap) {
  const map = (list) => {
    const out = {};
    arrOf(list).forEach((item) => {
      const id = item && typeof item === 'object' ? String(item.id ?? '') : '';
      if (id) out[id] = cloudItemHash(item);
    });
    return out;
  };
  return { sets: map(snap.sets), subjects: map(snap.subjects), materials: map(snap.materials) };
}

/** 把「这次同步之后云端上是什么样」记进本机账本，下一轮才有比较的基准。 */
function cloudRemember(snap) {
  const st = cloudGetState();
  st.hashes = cloudFingerprint(snap);
}

/**
 * 两份快照并成一份。
 * 同 id 只可能来自同一次生成（id 里带时间戳和随机尾），所以同 id 就是「同一个东西的两份内容」。
 * 挑哪一份不能靠猜：本机记着上次同步时每条内容的指纹（cloudFingerprint），
 * 指纹对不上哪一侧，就说明那一侧在这之后真改过，由它说话。
 */
function cloudMergeSnapshots(cloud, mine, rec) {
  const c = cloud && typeof cloud === 'object' && !Array.isArray(cloud) ? cloud : {};
  const deleted = cloudMergeDeleted(c.deleted, mine.deleted);
  const recordsClearedAt = Math.max(Number(c.recordsClearedAt) || 0, Number(mine.recordsClearedAt) || 0);

  const pick = (bucket, id, fromLocal, fromCloud, onBoth) => {
    if (!fromCloud) return fromLocal;
    if (!fromLocal) return fromCloud;
    const before = bucket && bucket[id];
    // 没有指纹记录（第一次连上云端、或数据是从备份导入的）时认云端：
    // 云端那一侧是持续同步过来的，比一台很久没上线的本地拷贝更可能是新的
    if (!before) return fromCloud;
    const localChanged = cloudItemHash(fromLocal) !== before;
    const cloudChanged = cloudItemHash(fromCloud) !== before;
    if (localChanged && !cloudChanged) return fromLocal;
    if (cloudChanged && !localChanged) return fromCloud;
    // 两边都改过——离线各改各的，只能按这一类内容自己的规则挑一个更完整的
    return onBoth ? onBoth(fromLocal, fromCloud) : fromCloud;
  };

  const cSets = arrOf(c.sets);
  const mSets = arrOf(mine.sets);
  const cById = new Map(cSets.map((s) => [String((s && s.id) ?? ''), s]));
  const mById = new Map(mSets.map((s) => [String((s && s.id) ?? ''), s]));
  const sets = [];
  new Set([...mById.keys(), ...cById.keys()]).forEach((id) => {
    if (!id || deleted.sets[id]) return;
    const fromCloud = cById.get(id);
    const fromLocal = mById.get(id);
    const chosen = pick(rec && rec.sets, id, fromLocal, fromCloud,
      (l, cl) => (arrOf(l.questions).length > arrOf(cl.questions).length ? l : cl));
    if (chosen) sets.push(chosen);
  });

  const histTaken = new Set();
  const mergedHistory = [];
  [...arrOf(mine.history), ...arrOf(c.history)].forEach((a) => {
    const id = a && typeof a === 'object' ? String(a.id ?? '') : '';
    if (!id || histTaken.has(id)) return;
    const at = Number(a.finishedAt) || 0;
    if (recordsClearedAt && at && at <= recordsClearedAt) return;
    histTaken.add(id);
    mergedHistory.push(a);
  });
  mergedHistory.sort((x, y) => (Number(y.finishedAt) || 0) - (Number(x.finishedAt) || 0));

  const cSub = new Map(arrOf(c.subjects).map((s) => [String((s && s.id) ?? ''), s]));
  const mSub = new Map(arrOf(mine.subjects).map((s) => [String((s && s.id) ?? ''), s]));
  const subjects = [];
  new Set([...mSub.keys(), ...cSub.keys()]).forEach((id) => {
    if (!id || deleted.subjects[id]) return;
    const chosen = pick(rec && rec.subjects, id, mSub.get(id), cSub.get(id),
      (l, cl) => ((Number(l.createdAt) || 0) >= (Number(cl.createdAt) || 0) ? l : cl));
    if (chosen) subjects.push(chosen);
  });

  const cMat = new Map(arrOf(c.materials).map((m) => [String((m && m.id) ?? ''), m]));
  const mMat = new Map(arrOf(mine.materials).map((m) => [String((m && m.id) ?? ''), m]));
  const materials = [];
  new Set([...mMat.keys(), ...cMat.keys()]).forEach((id) => {
    if (!id || deleted.materials[id]) return;
    // 各改各的时取正文更全的那份：资料正文是提取出来的文字，字数多的一方信息更多
    const chosen = pick(rec && rec.materials, id, mMat.get(id), cMat.get(id),
      (l, cl) => ((Number(l.chars) || 0) > (Number(cl.chars) || 0) ? l : cl));
    if (chosen) materials.push(chosen);
  });

  // 错题本复用备份导入那套 mergeWrongEntry：次数取大的、时间取端的，单边未掌握就还没掌握
  const wrong = { version: 2, bySet: {} };
  [c.wrongBank, mine.wrongBank].forEach((bank) => {
    const bySet = objOf(objOf(bank).bySet);
    Object.keys(bySet).forEach((setId) => {
      if (deleted.sets[setId]) return;
      const target = wrong.bySet[setId] || (wrong.bySet[setId] = {});
      const entries = objOf(bySet[setId]);
      Object.keys(entries).forEach((qid) => {
        const entry = entries[qid];
        if (!entry || typeof entry !== 'object') return;
        const lastWrong = Number(entry.lastWrongAt) || Number(entry.firstWrongAt) || 0;
        if (recordsClearedAt && lastWrong && lastWrong <= recordsClearedAt) return;
        target[qid] = target[qid] ? mergeWrongEntry(target[qid], entry) : { ...entry };
      });
      if (!Object.keys(target).length) delete wrong.bySet[setId];
    });
  });

  // 考点联动：同一条 linkId 取 updatedAt 新的那份
  const links = {};
  [c.planLinks, mine.planLinks].forEach((store) => {
    Object.entries(objOf(objOf(store).links)).forEach(([key, item]) => {
      const prev = links[key];
      if (prev && String(prev.updatedAt) >= String(item && item.updatedAt)) return;
      links[key] = item;
    });
  });

  return {
    schemaVersion: 1,
    savedAt: Date.now(),
    sets,
    history: mergedHistory.slice(0, 200),
    subjects,
    materials,
    wrongBank: wrong,
    planLinks: { schemaVersion: 1, links },
    deleted,
    recordsClearedAt
  };
}

/**
 * 合并结果再过一遍本机那套 sanitize*：云端那份来自别的设备，也可能是别人拿码手搓的。
 * 判断标准全站只有这一份，服务端不重复校验——两边各写一套的话，合法数据会被判成非法。
 */
function cloudNormalizeMerged(merged) {
  const sets = sanitizeStoredSets(merged.sets, new Set()).sets.slice(0, 400);
  const subjects = sanitizeSubjects(merged.subjects).slice(0, 200);
  const subjectIds = new Set(subjects.map((s) => s.id));
  const hist = repairHistory(merged.history).slice(0, 200);
  const wrong = repairWrong(merged.wrongBank, hist);
  const keptSetIds = new Set(sets.map((s) => s.id));
  Object.keys(wrong.bySet).forEach((setId) => {
    if (!keptSetIds.has(setId)) delete wrong.bySet[setId];
  });
  const materials = arrOf(merged.materials).map(sanitizeMaterialMeta).filter(Boolean).slice(0, 400);
  // 挂在已消失的练习科目下的内容回到「未分类」，和备份导入、删练习科目那两条路同一处理
  materials.forEach((m) => {
    if (m.subjectId !== 'sub-inbox' && !subjectIds.has(m.subjectId)) m.subjectId = 'sub-inbox';
  });
  sets.forEach((s) => {
    if (s.subjectId && s.subjectId !== 'sub-inbox' && !subjectIds.has(s.subjectId)) s.subjectId = 'sub-inbox';
  });
  return {
    ...merged,
    sets,
    subjects,
    history: hist,
    wrongBank: wrong,
    materials,
    planLinks: sanitizePlanLinks(merged.planLinks),
    deleted: {
      sets: cloudTombstonesOf(merged.deleted.sets),
      subjects: cloudTombstonesOf(merged.deleted.subjects),
      materials: cloudTombstonesOf(merged.deleted.materials)
    }
  };
}

/** 体积超预算就整份整份地摘资料：一份资料要么完整同步，要么不同步，不送半截正文。 */
function cloudFitBudget(snap) {
  const out = { ...snap, materials: [...arrOf(snap.materials)] };
  let dropped = 0;
  while (cloudSnapshotBytes(out) > CLOUD_BUDGET_BYTES && out.materials.length) {
    // 先摘最大的那一份：一次腾出最多空间，也最可能一次就过
    let worst = 0;
    for (let k = 1; k < out.materials.length; k++) {
      if (String(out.materials[k].text || '').length > String(out.materials[worst].text || '').length) worst = k;
    }
    out.materials.splice(worst, 1);
    dropped++;
  }
  return { ok: cloudSnapshotBytes(out) <= CLOUD_BUDGET_BYTES, snap: out, dropped };
}

/* ---------- 回写本机 ---------- */

/**
 * 整个回写包在 cloudApplying 里：这些写入是「把云端的东西接过来」，
 * 不是「本机有了新的改动」，不该再触发一次上传。
 */
async function cloudApplyMerged(merged) {
  cloudApplying = true;
  // 内存里的旧值同时就是回滚目标：五个键是逐个写的，写到第三个发现空间满了的话，
  // 只把第三个失败告诉用户不够——前两个已经落盘的新数据必须一起退回去，
  // 否则磁盘上是合并后的、内存里是合并前的，刷新一下就变成一份谁都看不懂的混合体。
  const prev = {
    sets: customSets,
    history,
    wrongBank,
    subjects: userSubjects,
    planLinks: planLinkStore
  };
  try {
    const saved = saveJSONQuiet(STORAGE.sets, merged.sets)
      && saveJSONQuiet(STORAGE.history, merged.history)
      && saveJSONQuiet(STORAGE.wrong, merged.wrongBank)
      && saveJSONQuiet(STORAGE.subjects, merged.subjects)
      && saveJSONQuiet(STORAGE.planLinks, merged.planLinks);
    if (!saved) {
      saveJSONQuiet(STORAGE.sets, prev.sets);
      saveJSONQuiet(STORAGE.history, prev.history);
      saveJSONQuiet(STORAGE.wrong, prev.wrongBank);
      saveJSONQuiet(STORAGE.subjects, prev.subjects);
      saveJSONQuiet(STORAGE.planLinks, prev.planLinks);
      cloudNoteResult('本地存储空间不足，云端数据没能并进来', 'error', false);
      return false;
    }
    customSets = merged.sets;
    history = merged.history;
    wrongBank = merged.wrongBank;
    userSubjects = merged.subjects;
    planLinkStore = merged.planLinks;
    const st = cloudGetState();
    st.deleted = { ...merged.deleted };
    // 清空时间戳也要跟着落进本机账本：少了这一步，本机下一次上传会把「已经清空」这件事忘掉，
    // 别处的老记录就会被这份快照重新带回来
    st.recordsClearedAt = Math.max(Number(st.recordsClearedAt) || 0, Number(merged.recordsClearedAt) || 0);
    cloudSaveState();

    // 资料：只补本机没有的那几份（正文进 IndexedDB；原始文件本来就不跨设备）
    if (!materialsUnavailable) {
      const have = new Set(materials.map((m) => m.id));
      let added = 0;
      for (const raw of merged.materials) {
        if (have.has(raw.id)) continue;
        try {
          const record = await saveMaterialRecord({ ...raw, hasBlob: false }, null);
          materials.unshift(record);
          have.add(raw.id);
          added++;
        } catch {
          // 单份写失败就跳过：它还在云端，下轮同步会再来一次
        }
      }
      if (added) materials.sort((a, b) => b.addedAt - a.addedAt);
    }
    return true;
  } finally {
    cloudApplying = false;
  }
}

/* ---------- 网络 ---------- */

async function cloudCall(route, body, opts = {}) {
  let res = null;
  try {
    res = await fetch(`${CLOUD_API}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: !!opts.keepalive,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(opts.timeoutMs || CLOUD_REQUEST_TIMEOUT_MS)
        : undefined
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('同步请求超时，稍后会自动重试');
    throw new Error('网络连接中断，这次同步没有完成');
  }
  const data = await res.json().catch(() => null);
  if (res.ok && data && data.ok) return data;
  const err = data && data.error ? data.error : null;
  const wrapped = new Error((err && err.message) || `同步请求失败（HTTP ${res.status}）`);
  wrapped.code = (err && err.code) || `http_${res.status}`;
  wrapped.status = res.status;
  wrapped.current = data && data.current ? data.current : null;
  throw wrapped;
}

/**
 * 结构性对比：只看各类内容的 id 集合，便宜到每轮都可以先跑它。
 * 「id 没变但内容改了」不在这里的判断范围——那由指纹表（st.hashes）和
 * cloudSnapHash 负责；这里只回答「要不要把合并结果写回本机」。
 */
function cloudSameShape(a, b) {
  if (!a || !b) return false;
  const key = (list) => arrOf(list).map((x) => String((x && x.id) ?? '')).sort().join('|');
  const wrongKey = (bank) => {
    const bySet = objOf(objOf(bank).bySet);
    return Object.keys(bySet).sort().map((sid) => `${sid}:${Object.keys(objOf(bySet[sid])).sort().join(',')}`).join('|');
  };
  const tombKey = (d) => {
    const del = d && typeof d === 'object' ? d : {};
    return ['sets', 'subjects', 'materials'].map((k) => `${k}:${Object.keys(objOf(del[k])).sort().join(',')}`).join('|');
  };
  return key(a.sets) === key(b.sets)
    && key(a.history) === key(b.history)
    && key(a.subjects) === key(b.subjects)
    && key(a.materials) === key(b.materials)
    && wrongKey(a.wrongBank) === wrongKey(b.wrongBank)
    && tombKey(a.deleted) === tombKey(b.deleted)
    && (Number(a.recordsClearedAt) || 0) === (Number(b.recordsClearedAt) || 0);
}

/** 整份快照的内容指纹：savedAt 每轮都是新时间戳，不参与比较。 */
function cloudSnapHash(snap) {
  const s = snap && typeof snap === 'object' ? snap : {};
  return cloudHash(cloudCanonical({
    sets: arrOf(s.sets),
    history: arrOf(s.history),
    subjects: arrOf(s.subjects),
    materials: arrOf(s.materials),
    wrongBank: objOf(objOf(s.wrongBank).bySet),
    planLinks: objOf(objOf(s.planLinks).links),
    deleted: objOf(s.deleted),
    recordsClearedAt: Number(s.recordsClearedAt) || 0
  }));
}

/* ---------- 一轮同步 ---------- */

function cloudMidSession() {
  return typeof state !== 'undefined' && state && (state.exam || state.learning);
}

async function cloudRound({ manual = false } = {}) {
  const st = cloudGetState();
  if (!st.code) return { skipped: true };
  if (cloudBusy) return { skipped: true, busy: true };
  if (cloudMidSession()) {
    // 作答进行中不合并：换题、换练习集会动到正在用的那份快照。交卷之后自然会有下一次落盘
    const message = '正在作答中，交卷后再同步';
    cloudNoteResult(message, 'warn', false);
    if (manual) toast(message, 'info', 4000);
    if (!manual && !cloudPushTimer) {
      cloudPushTimer = setTimeout(() => { cloudPushTimer = null; void cloudAutoSync(); }, 60000);
    }
    return { skipped: true, midSession: true };
  }
  cloudBusy = true;
  cloudPaintStatus();
  let sawConflict = false;
  // 超限这类错误不是「等一下就能过」：重试只会一遍遍搬同一个 4 MB 的 body，
  // 要等用户真的删掉点东西再手动同步
  let stopAutoRetry = false;
  try {
    // 最多两轮：第一轮撞上别人的版本，拉新数据、重新合并、再推一次
    for (let attempt = 0; attempt < 2; attempt++) {
      const pulled = await cloudCall('pull', { code: st.code });      st.rev = Number(pulled.rev) || 0;
      const mine = cloudBuildSnapshot();
      const merged = cloudNormalizeMerged(
        pulled.found && pulled.payload ? cloudMergeSnapshots(pulled.payload, mine, st.hashes) : mine
      );
      // 回写本机要按内容判断，不能只比 id：改个练习集的名字不动任何 id，
      // 只比 id 的话云端那份新的会被当成「和本机一样」而丢掉，本机一直显示旧名字。
      // 内容真的不同才写，避免每轮都把五个键重写一遍。
      if (cloudSnapHash(merged) !== cloudSnapHash(mine)) {
        await cloudApplyMerged(merged);
        if (typeof render === 'function') render();
      }
      const fitted = cloudFitBudget(merged);
      if (!fitted.ok) {
        stopAutoRetry = true;
        cloudNoteResult(`本机数据超过云端 ${Math.floor(CLOUD_BUDGET_BYTES / 1024 / 1024)} MB 上限，请先删掉一些资料或练习集`, 'error', manual);
        return { ok: false, tooLarge: true };
      }
      // 这一轮的结论如果是「要推的就是云端那一份」，就别再推一次。
      // 光比 id（cloudSameShape）不够：改个练习集名字不动任何 id，
      // 内容指纹再对一遍才算真的同一份；被摘掉的大资料不算差异，比的是 fitted 而不是 merged，
      // 否则每五分钟白推一次同样的内容、把版本号一直顶高。
      if (pulled.found && pulled.payload
        && cloudSameShape(fitted.snap, pulled.payload)
        && cloudSnapHash(fitted.snap) === cloudSnapHash(pulled.payload)) {
        // 只拉不推的一轮同样证明云端通着，时间戳要记下，否则状态行会一直停在几分钟前，
        // 看着像同步早就停了；待上传标记也可以清了——能推的已经都在云上
        cloudRemember(cloudBuildSnapshot());
        st.lastSyncAt = Date.now();
        cloudDirty = false;
        cloudSaveState();
        cloudNoteResult('云端和本机已经是同一份数据', 'ok', manual);
        return { ok: true, noChange: true };
      }
      try {
        const pushed = await cloudCall('push', { code: st.code, baseRev: st.rev, payload: fitted.snap });
        st.rev = Number(pushed.rev) || st.rev + 1;
        st.lastSyncAt = Date.now();
        cloudDirty = false;
        cloudLastPushAt = Date.now();
        // 基准记的是「本机现在这份」，不是「云端那份」：下一轮要比的是本机改没改。
        // 云端因为放不下而被摘掉的资料，本机还留着，按云端记就会把每一轮都判成本机改过。
        cloudRemember(cloudBuildSnapshot());
        cloudSaveState();
        // 摘掉了资料必须说：静默少传是同步里最糟的一种失败
        cloudNoteResult(fitted.dropped
          ? `已同步，但云端放不下 ${fitted.dropped} 份较大的资料`
          : '已同步', fitted.dropped ? 'warn' : 'ok', manual);
        return { ok: true, rev: st.rev, conflict: sawConflict };
      } catch (e) {
        if (e.status !== 409) throw e;
        sawConflict = true;
        // 版本被抢先：认下云端的新版本号（错误里带了就用它），下一轮重新拉、重新合
        st.rev = e.current && Number.isSafeInteger(Number(e.current.rev)) ? Number(e.current.rev) : 0;
        cloudSaveState();
      }
    }
    cloudNoteResult('云端正在被另一台设备写入，稍后会再试一次', 'warn', manual);
    return { ok: false, conflict: true };
  } catch (e) {
    cloudNoteResult((e && e.message) || '同步失败', 'error', manual);
    return { ok: false, error: e };
  } finally {
    cloudBusy = false;
    cloudPaintStatus();
    if (cloudDirty && st.code && !stopAutoRetry) cloudSchedulePush();
  }
}

async function cloudAutoSync() {
  if (!cloudEnabled() || cloudBusy || !cloudDirty) return;
  const wait = CLOUD_PUSH_MIN_MS - (Date.now() - cloudLastPushAt);
  if (wait > 0) {
    cloudPushTimer = setTimeout(() => { cloudPushTimer = null; void cloudAutoSync(); }, wait);
    return;
  }
  await cloudRound({ manual: false });
}

/** 定时拉一次：另一台设备上加的练习集，不用等用户手动点「立即同步」才会出现。 */
async function cloudHeartbeat() {
  if (!cloudEnabled() || cloudBusy) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  await cloudRound({ manual: false });
}

/**
 * 状态一律记进 cloudLastResult，由设置页那行「同步状态」显示；
 * 只有用户主动点「立即同步」时才弹 toast——自动同步不该每次落盘都响一声。
 */
function cloudNoteResult(message, kind, manual) {
  cloudLastResult = `${kind}|${message}`;
  cloudPaintStatus();
  if (!manual) return;
  toast(message, kind === 'error' ? 'error' : kind === 'warn' ? 'info' : 'success', kind === 'error' ? 6000 : 3600);
}

/* ---------- 码的生成与切换 ---------- */

function cloudMakeCode() {
  const bytes = new Uint8Array(CLOUD_CODE_LEN);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (let i = 0; i < CLOUD_CODE_LEN; i++) out += CLOUD_CODE_ALPHABET[bytes[i] % CLOUD_CODE_ALPHABET.length];
  return out;
}

function cloudGenerateCode() {
  cloudApplyCode(cloudMakeCode(), { fresh: true });
}

function cloudEnterCode() {
  openModal(`
    <div class="modal-header">
      <div class="modal-title">输入工作空间码</div>
      <button class="modal-close" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <p class="text-sm text-muted" style="line-height:1.7">在另一台设备的「设置 → 云端同步」里能看到那串码。空格、横线、大小写都会被忽略。</p>
      <div class="wiz-field wiz-span" style="margin-top:12px">
        <label class="form-label" for="cloudCodeInput">工作空间码</label>
        <input class="form-input" id="cloudCodeInput" maxlength="60" placeholder="24 位字母数字" autocomplete="off"
          autocapitalize="off" spellcheck="false" data-no-i18n
          onkeydown="if(event.key==='Enter'){event.preventDefault();cloudSubmitCode();}">
      </div>
      <p class="cloud-hint">这台设备已有的数据会和云端那一份合并，不会互相覆盖。</p>
    </div>
    <div class="modal-footer">
      <button class="btn btn-secondary" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="cloudSubmitCode()">开始同步</button>
    </div>`);
  setTimeout(() => {
    const el = document.getElementById('cloudCodeInput');
    if (el) el.focus();
  }, 60);
}

function cloudSubmitCode() {
  const el = document.getElementById('cloudCodeInput');
  const code = cloudNormalizeCode(el ? el.value : '');
  if (!code) {
    toast('工作空间码应该是 16 到 40 位字母或数字，请检查有没有漏字或打错', 'error', 5000);
    return;
  }
  closeModal();
  cloudApplyCode(code, { fresh: false });
}

/** 换码 / 首次输入都要重置版本号和墓碑：那些都属于上一个空间。 */
function cloudApplyCode(code, { fresh }) {
  const st = cloudGetState();
  st.code = code;
  st.rev = 0;
  st.lastSyncAt = 0;
  st.recordsClearedAt = 0;
  st.deleted = cloudEmptyTombstones();
  // 指纹表也是「上一个空间」的账：留着旧内容的话，新空间里的同 id 会被当成本机改过的
  st.hashes = cloudEmptyHashes();
  cloudSaveState();
  cloudDirty = true;
  cloudLastResult = '';
  if (cloudPushTimer) { clearTimeout(cloudPushTimer); cloudPushTimer = null; }
  cloudStartTimers();
  if (typeof render === 'function') render();
  toast(fresh ? '已生成工作空间码，请在另一台设备输入同一串码' : '已连上这个工作空间，正在合并数据', 'success', 4500);
  if (fresh) cloudShowCodeModal(code);
  void cloudRound({ manual: true });
}

function cloudShowCodeModal(code) {
  openModal(`
    <div class="modal-header">
      <div class="modal-title">这个空间的工作空间码</div>
      <button class="modal-close" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <div class="cloud-code" data-no-i18n>${esc(code)}</div>
      <p class="cloud-hint">在手机上打开同一个站点，进入「设置 → 云端同步 → 输入已有码」，把这串码填进去，两台设备就开始同步。这串码就是访问凭证，请别发到公开的地方。</p>
    </div>
    <div class="modal-footer">
      <button class="btn btn-secondary" onclick="closeModal()">关闭</button>
      <button class="btn btn-primary" onclick="cloudCopyCode()">复制这串码</button>
    </div>`);
}

function cloudCopyCode() {
  const code = cloudGetState().code;
  if (!code) return;
  const done = () => toast('工作空间码已复制', 'success');
  const fail = () => toast(`请手动复制：${code}`, 'info', 8000);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(code).then(done).catch(() => cloudLegacyCopy(code, done, fail));
  } else {
    cloudLegacyCopy(code, done, fail);
  }
}

// 非安全上下文（本机用 http 访问局域网地址时）没有 navigator.clipboard，只能走老路
function cloudLegacyCopy(text, done, fail) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('data-no-i18n', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  if (ok) done(); else fail();
}

function cloudSyncNow() {
  const st = cloudGetState();
  if (!st.code) { toast('还没有工作空间码', 'info'); return; }
  if (cloudBusy) { toast('上一次同步还没结束', 'info'); return; }
  cloudDirty = true;   // 「立即同步」要把防抖窗口里还没推的改动一起算进来
  void cloudRound({ manual: true });
}

function cloudDisableSync() {
  confirmModal('停用这台设备的同步',
    '本机数据不会删除，只是不再和云端收发。云端那份和其他设备上的数据都还在。工作空间码请自己记下，以后重新输入就能接上。确定停用吗？',
    '停用', () => {
      if (cloudPushTimer) { clearTimeout(cloudPushTimer); cloudPushTimer = null; }
      const st = cloudGetState();
      st.code = '';
      st.rev = 0;
      st.lastSyncAt = 0;
      st.recordsClearedAt = 0;
      st.deleted = cloudEmptyTombstones();
      st.hashes = cloudEmptyHashes();
      cloudSaveState();
      cloudDirty = false;
      cloudLastResult = '';
      toast('已停用这台设备的云端同步', 'success');
      if (typeof render === 'function') render();
    }, false);
}

/* ---------- 设置页 ---------- */

function cloudRelative(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return fmtDate(ts);
}

function cloudStatusLabel() {
  const st = cloudGetState();
  if (!st.code) return '';
  const bits = [];
  if (cloudBusy) bits.push('正在同步…');
  else bits.push(st.lastSyncAt ? `上次同步 ${cloudRelative(st.lastSyncAt)}` : '还没有同步成功过');
  if (cloudDirty) bits.push('本机有改动待上传');
  const sep = String(cloudLastResult).indexOf('|');
  const kind = sep < 0 ? '' : String(cloudLastResult).slice(0, sep);
  const note = sep < 0 ? '' : String(cloudLastResult).slice(sep + 1);
  if (note && (kind === 'error' || kind === 'warn') && !cloudBusy) bits.push(note);
  return bits.join(' · ');
}

/**
 * 状态就地刷新：后台一轮同步结束时，用户多半还停在设置页，
 * 整页重绘会把滚动位置弹回顶部，所以只改「同步状态」这一行、徽标和计数。
 * 找不到节点就算了——页面本来就没在设置视图，下次进设置页自然会重新生成。
 */
function cloudPaintStatus() {
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = value;
    // 只改文本会绕过页面级的翻译，这里补一次：英文界面下不能留一句中文在设置页里
    if (typeof applyLang === 'function') applyLang(el);
  };
  set('cloudStatus', cloudStatusLabel() || '就绪');
  set('cloudCounts', `${arrOf(customSets).length} 个练习集 · ${arrOf(history).length} 条记录 · ${arrOf(materials).length} 份资料`);
  const badge = document.getElementById('cloudBadge');
  if (badge) {
    badge.className = `badge ${cloudBusy || cloudDirty ? 'badge-muted' : 'badge-success'}`;
    const label = cloudBusy ? '同步中' : cloudDirty ? '待上传' : '已开启';
    badge.textContent = label;
    if (typeof applyLang === 'function') applyLang(badge);
  }
}

function cloudSettingsHtml() {
  const st = cloudGetState();
  if (!st.code) {
    return `
    <div class="settings-section">
      <h3>云端同步</h3>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">在手机和电脑之间同步学习数据</div>
          <div class="text-sm text-muted">生成一串工作空间码，在另一台设备输入同一串码：练习集与题目、资料的提取文字、作答记录、错题本和练习科目都会跟着走。不用注册账号，原始文件也不上传——上传的 PDF/Word 仍留在各自设备上。</div>
        </div>
        <div class="cloud-actions">
          <button class="btn btn-secondary" onclick="cloudGenerateCode()">生成工作空间码</button>
          <button class="btn btn-secondary" onclick="cloudEnterCode()">输入已有码</button>
        </div>
      </div>
      <p class="cloud-hint">同步内容在云端是明文保存的：拿到这串码就等于拿到这份数据，请不要把它发到公开的地方。</p>
    </div>`;
  }
  const counts = `${arrOf(customSets).length} 个练习集 · ${arrOf(history).length} 条记录 · ${arrOf(materials).length} 份资料`;
  return `
    <div class="settings-section">
      <h3>云端同步</h3>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">工作空间码</div>
          <div class="cloud-code" data-no-i18n>${esc(st.code)}</div>
          <div class="text-sm text-muted" id="cloudCounts">${counts}</div>
        </div>
        <div class="cloud-actions">
          <button class="btn btn-secondary" onclick="cloudCopyCode()">复制</button>
          <button class="btn btn-primary" onclick="cloudSyncNow()">立即同步</button>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">同步状态</div>
          <div class="text-sm text-muted" id="cloudStatus">${esc(cloudStatusLabel() || '就绪')}</div>
        </div>
        <span class="badge ${cloudBusy || cloudDirty ? 'badge-muted' : 'badge-success'}" id="cloudBadge">${cloudBusy ? '同步中' : cloudDirty ? '待上传' : '已开启'}</span>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">换一串码 / 停用这台设备</div>
          <div class="text-sm text-muted">输入另一串码会切到另一个空间；停用只影响本机，云端和其他设备的数据不会被删。</div>
        </div>
        <div class="cloud-actions">
          <button class="btn btn-secondary" onclick="cloudEnterCode()">换个码</button>
          <button class="btn btn-danger" onclick="cloudDisableSync()">停用</button>
        </div>
      </div>
      <p class="cloud-hint">在另一台设备输入同一串码即可接上。同步会把两端的改动并成一份，删除也会传播：一台设备上删掉的练习集，另一台下次同步后同样会消失。</p>
    </div>`;
}

/* ---------- 启动 ---------- */

function cloudStartTimers() {
  if (!cloudEnabled() || cloudHeartbeatTimer) return;
  cloudHeartbeatTimer = setInterval(() => void cloudHeartbeat(), CLOUD_HEARTBEAT_MS);
}

/**
 * 由 app.js 的 boot() 在最后调用：此时 customSets 这些全局量已经初始化完。
 * 监听器无条件挂上（它们自己会检查有没有码），因为在设置页里首次生成码时
 * 也需要同样的可见性唤醒和临走补发。
 */
function initCloudSync() {
  cloudState = cloudReadState();
  cloudWatching = true;
  cloudStartTimers();
  if (!cloudState.code) return;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !cloudEnabled()) return;
    if (cloudDirty) void cloudAutoSync();
    else void cloudHeartbeat();
  });
  // 关页面前沿走补一发小的：防抖窗口里没推出去的改动最值得救，大的交给下次开机
  window.addEventListener('pagehide', () => {
    if (!cloudEnabled() || !cloudDirty || cloudBusy) return;
    const fitted = cloudFitBudget(cloudNormalizeMerged(cloudBuildSnapshot()));
    if (!fitted.ok || cloudSnapshotBytes(fitted.snap) > CLOUD_KEEPALIVE_MAX_BYTES) return;
    void cloudCall('push', { code: cloudState.code, baseRev: cloudState.rev, payload: fitted.snap },
      { keepalive: true, timeoutMs: 5000 })
      .then((res) => {
        cloudState.rev = Number(res.rev) || cloudState.rev;
        cloudDirty = false;
        cloudSaveState();
      })
      .catch(() => { /* 临走这次本来就不保证送达 */ });
  });
  // 首屏不抢网：判题/出题状态和联动入站都要先跑
  setTimeout(() => void cloudRound({ manual: false }), 2500);
}
