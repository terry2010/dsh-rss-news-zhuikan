/**
 * 认证连接 API：zhuikan 全部 JSON 端点经 connection.fetch exact 路由暴露。
 * 宿主在分发前完成 owner 认证 + Origin/Host 检查，webServer 只服务静态页面。
 *
 * 实现形状：ui.ts / dep-prompt.ts 的 legacy handler 一字不动——以捕获 fake
 * webServer 的方式拿到注册表，/api 路由翻译命名空间后经 Request/Response
 * 适配层重暴露；静态路由原样透传回真实 webServer。
 */

import type { WebServerLike } from './ui.js'

const OLD_BASE = '/dsh-rss-news-zhuikan/api'
const NS = '/api/rss-news-zhuikan'

/** connection.fetch 的最小结构类型——不依赖未发布的宿主内部包。 */
interface ConnectionFetchRoute {
  path: string
  methods: readonly ('GET' | 'HEAD' | 'POST')[]
  requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}
export interface ConnectionLike {
  fetch: { register(route: ConnectionFetchRoute): () => Promise<void> }
}

interface LegacyReq {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  on(event: 'data', cb: (chunk: Buffer | string) => void): unknown
  on(event: 'end', cb: () => void): unknown
}
interface LegacyRes {
  statusCode: number
  writeHead?(code: number): void
  setHeader(k: string, v: string): void
  end(b?: string | Buffer): void
}
type LegacyHandler = (req: LegacyReq, res: LegacyRes) => void | Promise<void>
export interface CapturedRoute { kind: string; path: string; handler: LegacyHandler }

/** 捕获用 fake webServer：register 只记录不挂载。 */
export function fakeWsCapture(): { ws: WebServerLike; captured: CapturedRoute[] } {
  const captured: CapturedRoute[] = []
  return {
    captured,
    ws: {
      register(opts: { kind: string; path: string; handler: LegacyHandler }) {
        captured.push(opts as CapturedRoute)
        return () => {}
      },
    } as WebServerLike,
  }
}

/** 静态（非 /api）捕获路由原样透传到真实 webServer。 */
export function mountCapturedStatic(ws: WebServerLike, captured: CapturedRoute[]): () => void {
  const offs = captured
    .filter((r) => !r.path.includes('/api/'))
    .map((r) => ws.register({ kind: r.kind, path: r.path, handler: r.handler as never }))
  return () => { for (const o of offs) o() }
}

function legacyReq(request: Request, body: Buffer): LegacyReq {
  const u = new URL(request.url)
  const headers: Record<string, string> = {}
  request.headers.forEach((v, k) => { headers[k] = v })
  return {
    method: request.method,
    url: u.pathname + u.search,
    headers,
    on(ev, cb) {
      if (ev === 'data') { if (body.length) queueMicrotask(() => (cb as (c: Buffer) => void)(body)) }
      else if (ev === 'end') queueMicrotask(() => (cb as () => void)())
    },
  }
}

function legacyRes(): { res: LegacyRes; response: () => Response } {
  const headers = new Headers()
  let body: string | undefined
  const res: LegacyRes = {
    statusCode: 200,
    writeHead(code) { res.statusCode = code },
    setHeader(k, v) { headers.set(k, v) },
    end(b) { body = typeof b === 'string' ? b : b?.toString('utf8') },
  }
  return {
    res,
    response: () => new Response(body ?? null, { status: res.statusCode, headers }),
  }
}

const jsonErr = (status: number, error: string) =>
  new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

/** 写/成本/副作用端点——POST-only。GET 无副作用口径下，llm/fetch 探针与 open-auth
 *  （开浏览器）都必须 POST：认证是第一道，方法语义是纵深。 */
const POST_ONLY = new Set(['/preview', '/site/add', '/site/op', '/llm-test', '/fetch-test', '/open-auth', '/dep/dismiss'])
/** terms 读写混合（GET 全量 / POST 增删改），其余未列名端点按只读 GET。 */
const MIXED = new Set(['/terms'])

/** /api 捕获路由翻译命名空间后注册为认证 conn exact 路由。 */
export function mountCapturedConn(conn: ConnectionLike, captured: CapturedRoute[]): () => void {
  const offs: Array<() => void | Promise<void>> = []
  for (const r of captured) {
    if (!r.path.startsWith(OLD_BASE)) continue
    const path = NS + r.path.slice(OLD_BASE.length)
    const methods: readonly ('GET' | 'POST')[] = POST_ONLY.has(path.slice(NS.length)) ? ['POST'] : MIXED.has(path.slice(NS.length)) ? ['GET', 'POST'] : ['GET']
    offs.push(conn.fetch.register({
      path,
      methods,
      requestBody: 'buffered',
      fetch: async (request) => {
        if (!methods.includes(request.method as 'GET' | 'POST')) return jsonErr(405, `unsupported ${request.method}`)
        // 补充防线：显式 cross-site/same-site 拒绝（宿主认证是第一道）
        const sfs = (request.headers.get('sec-fetch-site') || '').toLowerCase()
        if (sfs === 'cross-site' || sfs === 'same-site') return jsonErr(403, 'forbidden')
        if (request.method === 'POST') {
          const ct = request.headers.get('content-type') || ''
          if (!ct.includes('application/json')) return jsonErr(403, 'json content-type required')
        }
        try {
          const body = Buffer.from(await request.arrayBuffer())
          const { res, response } = legacyRes()
          await r.handler(legacyReq(request, body), res)
          return response()
        } catch (e) {
          return jsonErr(500, (e as Error).message)
        }
      },
    }))
  }
  return () => { for (const o of offs) void o() }
}
