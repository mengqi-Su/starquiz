// ========================================
// 云端同步的本机联调服务器
// ========================================
//
// 起两个端口、共用一份进程内数据库，于是「两台设备 + 一个云端」在这台机器上就能复现：
//   设备 A  http://127.0.0.1:4411/web/index.html
//   设备 B  http://localhost:4412/web/index.html
// 两个地址在浏览器眼里是两个源，localStorage / IndexedDB 各存各的——正好当两台设备用。
// Origin 校验放行 127.0.0.1 与 localhost，所以这条链路是「真闸门 + 真函数 + 假数据库」。
//
// 用法：node --disable-warning=ExperimentalWarning dev/sync-local-server.mjs [端口A] [端口B]
// 函数按 Deno 运行时写，这里用 Node 的类型剥离跑同一段代码（和 function-smoke 一样）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.Deno = { env: { get: (name) => process.env[name] ?? '' } };

const { handler } = await import('../functions/handler.ts');
const { createStore } = await import('../functions/database.ts');
const { fakeCreateClient, makeFakeTransport } = await import('./fake-cloud-db.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT_A = Number(process.argv[2] || 4411);
const PORT_B = Number(process.argv[3] || 4412);

// 站点网关会随请求注入实例号；database.ts 只认这个形状的 UUID，本地就补一个固定的
const FAKE_INSTANCE_ID = '00000000-0000-4000-8000-000000000001';
process.env.SUPABASE_URL = 'https://fake-db.invalid';
process.env.SUPABASE_ANON_KEY = 'local-fake-anon-key';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const cloud = makeFakeTransport();

function staticResponse(name, res) {
  const file = path.join(ROOT, name);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(file).pipe(res);
}

async function functionResponse(req, res) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  // 这一行是网关的活儿：本地没有网关，就得自己补上，否则数据层认定「不是从站点进来的」
  headers['x-instance-id'] = FAKE_INSTANCE_ID;
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readRaw(req);
  const request = new Request(`http://${req.headers.host || '127.0.0.1'}${req.url}`, {
    method: req.method,
    headers,
    body: body && body.length ? body : undefined
  });
  const out = await handler(request, {
    workspaces: createStore(request, fakeCreateClient, (name) => process.env[name] ?? '', cloud.transport)
  });
  const text = await out.text();
  const flat = {};
  out.headers.forEach((value, key) => { flat[key] = value; });
  res.writeHead(out.status, flat);
  res.end(text);
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serve(port) {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'index.html';
    if (name.startsWith('functions/')) {
      void functionResponse(req, res).catch((error) => {
        console.error('[sync-local] 函数分支异常', error);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: { code: 'local_server_error', message: String(error && error.message) } }));
      });
      return;
    }
    staticResponse(name, res);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`  设备 ${port === PORT_A ? 'A' : 'B'}: http://${port === PORT_A ? '127.0.0.1' : 'localhost'}:${port}/web/index.html`);
  });
  return server;
}

console.log('starquiz 云端同步本机联调（假数据库，真函数）');
const servers = [serve(PORT_A), serve(PORT_B)];
console.log(`  云端里现有的工作空间：${cloud.rows.size} 个（进程内，重启即空）`);

const shutdown = () => servers.forEach((s) => s.close());
process.on('SIGINT', () => { shutdown(); process.exit(0); });
