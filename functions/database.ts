// ========================================
// 云端同步的数据层（站点数据库里的 app.sync_workspaces）
//
// 浏览器不认识数据库，也不该认识：所有读写只能从云函数这条路走。这个文件负责三件事——
//   1. 从每次请求的运行时环境里现取一个数据库客户端（凭据是平台注入的 SUPABASE_URL /
//      SUPABASE_ANON_KEY，加上随请求进来的实例号 x-instance-id）；实例是长的，
//      把客户端缓存在模块级会一直用一份过期凭据。
//   2. 把出站请求钉死在「本站数据库的 /rest/v1」上。环境变量给错地址、被人改成别的域名时，
//      宁可同步失败，也不能把 apikey 顺路送到别人的服务器上。
//   3. 只暴露三个动作：读一份快照、新建一份快照、按版本号换掉一份快照。
//      版本号换掉那一步是原子的——数据库自己判断「你以为的当前版本还成立吗」，
//      所以两台设备同时上传时，一定有一台拿到冲突而不是把另一台覆盖掉。
//
// createClient 由入口文件注入，不是这里 import：本地回归能用假客户端跑同一段代码，
// 也免得这个文件绑死某个 npm 包。
// ========================================

export type WorkspaceRow = {
  rev: number;
  updatedAt: string;
  payload: unknown;
};

/** 'conflict' 是业务结果（有人先写了 / 这个码已经有人占了），'failed' 才是数据库没答上话。 */
export type WriteOutcome = 'ok' | 'conflict' | 'failed';

export type WorkspaceStore = {
  read(code: string): Promise<WorkspaceRow | null>;
  create(code: string, payload: unknown): Promise<WriteOutcome>;
  replaceIfRev(code: string, baseRev: number, payload: unknown): Promise<WriteOutcome>;
};

const TABLE = 'sync_workspaces';
const INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNIQUE_VIOLATION = '23505';

type SupabaseClient = any;
type CreateClient = (url: string, key: string, options: Record<string, unknown>) => SupabaseClient;

function nowStamp(): string {
  return new Date().toISOString();
}

/**
 * 出站请求的唯一一条路。返回 null 表示这一趟不该发出去：
 * 目标不是本站数据库、路径不是 REST 接口、或者干脆没有数据库客户端可用。
 */
function makeRoutedFetch(origin: URL, tenant: string, anonKey: string, transport: typeof fetch) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const outgoing = new Request(input as RequestInfo, init);
    const url = new URL(outgoing.url);
    if (url.origin !== origin.origin) throw new Error('database_endpoint_out_of_scope');
    if (url.username || url.password || url.hash || /[%\\]/.test(url.pathname)) throw new Error('database_endpoint_out_of_scope');
    if (!(url.pathname === '/rest/v1' || url.pathname.startsWith('/rest/v1/'))) throw new Error('database_endpoint_out_of_scope');

    const headers = new Headers(outgoing.headers);
    headers.delete('x-qsites-origin');
    headers.delete('cookie');
    headers.delete('x-instance-id');
    headers.set('x-instance-id', tenant);
    headers.set('apikey', anonKey);
    headers.set('authorization', `Bearer ${anonKey}`);
    const result = await transport(new Request(outgoing, { headers, redirect: 'manual', credentials: 'omit' }));
    // 重定向会把 apikey 带向另一个域名：到这里就断，不让客户端跟着走
    if (result.status >= 300 && result.status < 400) {
      await result.body?.cancel().catch(() => {});
      throw new Error('database_endpoint_redirected');
    }
    return result;
  };
}

/**
 * 每个请求建一个 store。任何一种前提不满足都返回 null——调用方把它翻成 503，
 * 而不是拿一个半配置好的客户端去跑，然后报出一条看不懂的错。
 * 数据库没开、平台没注入凭据、请求不是从站点网关进来的（本地跑函数就是这种），都走这里。
 */
export function createStore(
  request: Request,
  createClient: CreateClient | null | undefined,
  env: (name: string) => string | undefined,
  transport: typeof fetch = globalThis.fetch,
): WorkspaceStore | null {
  if (!createClient) return null;
  const tenant = request.headers.get('x-instance-id') || '';
  if (!INSTANCE_ID.test(tenant)) return null;

  const rawUrl = (env('SUPABASE_URL') || '').trim();
  const anonKey = (env('SUPABASE_ANON_KEY') || '').trim();
  let origin: URL;
  try {
    origin = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(origin.protocol)) return null;
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') return null;
  if (!anonKey) return null;

  const client = createClient(origin.origin, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: makeRoutedFetch(origin, tenant, anonKey, transport) },
  });

  return {
    async read(code) {
      const { data, error } = await client
        .from(TABLE)
        .select('rev,payload,updated_at')
        .eq('code', code)
        .limit(1);
      if (error || !Array.isArray(data) || !data.length) return null;
      const row = data[0] as Record<string, unknown>;
      const rev = Number(row.rev);
      if (!Number.isSafeInteger(rev) || rev < 1) return null;
      return { rev, updatedAt: String(row.updated_at || ''), payload: row.payload ?? null };
    },

    async create(code, payload) {
      const { error } = await client
        .from(TABLE)
        .insert({ code, payload, rev: 1, updated_at: nowStamp() });
      if (!error) return 'ok';
      // 主键撞车是「这个码已经有人用了」，是正常业务结果；其余才是数据库没答上话。
      if (String(error.code || '') === UNIQUE_VIOLATION) return 'conflict';
      return 'failed';
    },

    async replaceIfRev(code, baseRev, payload) {
      // 版本条件是这条写的一部分，不是先查后写：并发的两台设备里最多有一台能对上。
      const { data, error } = await client
        .from(TABLE)
        .update({ payload, rev: baseRev + 1, updated_at: nowStamp() })
        .eq('code', code)
        .eq('rev', baseRev)
        .select('rev');
      if (error) return 'failed';
      const rows = Array.isArray(data) ? data : [];
      return rows.length ? 'ok' : 'conflict';
    },
  };
}
