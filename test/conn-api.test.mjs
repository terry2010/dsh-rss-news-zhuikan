/** conn-api 生产表面测试：capture-and-reexpose 的命名空间翻译、Request/Response
 *  适配正确性、方法收紧（POST-only/GET-only/混合）、sec-fetch-site 与
 *  JSON content-type 防线、静态透传过滤。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { ZkDb } = await import('../lib/db.js')
const { mountUi } = await import('../lib/ui.js')
const { fakeWsCapture, mountCapturedConn, mountCapturedStatic } = await import('../lib/conn-api.js')

const NS = '/api/rss-news-zhuikan'
const tmp = () => mkdtempSync(join(tmpdir(), 'zk-conn-'))

const mkEnv = () => {
  const dir = tmp()
  const db = new ZkDb(dir)
  const { ws, captured } = fakeWsCapture()
  mountUi(ws, {
    db, log: { info() {}, warn() {} },
    startPreview: () => 1,
    jobStatus: () => undefined,
    syncSources: async () => {},
    kickSite: () => {},
    reanalyze: async () => ({ ok: true }),
    llmReady: () => true,
    llmTest: async () => ({ ok: true, route: 'p/m' }),
    fetchTest: async () => ({ ok: true }),
    openAuth: async () => true,
  })
  const routes = []
  const conn = { fetch: { register: (r) => { routes.push(r); return async () => {} } } }
  mountCapturedConn(conn, captured)
  const call = async (method, path, body, extraHeaders = {}) => {
    const pathname = path.split('?')[0]
    const route = routes.find((r) => r.path === `${NS}${pathname}`)
    if (!route) return { statusCode: 404, body: 'route not registered' }
    const headers = { ...extraHeaders }
    let payload
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body) }
    const res = await route.fetch(new Request(`http://x${NS}${path}`, { method, headers, body: payload }))
    return { statusCode: res.status, body: await res.text(), headers: res.headers }
  }
  return { db, call, captured, routes }
}

test('conn: 命名空间翻译——全部 /api 捕获路由重暴露于 /api/rss-news-zhuikan', async () => {
  const { captured, routes } = mkEnv()
  const apiCaptured = captured.filter((r) => r.path.startsWith('/dsh-rss-news-zhuikan/api'))
  assert.ok(apiCaptured.length >= 10, `expect >=10 api routes captured, got ${apiCaptured.length}`)
  assert.equal(routes.length, apiCaptured.length, 'conn 注册数 = api 捕获数')
  for (const r of routes) assert.ok(r.path.startsWith(NS), `translated path must use new ns: ${r.path}`)
  assert.ok(!routes.some((r) => r.path.includes('dsh-rss-news-zhuikan')), 'no legacy prefix in conn routes')
})

test('conn: 静态路由不进入 conn——只 /api 翻译', async () => {
  const { captured, routes } = mkEnv()
  const statics = captured.filter((r) => !r.path.includes('/api/'))
  assert.ok(statics.length >= 3, 'static captured')
  for (const s of statics) assert.ok(!routes.some((r) => r.path === s.path), 'static must not be on conn')
})

test('conn: GET /sites 适配正确性——status/json body/handler 逻辑到达', async () => {
  const { db, call } = mkEnv()
  db.addSite('https://x.com/l', '站', '{"type":"css","item":"li","map":{"title":"a"}}')
  const res = await call('GET', '/sites')
  assert.equal(res.statusCode, 200)
  const out = JSON.parse(res.body)
  assert.equal(out.ok, true)
  assert.equal(out.llmReady, true)
  assert.equal(out.sites.length, 1)
  assert.match(res.headers.get('content-type') || '', /application\/json/)
})

test('conn: query 透传——/items?site_id 过滤到达 handler', async () => {
  const { db, call } = mkEnv()
  const id = db.addSite('https://x.com/l', '站', '{}')
  const row = { site_id: id, dedupe_key: `${id}:id:1`, title: 't', link: null, pub_time: null, pub_ts: null, views: null, category: null, region: null, extra_json: null, first_seen: new Date().toISOString() }
  db.insertItem(row)
  const res = await call('GET', `/items?site_id=${id}`)
  assert.equal(JSON.parse(res.body).items.length, 1)
  const empty = await call('GET', '/items?site_id=999')
  assert.equal(JSON.parse(empty.body).items.length, 0)
})

test('conn: POST body 往返——/terms 增词落库并回读', async () => {
  const { db, call } = mkEnv()
  const res = await call('POST', '/terms', { term: '关键词甲' })
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  assert.ok(db.terms().some((t) => t.term === '关键词甲'), 'body must reach handler through adaptation')
})

test('conn: POST-only 收紧——preview/site-op/open-auth/llm-test/fetch-test GET 一律 405', async () => {
  const { call } = mkEnv()
  for (const p of ['/preview', '/site/add', '/site/op', '/open-auth?url=https%3A%2F%2Fx.com', '/llm-test', '/fetch-test?url=https%3A%2F%2Fx.com']) {
    const res = await call('GET', p)
    assert.equal(res.statusCode, 405, `GET ${p} must be 405`)
  }
})

test('conn: GET-only 收紧——只读端点 POST 一律 405', async () => {
  const { call } = mkEnv()
  for (const p of ['/sites', '/items', '/hits', '/preview-status?id=1']) {
    const res = await call('POST', p, {})
    assert.equal(res.statusCode, 405, `POST ${p} must be 405`)
  }
})

test('conn: 混合端点 terms GET/POST 均通', async () => {
  const { call } = mkEnv()
  assert.equal((await call('GET', '/terms')).statusCode, 200)
  assert.equal((await call('POST', '/terms', { term: 'x' })).statusCode, 200)
})

test('conn: sec-fetch-site cross-site/same-site 403，same-origin/无头放行', async () => {
  const { call } = mkEnv()
  assert.equal((await call('GET', '/sites', undefined, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal((await call('GET', '/sites', undefined, { 'sec-fetch-site': 'same-site' })).statusCode, 403)
  assert.equal((await call('GET', '/sites', undefined, { 'sec-fetch-site': 'same-origin' })).statusCode, 200)
  assert.equal((await call('GET', '/sites')).statusCode, 200, 'Electron IPC 无此头必须放行')
})

test('conn: POST 缺 JSON content-type 403', async () => {
  const { routes } = mkEnv()
  const route = routes.find((r) => r.path === `${NS}/terms`)
  const res = await route.fetch(new Request(`http://x${NS}/terms`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }))
  assert.equal(res.status, 415)
})

test('conn: mountCapturedStatic 只透传非 /api 路由', async () => {
  const { captured } = mkEnv()
  const passed = []
  const realWs = { register: (o) => { passed.push(o); return () => {} } }
  mountCapturedStatic(realWs, captured)
  assert.ok(passed.length >= 3)
  assert.ok(passed.every((r) => !r.path.includes('/api/')), 'static passthrough must filter api routes')
})

test('conn: handler 抛错兜底 500 而非悬挂', async () => {
  const dir = tmp()
  const db = new ZkDb(dir)
  const { ws, captured } = fakeWsCapture()
  mountUi(ws, {
    db: { sites: () => { throw new Error('db exploded') }, items: () => [], hits: () => [], terms: () => [], itemCount: () => 0 },
    log: { info() {}, warn() {} },
    startPreview: () => 1, jobStatus: () => undefined, syncSources: async () => {}, kickSite: () => {},
    reanalyze: async () => ({ ok: true }), llmReady: () => true,
  })
  const routes = []
  mountCapturedConn({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, captured)
  const route = routes.find((r) => r.path === `${NS}/sites`)
  const res = await route.fetch(new Request(`http://x${NS}/sites`))
  assert.equal(res.status, 500)
  assert.match(await res.text(), /db exploded/)
})

test('conn: 静态穿越——`..` 被剥离落 web 目录内（源码不外泄）', async () => {
  const { captured } = mkEnv()
  const passed = []
  mountCapturedStatic({ register: (o) => { passed.push(o); return () => {} } }, captured)
  const st = passed.find((r) => r.kind === 'prefix')
  const mkRes = () => ({ statusCode: 0, body: '', setHeader() {}, end(b) { this.body = String(b ?? '') } })
  const res = mkRes()
  await st.handler({ method: 'GET', url: '/dsh-rss-news-zhuikan/web/../ui.js', headers: {}, on() {} }, res)
  assert.equal(res.statusCode, 404, '穿越剥离后 web/ui.js 不存在 → 404；若未剥离会命中 lib/ui.js 泄露源码')
})
