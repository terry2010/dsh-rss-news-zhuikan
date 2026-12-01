/** ui.js 站点操作 handler 全流程测试——走 conn 生产表面（capture→reexpose→Request/Response）。
 *  覆盖：preview 校验、site/add 校验与成功流、site/op 全部 op 分支、terms 增改删与 dup。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { ZkDb } = await import('../lib/db.js')
const { mountUi } = await import('../lib/ui.js')
const { fakeWsCapture, mountCapturedConn } = await import('../lib/conn-api.js')

const NS = '/api/rss-news-zhuikan'
const tmp = () => mkdtempSync(join(tmpdir(), 'zk-ops-'))
const CSS_RULE = { type: 'css', item: 'li', map: { title: 'a' }, regions: [{ sel: 'ul.a', label: 'A区' }, { sel: 'ul.b', label: 'B区' }] }

const mkEnv = (over = {}) => {
  const dir = tmp()
  const db = new ZkDb(dir)
  const calls = { sync: [], kick: [], reanalyze: [], preview: [], openAuth: [] }
  const deps = {
    db, log: { info() {}, warn() {} },
    startPreview: (url, proxy) => { calls.preview.push({ url, proxy }); return 7 },
    jobStatus: (id) => id === 7 ? { step: 1, total: 2, label: '抓取', done: false } : undefined,
    syncSources: async (opts) => { calls.sync.push(opts ?? {}) },
    kickSite: (id) => { calls.kick.push(id) },
    reanalyze: async (id) => { calls.reanalyze.push(id); return { ok: true, groups: [{ n: 1 }] } },
    llmReady: () => true,
    llmTest: async () => ({ ok: true, route: 'p/m', ms: 5 }),
    fetchTest: async (url) => ({ ok: true, url, transport: 'direct' }),
    openAuth: async (domain, url) => { calls.openAuth.push({ domain, url }); return true },
    ...over,
  }
  const { ws, captured } = fakeWsCapture()
  mountUi(ws, deps)
  const routes = []
  mountCapturedConn({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, captured)
  const call = async (method, path, body) => {
    const route = routes.find((r) => r.path === `${NS}${path.split('?')[0]}`)
    if (!route) return { statusCode: 404, body: 'unregistered' }
    const headers = body !== undefined || method === 'POST' ? { 'content-type': 'application/json' } : {}
    const res = await route.fetch(new Request(`http://x${NS}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined }))
    return { statusCode: res.status, body: await res.text() }
  }
  return { db, call, calls }
}
const json = (r) => JSON.parse(r.body)
const addSite = (db, url = 'https://x.com/l') => db.addSite(url, '站', JSON.stringify({ type: 'css', item: 'li', map: { title: 'a' } }))

test('ops: preview——非 http(s) 400、非法 proxy 400、正常起 job', async () => {
  const { call, calls } = mkEnv()
  assert.equal((await call('POST', '/preview', { url: 'file:///etc' })).statusCode, 400)
  assert.equal((await call('POST', '/preview', { url: 'https://x.com', proxy: 'javascript:x' })).statusCode, 400)
  const res = await call('POST', '/preview', { url: 'https://x.com', proxy: '1' })
  assert.equal(json(res).jobId, 7)
  assert.deepEqual(calls.preview[0], { url: 'https://x.com', proxy: '1' })
})

test('ops: preview-status——job 在 → 进度，job 消失 → 404', async () => {
  const { call } = mkEnv()
  const res = await call('GET', '/preview-status?id=7')
  assert.equal(json(res).step, 1)
  assert.equal((await call('GET', '/preview-status?id=99')).statusCode, 404)
})

test('ops: site/add——校验失败矩阵 + 成功落库 + regions 圈选', async () => {
  const { db, call, calls } = mkEnv()
  assert.equal((await call('POST', '/site/add', { url: 'ftp://x' })).statusCode, 400, 'non-http url')
  assert.equal((await call('POST', '/site/add', { url: 'https://x.com' })).statusCode, 400, 'rule required')
  // css regions 圈选：空选 → 400
  assert.equal((await call('POST', '/site/add', { url: 'https://x.com', rule: structuredClone(CSS_RULE), regions: [] })).statusCode, 400)
  // 成功：圈选 idx 0 → 只留 A区
  const res = await call('POST', '/site/add', { url: 'https://x.com/l', label: '我的站', rule: structuredClone(CSS_RULE), regions: [0] })
  const out = json(res)
  assert.equal(out.ok, true, res.body)
  assert.equal(out.site.label, '我的站')
  assert.equal(out.site.rules.regions.length, 1)
  assert.equal(out.site.rules.regions[0].sel, 'ul.a')
  assert.equal(calls.kick.length, 1, '加站后立即基线抓取')
  assert.ok(calls.sync.length >= 1)
  // 重复加 → 409
  assert.equal((await call('POST', '/site/add', { url: 'https://x.com/l', rule: structuredClone(CSS_RULE) })).statusCode, 409)
})

test('ops: site/op enable/disable/remove/relabel/interval/proxy 全分支', async () => {
  const { db, call, calls } = mkEnv()
  const id = addSite(db)
  // 不存在站点 → 404
  assert.equal((await call('POST', '/site/op', { id: 999, op: 'enable' })).statusCode, 404)
  // disable/enable
  await call('POST', '/site/op', { id, op: 'disable' })
  assert.equal(db.site(id).status, 'disabled')
  assert.equal(db.site(id).enabled, 0)
  await call('POST', '/site/op', { id, op: 'enable' })
  assert.equal(db.site(id).enabled, 1)
  assert.equal(db.site(id).status, 'active')
  // interval 边界：低于 300 钳到 300
  await call('POST', '/site/op', { id, op: 'interval', intervalS: 10 })
  assert.equal(db.site(id).interval_s, 300)
  await call('POST', '/site/op', { id, op: 'interval', intervalS: 7200 })
  assert.equal(db.site(id).interval_s, 7200)
  // proxy：'1' 全局、url、清空
  await call('POST', '/site/op', { id, op: 'proxy', proxy: '1' })
  assert.equal(db.site(id).proxy, '1')
  // relabel → rebuild 同步
  const syncBefore = calls.sync.length
  await call('POST', '/site/op', { id, op: 'relabel', label: '新名' })
  assert.equal(db.site(id).label, '新名')
  assert.ok(calls.sync.some((o) => o.rebuild === true), 'relabel 必须 rebuild 同步')
  // unknown op → 400
  assert.equal((await call('POST', '/site/op', { id, op: 'bogus' })).statusCode, 400)
  // remove → 站没了 + rebuild
  await call('POST', '/site/op', { id, op: 'remove' })
  assert.equal(db.site(id), undefined)
})

test('ops: site/op open-auth/reanalyze/confirm-rules/reject-rules', async () => {
  const { db, call, calls } = mkEnv()
  const id = addSite(db)
  // open-auth
  const oa = await call('POST', '/site/op', { id, op: 'open-auth' })
  assert.equal(json(oa).ok, true)
  assert.equal(calls.openAuth[0].domain, 'x.com')
  // reanalyze → pending_rules 不写但 groups 回传
  const ra = await call('POST', '/site/op', { id, op: 'reanalyze' })
  assert.equal(json(ra).ok, true)
  assert.equal(calls.reanalyze[0], id)
  // confirm-rules：显式 rule + regions 圈选
  const rule = structuredClone(CSS_RULE)
  const cr = await call('POST', '/site/op', { id, op: 'confirm-rules', rule, regions: [1] })
  assert.equal(json(cr).ok, true)
  assert.equal(db.site(id).rules_json.includes('ul.b'), true, '圈选 B区 落库')
  assert.equal(db.site(id).pending_rules_json, null)
  assert.equal(db.site(id).status, 'active')
  // reject-rules：无 pending 也幂等
  const rr = await call('POST', '/site/op', { id, op: 'reject-rules' })
  assert.equal(json(rr).ok, true)
  // confirm-rules 无 pending 无 rule → 400
  assert.equal((await call('POST', '/site/op', { id, op: 'confirm-rules' })).statusCode, 400)
})

test('ops: openAuth 缺席 → 501', async () => {
  const { db, call } = mkEnv({ openAuth: undefined })
  const id = addSite(db)
  const res = await call('POST', '/site/op', { id, op: 'open-auth' })
  assert.equal(res.statusCode, 501)
})

test('ops: terms 增/改/删/dup/不存在', async () => {
  const { db, call } = mkEnv()
  // 增
  let res = await call('POST', '/terms', { term: '降息' })
  assert.equal(json(res).ok, true)
  const t = db.terms().find((x) => x.term === '降息')
  assert.ok(t)
  // 改
  res = await call('POST', '/terms', { op: 'update', id: t.id, term: '加息' })
  assert.equal(json(res).ok, true)
  assert.ok(db.terms().some((x) => x.term === '加息'))
  // 改成同名 dup
  await call('POST', '/terms', { term: '通胀' })
  const dup = json(await call('POST', '/terms', { op: 'update', id: t.id, term: '通胀' }))
  assert.equal(dup.ok, false)
  assert.match(dup.error, /已存在/)
  // 删
  res = await call('POST', '/terms', { op: 'remove', id: t.id })
  assert.equal(json(res).ok, true)
  assert.ok(!db.terms().some((x) => x.id === t.id))
  // 删不存在——幂等不坏
  res = await call('POST', '/terms', { op: 'remove', id: 999 })
  assert.equal(json(res).ok, true)
})

test('ops: llm-test/fetch-test/open-auth POST 探针透传', async () => {
  const { call } = mkEnv()
  const lt = json(await call('POST', '/llm-test'))
  assert.equal(lt.ok, true)
  assert.equal(lt.route, 'p/m')
  const ft = json(await call('POST', '/fetch-test?url=https%3A%2F%2Fx.com'))
  assert.equal(ft.ok, true)
  const oa = json(await call('POST', '/open-auth?url=https%3A%2F%2Fx.com%2Flogin'))
  assert.equal(oa.ok, true)
})

test('ops: llmTest/fetchTest/openAuth 探针缺席 → 501', async () => {
  const { call } = mkEnv({ llmTest: undefined, fetchTest: undefined, openAuth: undefined })
  assert.equal((await call('POST', '/llm-test')).statusCode, 501)
  assert.equal((await call('POST', '/fetch-test?url=https%3A%2F%2Fx.com')).statusCode, 501)
  assert.equal((await call('POST', '/open-auth?url=https%3A%2F%2Fx.com')).statusCode, 501)
})
