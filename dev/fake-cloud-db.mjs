// ========================================
// 本机联调用的「假云端」
// ========================================
//
// 目的：在没有站点数据库的机器上，把整条同步链路当真的跑一遍。
// 真跑到哪一层：
//   浏览器 sync.js → HTTP → functions/handler.ts（真）
//                   → requestGuard.ts 同源与额度（真）
//                   → sync.ts 快照白名单与版本裁决（真）
//                   → database.ts 三个动作与 routedFetch 换头（真）
//                   → supabase-js（替身：这里按它的 REST 拼法自己拼 URL）
//                   → PostgREST / 数据库（替身：进程内的一个 Map）
//
// 为什么要替身而不是干脆 mock 掉 store：sync-smoke.mjs 已经证明「传进去的 query 长什么样」，
// 而这里要证明的是「那条 query 真能读出/换成一份数据」——只有让 database.ts 走完整的
// URL 拼装 + fetch，才能把它对 PostgREST 语义的假设（主键冲突 409/23505、
// PATCH 带版本条件时命中 0 行）一并验掉。两个假客户端各管一头，别混用。
//
// 这只在本地跑：不连站点数据库，也不需要任何凭据。

/** 与 functions/database.ts 里约定的表名一致。 */
const TABLE = 'sync_workspaces';

/**
 * supabase-js 的替身：只实现 database.ts 用到的那三个动作，
 * 但拼出来的 URL、方法、Prefer 头和 PostgREST 的返回解析都按真客户端的样子来。
 */
export function fakeCreateClient(url, _key, options) {
  const fetchImpl = options && options.global && options.global.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fakeCreateClient 需要注入 fetch（routedFetch 那一条路）');
  const base = String(url).replace(/\/+$/, '');

  class Builder {
    constructor(table) {
      this.table = table;
      this.selectCols = null;
      this.filters = [];
      this.limitN = 0;
      this.method = 'GET';
      this.body = null;
      this.wantsRepresentation = false;
    }

    select(cols = '*') {
      this.selectCols = cols;
      // insert/update 之后链式 select = 要回读改到的行（Prefer: return=representation）
      if (this.method === 'POST' || this.method === 'PATCH') this.wantsRepresentation = true;
      return this;
    }

    eq(column, value) {
      this.filters.push([column, value]);
      return this;
    }

    limit(n) {
      this.limitN = Number(n) || 0;
      return this;
    }

    insert(row) {
      this.method = 'POST';
      this.body = row;
      return this;
    }

    update(row) {
      this.method = 'PATCH';
      this.body = row;
      return this;
    }

    // database.ts 直接 await 这条链，所以链尾要能被 await
    then(onFulfilled, onRejected) {
      return this.execute().then(onFulfilled, onRejected);
    }

    async execute() {
      const params = new URLSearchParams();
      if (this.selectCols && this.method !== 'POST') params.set('select', this.selectCols);
      this.filters.forEach(([column, value]) => params.set(column, `eq.${String(value)}`));
      if (this.method === 'GET' && this.limitN) params.set('limit', String(this.limitN));
      const query = params.toString();
      const headers = { 'Content-Type': 'application/json' };
      if (this.method === 'POST' || this.method === 'PATCH') {
        // PostgREST 靠 Prefer 决定「写完还回不回数据」：真客户端也是这么发的
        headers.Prefer = this.wantsRepresentation ? 'return=representation' : 'return=minimal';
      }
      let res = null;
      try {
        res = await fetchImpl(`${base}/rest/v1/${this.table}${query ? `?${query}` : ''}`, {
          method: this.method,
          headers,
          body: this.body === null ? undefined : JSON.stringify(this.body),
        });
      } catch (error) {
        return { data: null, error: { code: 'transport', message: (error && error.message) || '数据库没答上话' } };
      }
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (!res.ok) {
        const detail = parsed && typeof parsed === 'object' ? parsed : {};
        return {
          data: null,
          error: { code: String(detail.code || res.status), message: String(detail.message || `HTTP ${res.status}`) },
        };
      }
      return { data: parsed === null ? null : parsed, error: null };
    }
  }

  return { from: (table) => new Builder(table) };
}

/**
 * PostgREST + 数据库的替身：一张 Map，code 是主键，PATCH 的条件写在 query 里。
 * 两个浏览器上下文各连一个端口、共用同一份 Map，就得到「两台设备、一个云端」。
 */
export function makeFakeTransport() {
  const rows = new Map();

  const matches = (row, params) => {
    for (const [column, condition] of params.entries()) {
      if (column === 'select' || column === 'limit' || column === 'order') continue;
      const operator = condition.slice(0, 3);
      const wanted = condition.slice(3);
      if (operator !== 'eq.') return false;
      if (String(row[column]) !== wanted) return false;
    }
    return true;
  };

  const project = (row, cols) => {
    if (!cols || cols === '*') return { ...row };
    const out = {};
    cols.split(',').forEach((name) => {
      const key = name.trim();
      if (key && key in row) out[key] = row[key];
    });
    return out;
  };

  const reply = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });

  const transport = async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== `/rest/v1/${TABLE}`) return reply(404, { code: '404P000', message: `unknown relation ${url.pathname}` });
    const params = url.searchParams;
    const method = request.method.toUpperCase();

    if (method === 'GET') {
      const found = [];
      rows.forEach((row) => { if (matches(row, params)) found.push(project(row, params.get('select'))); });
      const limit = Number(params.get('limit')) || 0;
      return reply(200, limit ? found.slice(0, limit) : found);
    }

    if (method === 'POST') {
      const row = await request.json();
      const code = String(row.code ?? '');
      if (!code) return reply(400, { code: '22P02', message: 'missing code' });
      if (rows.has(code)) {
        // PostgREST 对唯一键冲突给 409 + 23505，database.ts 靠这个码区分「被占了」和「没答上话」
        return reply(409, { code: '23505', message: `duplicate key value violates unique constraint "${TABLE}_pkey"` });
      }
      rows.set(code, { code, payload: row.payload ?? null, rev: Number(row.rev) || 1, updated_at: row.updated_at || '' });
      const prefer = String(request.headers.get('Prefer') || '');
      if (prefer.includes('representation')) {
        return reply(201, [project(rows.get(code), params.get('select'))]);
      }
      return reply(201, null);
    }

    if (method === 'PATCH') {
      const patch = await request.json();
      const hit = [];
      rows.forEach((row, code) => {
        if (!matches(row, params)) return;
        const next = { ...row, ...patch };
        rows.set(code, next);
        hit.push(project(next, params.get('select')));
      });
      // 条件没命中任何行时 PostgREST 返回 200 + 空数组：版本对不上就是一份没改，
      // database.ts 正是按「改到的行数」判冲突的
      return reply(200, hit);
    }

    if (method === 'DELETE') {
      const gone = [];
      rows.forEach((row, code) => { if (matches(row, params)) { rows.delete(code); gone.push(code); } });
      return reply(200, gone);
    }

    return reply(405, { code: '405', message: 'method not allowed' });
  };

  return { transport, rows };
}
