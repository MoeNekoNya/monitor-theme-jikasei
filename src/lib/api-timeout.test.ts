// CFSM API request timeout, cancellation and response validation regression tests.
import assert from "node:assert/strict"
import { api, API_TIMEOUTS, ApiError } from "./api.ts"

const g = globalThis as any
const originalFetch = globalThis.fetch
const originalDocument = g.document
const originalLocation = g.location

g.document = { querySelector: () => null }
g.location = { href: "https://cfsm.test/", origin: "https://cfsm.test/", pathname: "/" }

const realTimeouts = { ...API_TIMEOUTS }
let passed = 0
function check(name: string, value: boolean) {
  assert.equal(value, true, name)
  passed++
}

const blackhole = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
  const signal = init?.signal
  if (signal?.aborted) reject(signal.reason)
  else signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
})) as typeof fetch

try {
  // Fast API calls must fail with a clear 408 rather than hanging indefinitely.
  API_TIMEOUTS.fast = 60
  API_TIMEOUTS.slow = 400
  globalThis.fetch = blackhole
  const started = Date.now()
  let timeoutError: unknown = null
  try { await api("/servers") } catch (error) { timeoutError = error }
  check("普通接口超时返回 ApiError 408", timeoutError instanceof ApiError && timeoutError.status === 408)
  check("普通接口超时在预期窗口内结束", Date.now() - started < 2_000)

  // History aggregation receives the longer timeout budget.
  const historyStarted = Date.now()
  const history = api("/history/all?id=test&hours=0.167").catch(() => Date.now() - historyStarted)
  const early = await Promise.race([history, new Promise((resolve) => setTimeout(() => resolve("pending"), 150))])
  check("历史接口使用更长的超时窗口", early === "pending")
  await history

  // A 2xx HTML/error page must not be mistaken for a valid API payload.
  globalThis.fetch = (async () => new Response("<html>not json</html>", { status: 200 })) as typeof fetch
  let jsonError: unknown = null
  try { await api("/servers") } catch (error) { jsonError = error }
  check("成功状态下的非法 JSON 返回 ApiError", jsonError instanceof ApiError && /不是合法的 JSON/.test(jsonError.message))

  // Caller cancellation must remain an AbortError, not be re-labelled as a timeout.
  API_TIMEOUTS.fast = 5_000
  globalThis.fetch = blackhole
  const controller = new AbortController()
  const request = api("/servers", { signal: controller.signal }).catch((error) => error)
  setTimeout(() => controller.abort(), 30)
  const cancelled = await request
  check("调用方主动取消仍保留 AbortError", cancelled instanceof DOMException && cancelled.name === "AbortError")

  // The timer must cover reading the response body too, not just receipt of headers.
  API_TIMEOUTS.fast = 60
  globalThis.fetch = ((_url: string, init?: RequestInit) => Promise.resolve({
    ok: true,
    status: 200,
    text: () => new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) reject(signal.reason)
      else signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    }),
  } as unknown as Response)) as typeof fetch
  let bodyError: unknown = null
  try { await api("/servers") } catch (error) { bodyError = error }
  check("响应体读取卡住也会超时", bodyError instanceof ApiError && bodyError.status === 408)

  globalThis.fetch = (async () => new Response(JSON.stringify({ servers: [] }), { status: 200 })) as typeof fetch
  const result = await api<{ servers: unknown[] }>("/servers")
  check("正常 JSON 响应仍正常解析", Array.isArray(result.servers))
} finally {
  globalThis.fetch = originalFetch
  API_TIMEOUTS.fast = realTimeouts.fast
  API_TIMEOUTS.slow = realTimeouts.slow
  if (originalDocument === undefined) delete g.document
  else g.document = originalDocument
  if (originalLocation === undefined) delete g.location
  else g.location = originalLocation
}

console.log(`CFSM API timeout tests: ${passed} PASS / 0 FAIL`)
