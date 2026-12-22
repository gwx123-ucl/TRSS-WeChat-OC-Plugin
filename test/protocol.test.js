import assert from "node:assert/strict"
import test from "node:test"

import {
  DEFAULT_BASE_URL,
  ErrorKind,
  ILINK_VERSION,
  WeixinApiError,
  buildAppHeaders,
  buildBaseInfo,
  buildUinHeader,
  classifyApiError,
  computeBackoffMs,
  encodeClientVersion,
  extractApiErrorFields,
  isRetryableError,
  isSessionExpiredError,
  isTimeoutError,
  isTokenInvalidError,
  isValidRedirectHost,
  isValidVerifyCode,
  normalizeBaseUrl,
  parseLoginStatus,
  parseVersion,
  versionString,
} from "../model/Protocol.js"

test("客户端版本按 0x00MMNNPP 编码", () => {
  assert.equal(encodeClientVersion([2, 4, 10]), 0x0002040a)
  assert.equal(encodeClientVersion(), encodeClientVersion(ILINK_VERSION))
  assert.equal(versionString([2, 4, 10]), "2.4.10")
  assert.deepEqual(buildAppHeaders([2, 4, 10]), {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(0x0002040a),
  })
})

test("base_info 带 channel_version 与 bot_agent", () => {
  assert.deepEqual(buildBaseInfo({ channelVersion: "2.4.10", botAgent: "TRSS-Yunzai" }), {
    channel_version: "2.4.10",
    bot_agent: "TRSS-Yunzai",
  })
  assert.deepEqual(buildBaseInfo({ botAgent: "" }), { channel_version: versionString() })
})

test("base_url 归一化", () => {
  assert.equal(normalizeBaseUrl("https://ilinkai.weixin.qq.com/"), "https://ilinkai.weixin.qq.com")
  assert.equal(normalizeBaseUrl(""), DEFAULT_BASE_URL)
  assert.equal(normalizeBaseUrl(undefined, "https://fallback"), "https://fallback")
})

test("重定向主机只允许微信域名", () => {
  assert.equal(isValidRedirectHost("ilinkai.weixin.qq.com"), true)
  assert.equal(isValidRedirectHost("a.b.wechat.com"), true)
  assert.equal(isValidRedirectHost("weixin.qq.com.evil.com"), false)
  assert.equal(isValidRedirectHost("evil.com"), false)
  assert.equal(isValidRedirectHost(""), false)
  assert.equal(isValidRedirectHost("ilinkai.weixin.qq.com/evil"), false)
})

test("验证码必须是纯数字", () => {
  assert.equal(isValidVerifyCode("123456"), true)
  assert.equal(isValidVerifyCode(" 123456 "), true)
  assert.equal(isValidVerifyCode("12a"), false)
  assert.equal(isValidVerifyCode(""), false)
  assert.equal(isValidVerifyCode("1".repeat(13)), false)
})

test("X-WECHAT-UIN 为 base64(十进制 uint32)", () => {
  const header = buildUinHeader(() => 0.5)
  const decoded = Buffer.from(header, "base64").toString("utf8")
  assert.equal(decoded, String(Math.floor(0.5 * 4294967296)))
  assert.match(decoded, /^\d+$/)
})

test("错误分类覆盖 ret / errcode / HTTP 状态", () => {
  assert.equal(classifyApiError({ errcode: -14 }), ErrorKind.SESSION_EXPIRED)
  assert.equal(classifyApiError({ ret: -14 }), ErrorKind.SESSION_EXPIRED)
  assert.equal(classifyApiError({ httpStatus: 401 }), ErrorKind.TOKEN_INVALID)
  assert.equal(classifyApiError({ httpStatus: 403 }), ErrorKind.TOKEN_INVALID)
  assert.equal(classifyApiError({ httpStatus: 429 }), ErrorKind.RATE_LIMITED)
  assert.equal(classifyApiError({ httpStatus: 502 }), ErrorKind.SERVER)
  assert.equal(classifyApiError({ ret: -2 }), ErrorKind.PARAM)
  assert.equal(classifyApiError({ ret: -1 }), ErrorKind.PARAM)
  assert.equal(classifyApiError({ ret: -22 }), ErrorKind.PERMISSION)
  assert.equal(classifyApiError({ ret: 100 }), ErrorKind.TOKEN_INVALID)
  assert.equal(classifyApiError({ httpStatus: 400 }), ErrorKind.PARAM)
  assert.equal(classifyApiError({ message: "invalid token" }), ErrorKind.TOKEN_INVALID)
  assert.equal(classifyApiError({ message: "session timeout" }), ErrorKind.SESSION_EXPIRED)
  assert.equal(classifyApiError({ message: "fetch failed" }), ErrorKind.NETWORK)
  assert.equal(classifyApiError({ message: "ECONNRESET" }), ErrorKind.NETWORK)
  assert.equal(classifyApiError({ name: "AbortError", message: "The operation was aborted" }), ErrorKind.TIMEOUT)
  assert.equal(classifyApiError({ message: "boom" }), ErrorKind.UNKNOWN)
})

test("结构化错误对象带分类与重试标记", () => {
  const error = new WeixinApiError("iLink API Error: ret=0, errcode=-14", { ret: 0, errcode: -14 })
  assert.equal(error.name, "WeixinApiError")
  assert.equal(error.kind, ErrorKind.SESSION_EXPIRED)
  assert.equal(error.retryable, false)
  assert.equal(isSessionExpiredError(error), true)
  assert.equal(isTokenInvalidError(error), false)

  const serverError = new WeixinApiError("HTTP 500", { httpStatus: 500 })
  assert.equal(serverError.kind, ErrorKind.SERVER)
  assert.equal(isRetryableError(serverError), true)

  assert.equal(isRetryableError(new WeixinApiError("x", { ret: -2 })), false)
  assert.equal(isTimeoutError({ name: "AbortError", message: "aborted" }), true)
  assert.equal(isTimeoutError(serverError), false)
})

test("ret/errcode 支持嵌套层级", () => {
  assert.deepEqual(extractApiErrorFields({ base_info: { ret: 0, errcode: -14, errmsg: "expired" } }), {
    ret: 0,
    errcode: -14,
    errmsg: "expired",
  })
  assert.deepEqual(extractApiErrorFields({ base_response: { ret: -2 } }), {
    ret: -2,
    errcode: 0,
    errmsg: "",
  })
  assert.deepEqual(extractApiErrorFields(null), { ret: 0, errcode: 0, errmsg: "" })
})

test("退避时间指数增长且有上限", () => {
  const noJitter = { jitter: 0 }
  assert.equal(computeBackoffMs(1, { baseMs: 500, ...noJitter }), 500)
  assert.equal(computeBackoffMs(2, { baseMs: 500, ...noJitter }), 1000)
  assert.equal(computeBackoffMs(3, { baseMs: 500, ...noJitter }), 2000)
  assert.equal(computeBackoffMs(10, { baseMs: 500, maxMs: 3000, ...noJitter }), 3000)

  const withJitter = computeBackoffMs(2, { baseMs: 500, jitter: 0.2, random: () => 1 })
  assert.equal(withJitter, 1200)
  const lowJitter = computeBackoffMs(2, { baseMs: 500, jitter: 0.2, random: () => 0 })
  assert.equal(lowJitter, 800)
})

test("版本号解析", () => {
  assert.deepEqual(parseVersion("2.4.10"), [2, 4, 10])
  assert.deepEqual(parseVersion("3"), [3, 0, 0])
  assert.deepEqual(parseVersion("abc"), ILINK_VERSION)
  assert.deepEqual(parseVersion(""), ILINK_VERSION)
})

test("登录状态机：confirmed", () => {
  const parsed = parseLoginStatus({
    status: "confirmed",
    bot_token: "token-1",
    ilink_bot_id: "bot@im.bot",
    ilink_user_id: "user@im.wechat",
    nickname: "小明",
    baseurl: "https://ilinkai.weixin.qq.com/",
  })
  assert.equal(parsed.state, "confirmed")
  assert.equal(parsed.token, "token-1")
  assert.equal(parsed.accountId, "bot@im.bot")
  assert.equal(parsed.userId, "user@im.wechat")
  assert.equal(parsed.nickname, "小明")
  assert.equal(parsed.baseUrl, "https://ilinkai.weixin.qq.com")
})

test("登录状态机：confirmed 缺 token 视为异常", () => {
  const parsed = parseLoginStatus({ status: "confirmed", ilink_user_id: "u" })
  assert.equal(parsed.state, "error")
  assert.match(parsed.message, /token/)
})

test("登录状态机：等待 / 已扫码 / 重定向", () => {
  assert.deepEqual(parseLoginStatus({ status: "wait" }), { state: "pending", raw: "wait" })
  assert.deepEqual(parseLoginStatus({ status: "scaned" }), { state: "pending", raw: "scaned" })

  const redirect = parseLoginStatus({ status: "scaned_but_redirect", redirect_host: "a.weixin.qq.com" })
  assert.equal(redirect.state, "pending")
  assert.equal(redirect.redirectHost, "a.weixin.qq.com")

  const badRedirect = parseLoginStatus({ status: "scaned_but_redirect", redirect_host: "evil.com" })
  assert.equal(badRedirect.state, "error")
})

test("登录状态机：验证码 / 已绑定 / 取消 / 过期", () => {
  assert.equal(parseLoginStatus({ status: "need_verifycode" }).state, "need_verify_code")
  assert.equal(parseLoginStatus({ status: "confirmed_but_need_verifycode" }).state, "need_verify_code")
  assert.equal(parseLoginStatus({ status: "verify_code_blocked" }).state, "verify_blocked")
  assert.equal(parseLoginStatus({ status: "binded_redirect" }).state, "already_bound")
  assert.equal(parseLoginStatus({ status: "cancel" }).state, "denied")
  assert.equal(parseLoginStatus({ status: "denied" }).state, "denied")
  assert.equal(parseLoginStatus({ status: "expired" }).state, "expired")
})

test("登录状态机：ret/errcode 非 0 时重试，未知状态报错", () => {
  const retry = parseLoginStatus({ status: "wait", ret: -1, errmsg: "busy" })
  assert.equal(retry.state, "retry")
  assert.equal(retry.ret, -1)

  const unknown = parseLoginStatus({ status: "weird" })
  assert.equal(unknown.state, "error")
  assert.match(unknown.message, /weird/)
})