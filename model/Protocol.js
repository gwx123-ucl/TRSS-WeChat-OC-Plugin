/**
 * 微信 iLink 协议常量与纯函数工具
 *
 * - 不依赖云崽运行时，可直接被 node --test 单测覆盖
 * - 字段语义对齐微信 iLink Bot API 文档与 AstrBot 参考实现
 */

export const ILINK_VERSION = [2, 4, 10]
export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com"
export const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c"
export const DEFAULT_BOT_TYPE = "3"
export const DEFAULT_BOT_AGENT = "TRSS-Yunzai"
export const SESSION_TIMEOUT_ERRCODE = -14

export const ErrorKind = Object.freeze({
  SESSION_EXPIRED: "session_expired",
  TOKEN_INVALID: "token_invalid",
  PARAM: "param",
  PERMISSION: "permission",
  RATE_LIMITED: "rate_limited",
  SERVER: "server",
  NETWORK: "network",
  TIMEOUT: "timeout",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
})

const RETRYABLE_KINDS = new Set([
  ErrorKind.SERVER,
  ErrorKind.NETWORK,
  ErrorKind.TIMEOUT,
  ErrorKind.RATE_LIMITED,
  ErrorKind.UNAVAILABLE,
])

const REDIRECT_HOST_RE = /^(?:[a-z0-9-]+\.)+(?:weixin\.qq\.com|wechat\.com)$/i

/** [major, minor, patch] -> "major.minor.patch" */
export function versionString(version = ILINK_VERSION) {
  return (Array.isArray(version) ? version : ILINK_VERSION).map(item => Number(item) || 0).join(".")
}

/** 协议要求 iLink-App-ClientVersion 以 0x00MMNNPP 编码 */
export function encodeClientVersion(version = ILINK_VERSION) {
  const [major = 0, minor = 0, patch = 0] = (Array.isArray(version) ? version : ILINK_VERSION).map(
    item => Number(item) || 0,
  )
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

export function buildAppHeaders(version = ILINK_VERSION) {
  return {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(encodeClientVersion(version)),
  }
}

export function buildBaseInfo({ channelVersion = versionString(), botAgent = DEFAULT_BOT_AGENT } = {}) {
  const baseInfo = { channel_version: String(channelVersion || versionString()) }
  if (botAgent) baseInfo.bot_agent = String(botAgent)
  return baseInfo
}

export function normalizeBaseUrl(baseUrl, fallback = DEFAULT_BASE_URL) {
  const value = String(baseUrl || "").trim()
  if (!value) return fallback
  return value.replace(/\/+$/, "")
}

export function isValidRedirectHost(host) {
  return REDIRECT_HOST_RE.test(String(host || "").trim())
}

export function isValidVerifyCode(code) {
  return /^\d{1,12}$/.test(String(code ?? "").trim())
}

/** X-WECHAT-UIN: base64(十进制 uint32 字符串)，每次请求重新生成 */
export function buildUinHeader(random = Math.random) {
  const uin = Math.floor(random() * 4294967296)
  return Buffer.from(String(uin)).toString("base64")
}

function toInt(value) {
  const parsed = parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function toText(value) {
  return typeof value === "string" ? value.trim() : ""
}

/** 兼容 ret/errcode 出现在顶层、base_info、base_response 三种层级 */
export function extractApiErrorFields(payload) {
  const json = payload && typeof payload === "object" ? payload : {}
  const scopes = [json, json.base_info, json.base_response].filter(scope => scope && typeof scope === "object")
  const pick = key => {
    for (const scope of scopes) {
      if (scope[key] !== undefined && scope[key] !== null) return scope[key]
    }
    return 0
  }
  return {
    ret: toInt(pick("ret")),
    errcode: toInt(pick("errcode")),
    errmsg: toText(pick("errmsg")) || toText(pick("err_msg")),
  }
}

export class WeixinApiError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = "WeixinApiError"
    this.ret = toInt(options.ret)
    this.errcode = toInt(options.errcode)
    this.errmsg = toText(options.errmsg)
    this.httpStatus = toInt(options.httpStatus)
    this.endpoint = toText(options.endpoint)
    this.kind = options.kind || classifyApiError(options)
    this.retryable = RETRYABLE_KINDS.has(this.kind)
  }
}

/**
 * 把 HTTP 状态码 / ret / errcode / 异常文本归一为 ErrorKind
 * 顺序敏感：越具体的规则越靠前
 */
export function classifyApiError(input = {}) {
  const ret = toInt(input.ret)
  const errcode = toInt(input.errcode)
  const httpStatus = toInt(input.httpStatus)
  const message = `${input.message || ""} ${input.errmsg || ""} ${input.name || ""}`

  if (errcode === SESSION_TIMEOUT_ERRCODE || ret === SESSION_TIMEOUT_ERRCODE) return ErrorKind.SESSION_EXPIRED
  if (httpStatus === 401 || httpStatus === 403) return ErrorKind.TOKEN_INVALID
  if (httpStatus === 429) return ErrorKind.RATE_LIMITED
  if (httpStatus >= 500) return ErrorKind.SERVER
  if (ret === 100 || /invalid token|token (is )?expired|token 无效|凭证失效/i.test(message)) return ErrorKind.TOKEN_INVALID
  if (/session timeout|session expired|会话过期/i.test(message)) return ErrorKind.SESSION_EXPIRED
  if (ret === -22) return ErrorKind.PERMISSION
  if (ret === -2 || ret === -1 || httpStatus === 400 || httpStatus === 404) return ErrorKind.PARAM
  if (/abort|timed? ?out|ETIMEDOUT/i.test(message)) return ErrorKind.TIMEOUT
  if (/fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network error/i.test(message)) {
    return ErrorKind.NETWORK
  }
  if (httpStatus === 408) return ErrorKind.UNAVAILABLE
  return ErrorKind.UNKNOWN
}

export function isSessionExpiredError(error) {
  return error?.kind === ErrorKind.SESSION_EXPIRED
}

export function isTokenInvalidError(error) {
  return error?.kind === ErrorKind.TOKEN_INVALID
}

export function isRetryableError(error) {
  if (!error) return false
  if (error instanceof WeixinApiError) return error.retryable
  return RETRYABLE_KINDS.has(classifyApiError({ message: error.message, name: error.name }))
}

export function isTimeoutError(error) {
  if (!error) return false
  if (error.kind) return error.kind === ErrorKind.TIMEOUT
  return /abort|timed? ?out|ETIMEDOUT/i.test(`${error.name || ""} ${error.message || ""}`)
}

/** 指数退避 + 抖动，避免多账号同时重连打爆服务端 */
export function computeBackoffMs(attempt, options = {}) {
  const { baseMs = 500, maxMs = 15000, factor = 2, jitter = 0.2, random = Math.random } = options
  const safeAttempt = Math.max(1, Number(attempt) || 1)
  const raw = Math.min(maxMs, baseMs * factor ** (safeAttempt - 1))
  const spread = raw * Math.max(0, Math.min(jitter, 1)) * (random() * 2 - 1)
  return Math.max(0, Math.round(raw + spread))
}

/**
 * 扫码登录状态机归一
 * 微信原始状态：wait / scaned / scaned_but_redirect / need_verifycode /
 * confirmed_but_need_verifycode / verify_code_blocked / binded_redirect /
 * confirmed / expired / cancel|denied
 */
export function parseLoginStatus(data, { defaultBaseUrl = DEFAULT_BASE_URL } = {}) {
  const payload = data && typeof data === "object" ? data : {}
  const raw = toText(payload.status)
  const { ret, errcode, errmsg } = extractApiErrorFields(payload)

  if (raw === "binded_redirect") return { state: "already_bound", raw, message: "该微信账号已绑定其它 Bot" }
  if (raw === "verify_code_blocked") return { state: "verify_blocked", raw, message: "验证码错误次数过多，请稍后再试" }
  if (raw === "expired") return { state: "expired", raw, message: "二维码已过期" }
  if (["cancel", "canceled", "cancelled", "denied"].includes(raw)) {
    return { state: "denied", raw, message: "已取消登录" }
  }
  if (ret !== 0 || errcode !== 0) return { state: "retry", raw: raw || "wait", ret, errcode, errmsg }

  if (raw === "confirmed") {
    const token = toText(payload.bot_token)
    if (!token) return { state: "error", raw, message: "登录成功但未返回 token" }
    return {
      state: "confirmed",
      raw,
      token,
      accountId: toText(payload.ilink_bot_id),
      userId: toText(payload.ilink_user_id),
      nickname: toText(payload.nickname),
      baseUrl: normalizeBaseUrl(toText(payload.baseurl), defaultBaseUrl),
    }
  }

  if (["need_verifycode", "confirmed_but_need_verifycode"].includes(raw)) {
    return { state: "need_verify_code", raw }
  }

  if (raw === "scaned_but_redirect") {
    const redirectHost = toText(payload.redirect_host)
    if (!isValidRedirectHost(redirectHost)) {
      return { state: "error", raw, message: "登录返回了非法的重定向主机" }
    }
    return { state: "pending", raw, redirectHost }
  }

  if (["wait", "scaned"].includes(raw)) return { state: "pending", raw }

  return { state: "error", raw, message: `未知的登录状态: ${raw || "(空)"}` }
}
/** "2.4.10" -> [2, 4, 10]；解析失败回退到内置版本 */
export function parseVersion(version, fallback = ILINK_VERSION) {
  const parts = String(version || "").trim().split(".").map(item => Number.parseInt(item, 10))
  if (parts.length < 1 || parts.some(item => !Number.isFinite(item) || item < 0)) return fallback
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
}