// ========================================
// 云端同步的业务层：两个 POST 口子，一份快照
//
//   POST /sync/pull  {code}                      -> {found, rev, updatedAt, payload}
//   POST /sync/push  {code, baseRev, payload}    -> {rev, updatedAt} | 409 sync_conflict
//
// 这里没有「用户」这个概念，只有工作空间码：一串只能由用户自己生成或输入的随机小写字母数字，
// 拿到码就等于拿到那份数据。所以码要够长（16 位起，穷举不成立），响应里绝不返回别人的码，
// 也不支持「列出所有码」这种查询——路由只认精确匹配的那一行。
//
// 快照由浏览器拼、浏览器解析，服务端只做四件事：认码、认版本、把体积钉在天花板上、
// 把不认识字段丢掉再落库。深一层的题目结构校验留给前端那套 sanitize*——它本来就是唯一一份
// 判断，服务端再抄一遍只会在两边不同步的时候把合法数据判成非法。
// ========================================

import type { WorkspaceStore } from './database.ts';

/** 一次同步的快照天花板：正常全科资料 + 题库也远不到这里，超了就是有人在往接口灌东西。 */
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

const CODE_RE = /^[a-z0-9]{16,40}$/;
const SNAPSHOT_VERSION = 1;
// 2020-01-01：比这个还早的 savedAt 不可能是「刚存的一份快照」
const MIN_SAVED_AT = 1577836800000;

const LIST_LIMITS: Record<string, number> = {
  sets: 400,
  history: 200,
  subjects: 200,
  materials: 400,
};
const LINK_LIMIT = 400;
const TOMBSTONE_LIMIT = 2000;

class SnapshotError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(headers || {}),
    },
  });
}

function fail(code: string, message: string, status = 400): Response {
  return json({ ok: false, error: { code, message } }, status);
}

/** 工作空间码进门先过这一关：格式不对就是不对，不去查库，也不告诉调用方差在哪。 */
export function validateCode(raw: unknown): string {
  const code = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!CODE_RE.test(code)) {
    throw new SnapshotError('invalid_code', '工作空间码格式不对：应该是 16 到 40 位小写字母或数字。');
  }
  return code;
}

function countEntries(value: unknown): number {
  return value && typeof value === 'object' ? Object.keys(value as Record<string, unknown>).length : 0;
}

/**
 * 只认识这些字段，其余一律不带进数据库。数组按各自上限截断——截断是防御，不是业务：
 * 前端拼快照时本来就有更严的限制，走到这里还超，说明这份 body 不是正常客户端发出来的。
 */
export function normalizeSnapshot(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SnapshotError('bad_snapshot', '同步数据格式不对。');
  }
  const source = raw as Record<string, unknown>;
  const savedAt = Number(source.savedAt);
  if (!Number.isSafeInteger(savedAt) || savedAt < MIN_SAVED_AT || savedAt > Date.now() + 86400000) {
    throw new SnapshotError('bad_snapshot', '同步数据里的保存时间不对。');
  }

  const snapshot: Record<string, unknown> = { schemaVersion: SNAPSHOT_VERSION, savedAt };
  for (const [key, limit] of Object.entries(LIST_LIMITS)) {
    const list = Array.isArray(source[key]) ? source[key] : [];
    if (list.length > limit) {
      throw new SnapshotError('snapshot_too_large', `同步数据里 ${key} 超出上限（${limit} 条）。`, 413);
    }
    snapshot[key] = list;
  }

  const links = source.planLinks && typeof source.planLinks === 'object' && !Array.isArray(source.planLinks)
    ? source.planLinks as Record<string, unknown>
    : {};
  const linkMap = links.links && typeof links.links === 'object' && !Array.isArray(links.links)
    ? links.links as Record<string, unknown>
    : {};
  if (countEntries(linkMap) > LINK_LIMIT) {
    throw new SnapshotError('snapshot_too_large', `同步数据里的考点联动超出上限（${LINK_LIMIT} 条）。`, 413);
  }
  snapshot.planLinks = { schemaVersion: Number(links.schemaVersion) || SNAPSHOT_VERSION, links: linkMap };

  // 删除记录：谁在什么时候删了哪个练习集/科目/资料。合并时靠它压住「另一台设备上还留着的那份」，
  // 否则一台删掉的练习集会被另一台的下一次上传原样带回来。
  const deleted = source.deleted && typeof source.deleted === 'object' && !Array.isArray(source.deleted)
    ? source.deleted as Record<string, unknown>
    : {};
  const tombstones: Record<string, unknown> = {};
  for (const kind of ['sets', 'subjects', 'materials']) {
    const bucket = deleted[kind] && typeof deleted[kind] === 'object' && !Array.isArray(deleted[kind])
      ? deleted[kind] as Record<string, unknown>
      : {};
    if (countEntries(bucket) > TOMBSTONE_LIMIT) {
      throw new SnapshotError('snapshot_too_large', `删除记录超出上限（${TOMBSTONE_LIMIT} 条）。`, 413);
    }
    tombstones[kind] = bucket;
  }
  snapshot.deleted = tombstones;

  snapshot.wrongBank = source.wrongBank && typeof source.wrongBank === 'object' && !Array.isArray(source.wrongBank)
    ? source.wrongBank
    : { version: 2, bySet: {} };

  // 「清空练习记录」的时间戳：合并时它压得住另一台设备还留着的老记录，
  // 否则这边刚清空，那边一次上传就把 200 条记录全带回来。
  const clearedAt = Number(source.recordsClearedAt);
  snapshot.recordsClearedAt = Number.isSafeInteger(clearedAt) && clearedAt > 0 && clearedAt <= Date.now() + 86400000
    ? clearedAt
    : 0;

  const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length;
  if (bytes > MAX_SNAPSHOT_BYTES) {
    throw new SnapshotError('snapshot_too_large', `同步数据过大（上限 ${Math.floor(MAX_SNAPSHOT_BYTES / 1024 / 1024)} MB）。`, 413);
  }
  return snapshot;
}

/** 请求体里带码就认，没带就当错误；两种情况都不泄露库里有没有别的码。 */
function codeFrom(body: Record<string, unknown>): string {
  return validateCode(body.code);
}

async function handlePull(store: WorkspaceStore, body: Record<string, unknown>): Promise<Response> {
  const code = codeFrom(body);
  const row = await store.read(code);
  if (!row) {
    return json({ ok: true, found: false, rev: 0, updatedAt: '', payload: null });
  }
  return json({ ok: true, found: true, rev: row.rev, updatedAt: row.updatedAt, payload: row.payload });
}

async function handlePush(store: WorkspaceStore, body: Record<string, unknown>): Promise<Response> {
  const code = codeFrom(body);
  const baseRev = Number(body.baseRev);
  if (!Number.isSafeInteger(baseRev) || baseRev < 0) {
    throw new SnapshotError('invalid_revision', '同步版本号不对，请刷新后重试。');
  }
  const payload = normalizeSnapshot(body.payload);
  const current = await store.read(code);

  // 码还没被占用：baseRev 必须是 0，否则客户端以为自己已经有了一个版本。
  if (!current) {
    if (baseRev !== 0) {
      return fail('sync_conflict', '云端还没有这份数据，但你的版本对不上。请先在设置里点一次「立即同步」。', 409);
    }
    const outcome = await store.create(code, payload);
    if (outcome === 'failed') return fail('sync_unavailable', '云端同步暂时不可用，请稍后再试。', 503);
    if (outcome === 'conflict') {
      // 有人在我们读的这一瞬间占用了同一个码：不重试写入，把冲突交回客户端重新拉一次。
      return fail('sync_conflict', '这个工作空间码刚刚被占用了，请重新同步。', 409);
    }
    return json({ ok: true, rev: 1, created: true });
  }

  if (current.rev !== baseRev) {
    // 只报版本号，不报别人的数据：冲突时客户端要的是「先拉再合」，不是这里的快照。
    return json(
      { ok: false, error: { code: 'sync_conflict', message: '云端已有更新的版本，正在合并。' }, current: { rev: current.rev, updatedAt: current.updatedAt } },
      409,
    );
  }

  const outcome = await store.replaceIfRev(code, baseRev, payload);
  if (outcome === 'failed') return fail('sync_unavailable', '云端同步暂时不可用，请稍后再试。', 503);
  if (outcome === 'conflict') {
    return json(
      { ok: false, error: { code: 'sync_conflict', message: '云端已有更新的版本，正在合并。' }, current: null },
      409,
    );
  }
  return json({ ok: true, rev: baseRev + 1, created: false });
}

/**
 * 路由分发：handler 已经确认过 POST、同源与 sync 额度，这里只管读 body 与业务结果。
 * 数据库没配好时（本地跑、平台凭据缺失）统一 503，错误码和别的 503 区分开，
 * 前端才能说一句人话而不是「服务暂时不可用」。
 */
export async function handleSync(
  path: string,
  request: Request,
  store: WorkspaceStore | null,
  readBody: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>,
): Promise<Response> {
  if (!store) return fail('sync_unavailable', '云端同步还没在这个站点启用。', 503);
  let body: Record<string, unknown>;
  try {
    // 快照本身 4 MB，再加包装：闸门按字节封顶，超限的 body 连解析都不会发生。
    body = await readBody(request, MAX_SNAPSHOT_BYTES + 256 * 1024);
  } catch (error) {
    if (error instanceof SnapshotError) return fail(error.code, error.message, error.status);
    throw error;
  }
  try {
    if (path.endsWith('/sync/pull')) return await handlePull(store, body);
    if (path.endsWith('/sync/push')) return await handlePush(store, body);
  } catch (error) {
    if (error instanceof SnapshotError) return fail(error.code, error.message, error.status);
    throw error;
  }
  return fail('not_found', '接口不存在', 404);
}
