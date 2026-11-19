// ========================================
// 函数入口。这里只做一件事：把「这次的运行时」交给 handler。
//
// 数据库客户端每个请求现取一份——凭据由平台注入在函数环境里，实例活了多久没人知道，
// 缓存在模块级就等于拿一份可能过期的钥匙一直开。createClient 在这个文件里 import，
// handler 与 sync 都不认识 supabase：本地回归注入假 store 就能跑同一段路由。
// ========================================

import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { handler } from './handler.ts';
import { createStore } from './database.ts';

Deno.serve((request: Request) => handler(request, {
  workspaces: createStore(request, createClient, (name) => Deno.env.get(name)),
}));
