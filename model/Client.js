/**
 * 微信 iLink Bot API 客户端
 *
 * - 无云崽运行时依赖：fetch / sleep / logger 均可注入，便于单测与离线回放
 * - 统一抛 WeixinApiError（带 ret / errcode / httpStatus / kind），上层不再靠字符串匹配
 * - 幂等接口按配置做指数退避重试，sendmessage / sendtyping 不重试以免重复投递
 */

import crypto from "node:crypto"
import { AesUtils } from "./Aes.js"
import {
  DEFAULT_BASE_URL,
  DEFAULT_BOT_TYPE,
  DEFAULT_BOT_AGENT,
  DEFAULT_CDN_BASE_URL,
  ErrorKind,
  ILINK_VERSION,
  WeixinApiError,
  buildAppHeaders,
  buildBaseInfo,
  buildUinHeader,
  classifyApiError,
  computeBackoffMs,
  extractApiErrorFields,
  isRetryableError,
  isValidRedirectHost,
  isValidVerifyCode,
  normalizeBaseUrl,
  versionString,
} from "./Protocol.js"

export const ENDPOINTS = Object.freeze({
  QRCODE: "ilink/bot/get_bot_qrcode",
  QRCODE_STATUS: "ilink/bot/get_qrcode_status",
  UPDATES: "ilink/bot/getupdates",
  SEND: "ilink/bot/sendmessage",
  UPLOAD_URL: "ilink/bot/getuploadurl",
  CONFIG: "ilink/bot/getconfig",
  TYPING: "ilink/bot/sendtyping",
})

/** 登录类接口不跟随 HTTP 重定向，只接受协议校验过的 redirect_host */
const LOGIN_ENDPOINTS = new Set([ENDPOINTS.QRCODE, ENDPOINTS.QRCODE_STATUS])

/** 可安全重试的接口（不产生副作用或副作用幂等） */
const IDEMPOTENT_ENDPOINTS = new Set([
  ENDPOINTS.QRCODE,
  ENDPOINTS.QRCODE_STATUS,
  ENDPOINTS.UPDATES,
  ENDPOINTS.CONFIG,
  ENDPOINTS.UPLOAD_URL,
])

let cachedFetch = null

/** 延迟加载 node-fetch：单测可注入 fetchImpl，运行时仍使用同一个依赖 */
async function resolveFetch(injected) {
  if (injected) return injected
  if (!cachedFetch) {
    const mod = await import("node-fetch")
    cachedFetch = mod.default || mod
  }
  return cachedFetch
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export class WeixinClient {
  constructor(options = {}) {
    this.id = options.id || "weixin-oc"
    this.baseUrl = normalizeBaseUrl(options.baseUrl, DEFAULT_BASE_URL)
    this.cdnBaseUrl = normalizeBaseUrl(options.cdnBaseUrl, DEFAULT_CDN_BASE_URL)
    this.apiTimeout = positiveInt(options.apiTimeout, 15000)
    this.longPollTimeout = positiveInt(options.longPollTimeout, 45000)
    this.token = options.token || null
    this.appVersion = Array.isArray(options.appVersion) ? options.appVersion : ILINK_VERSION
    this.channelVersion = options.channelVersion || versionString(this.appVersion)
    this.botAgent = options.botAgent === undefined ? DEFAULT_BOT_AGENT : options.botAgent
    this.maxRetries = Number.isFinite(Number(options.maxRetries)) ? Math.max(0, Number(options.maxRetries)) : 2
    this.retryBaseMs = positiveInt(options.retryBaseMs, 500)
    this.fetchImpl = options.fetchImpl || null
    this.logger = options.logger || null
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.random = options.random || Math.random
  }

  setToken(token) {
    this.token = token || null
  }

  baseInfo() {
    return buildBaseInfo({ channelVersion: this.channelVersion, botAgent: this.botAgent })
  }

  _headers(endpoint, { tokenRequired = false, extra = {} } = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...buildAppHeaders(this.appVersion),
    }
    // 扫码状态轮询按协议只带 App 头，其余接口带完整鉴权头
    if (endpoint !== ENDPOINTS.QRCODE_STATUS) {
      headers.AuthorizationType = "ilink_bot_token"
      headers["X-WECHAT-UIN"] = buildUinHeader(this.random)
    }
    if (tokenRequired && this.token) headers.Authorization = `Bearer ${this.token}`
    return { ...headers, ...extra }
  }

  _buildUrl(endpoint, params, baseUrl) {
    const url = new URL(`${baseUrl || this.baseUrl}/${String(endpoint).replace(/^\//, "")}`)
    for (const [key, value] of Object.entries(params || {})) {
      if (value === undefined || value === null || value === "") continue
      url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  async request(method, endpoint, options = {}) {
    const { params, body, headers, tokenRequired = false, timeout, retry, baseUrl } = options
    const maxAttempts = Number.isFinite(Number(retry))
      ? Math.max(1, Number(retry) + 1)
      : IDEMPOTENT_ENDPOINTS.has(endpoint)
        ? this.maxRetries + 1
        : 1
    const requestTimeout = timeout || (endpoint === ENDPOINTS.UPDATES ? this.longPollTimeout : this.apiTimeout)

    let lastError
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this._sendOnce(method, endpoint, {
          params,
          body,
          headers: this._headers(endpoint, { tokenRequired, extra: headers }),
          timeout: requestTimeout,
          isLogin: LOGIN_ENDPOINTS.has(endpoint),
          baseUrl,
        })
      } catch (error) {
        lastError = error
        if (attempt >= maxAttempts || !isRetryableError(error)) throw error
        const delay = computeBackoffMs(attempt, { baseMs: this.retryBaseMs })
        this.logger?.debug?.(`[微信个人号] ${endpoint} 第 ${attempt} 次失败，${delay}ms 后重试: ${error.message}`)
        await this.sleep(delay)
      }
    }
    throw lastError
  }

  async _sendOnce(method, endpoint, { params, body, headers, timeout, isLogin, baseUrl }) {
    const url = this._buildUrl(endpoint, params, baseUrl)
    const fetchOptions = { method, headers, timeout }
    if (body !== undefined) fetchOptions.body = JSON.stringify(body)
    if (isLogin) fetchOptions.redirect = "manual"

    let response
    try {
      const fetchImpl = await resolveFetch(this.fetchImpl)
      response = await fetchImpl(url, fetchOptions)
    } catch (error) {
      throw new WeixinApiError(`${method} ${endpoint} 请求失败: ${error.message}`, {
        endpoint,
        kind: classifyApiError({ message: error.message, name: error.name }),
        cause: error,
      })
    }

    const text = await response.text()

    if (isLogin && response.status >= 300) {
      // 登录接口的 3xx 一律视为异常，避免把登录态带到未校验的域名
      throw new WeixinApiError(`${method} ${endpoint} failed: HTTP ${response.status}`, {
        endpoint,
        httpStatus: response.status,
      })
    }

    if (!response.ok) {
      throw new WeixinApiError(`${method} ${endpoint} failed: HTTP ${response.status} ${text}`.trim(), {
        endpoint,
        httpStatus: response.status,
        errmsg: String(text || "").slice(0, 200),
      })
    }

    if (!text) return {}

    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new WeixinApiError(`${method} ${endpoint} 返回了非 JSON 响应`, {
        endpoint,
        httpStatus: response.status,
        errmsg: String(text).slice(0, 200),
      })
    }

    const { ret, errcode, errmsg } = extractApiErrorFields(json)
    if (ret !== 0 || errcode !== 0) {
      throw new WeixinApiError(`iLink API Error: ret=${ret}, errcode=${errcode}, errmsg=${errmsg || "none"}`, {
        endpoint,
        ret,
        errcode,
        errmsg,
        httpStatus: response.status,
      })
    }

    return json
  }

  async _fetchWithRetry(url, options = {}, retries = this.maxRetries) {
    let lastError
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      let response
      try {
        const fetchImpl = await resolveFetch(this.fetchImpl)
        response = await fetchImpl(url, options)
      } catch (error) {
        lastError = new WeixinApiError(`请求失败: ${error.message}`, {
          kind: classifyApiError({ message: error.message, name: error.name }),
          cause: error,
        })
        if (attempt > retries || !isRetryableError(lastError)) throw lastError
        await this.sleep(computeBackoffMs(attempt, { baseMs: this.retryBaseMs }))
        continue
      }

      if (response.status >= 500 && attempt <= retries) {
        response.body?.destroy?.()
        lastError = new WeixinApiError(`HTTP ${response.status}`, { httpStatus: response.status })
        await this.sleep(computeBackoffMs(attempt, { baseMs: this.retryBaseMs }))
        continue
      }

      return response
    }
    throw lastError
  }

  /** 获取登录二维码；优先用带 local_token_list 的 POST，遇到老服务端回退 GET */
  async getQRCode({ botType = DEFAULT_BOT_TYPE, localTokenList = [] } = {}) {
    const tokens = (Array.isArray(localTokenList) ? localTokenList : [localTokenList])
      .map(token => String(token || "").trim())
      .filter(Boolean)

    try {
      return await this.request("POST", ENDPOINTS.QRCODE, {
        params: { bot_type: botType },
        body: { local_token_list: tokens, base_info: this.baseInfo() },
        timeout: this.apiTimeout,
      })
    } catch (error) {
      // 老服务端只接受 GET：方法不被支持或载荷不被识别时回退，保持向后兼容
      const shouldFallback =
        error?.httpStatus === 404 ||
        error?.httpStatus === 405 ||
        error?.kind === ErrorKind.PARAM ||
        error?.kind === ErrorKind.UNKNOWN
      if (shouldFallback) {
        return this.request("GET", ENDPOINTS.QRCODE, { params: { bot_type: botType }, timeout: this.apiTimeout })
      }
      throw error
    }
  }

  /** 轮询扫码状态（长轮询）；支持 redirect_host 与验证码 */
  async pollQRStatus(qrcode, { redirectHost = "", verifyCode = "", timeout } = {}) {
    if (!qrcode) {
      throw new WeixinApiError("缺少 qrcode", { endpoint: ENDPOINTS.QRCODE_STATUS, kind: ErrorKind.PARAM })
    }
    if (redirectHost && !isValidRedirectHost(redirectHost)) {
      throw new WeixinApiError(`非法的重定向主机: ${redirectHost}`, {
        endpoint: ENDPOINTS.QRCODE_STATUS,
        kind: ErrorKind.PARAM,
      })
    }
    if (verifyCode && !isValidVerifyCode(verifyCode)) {
      throw new WeixinApiError("验证码格式非法", { endpoint: ENDPOINTS.QRCODE_STATUS, kind: ErrorKind.PARAM })
    }

    const params = { qrcode }
    if (verifyCode) params.verify_code = verifyCode

    return this.request("GET", ENDPOINTS.QRCODE_STATUS, {
      params,
      timeout: timeout || this.longPollTimeout,
      baseUrl: redirectHost ? `https://${redirectHost}` : undefined,
      retry: 0,
    })
  }

  /** 长轮询拉取消息；get_updates_buf 是不透明游标，原样回传 */
  async getUpdates(syncBuf = "") {
    return this.request("POST", ENDPOINTS.UPDATES, {
      body: { base_info: this.baseInfo(), get_updates_buf: syncBuf || "" },
      tokenRequired: true,
      timeout: this.longPollTimeout,
    })
  }

  async sendMessage(toUserId, itemList, contextToken) {
    return this.request("POST", ENDPOINTS.SEND, {
      body: {
        base_info: this.baseInfo(),
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: crypto.randomUUID().replace(/-/g, ""),
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: itemList,
        },
      },
      tokenRequired: true,
      retry: 0,
    })
  }

  async getUploadUrl(params = {}) {
    const body = { ...params }
    body.base_info ??= this.baseInfo()
    return this.request("POST", ENDPOINTS.UPLOAD_URL, { body, tokenRequired: true })
  }

  buildCdnUploadUrl(uploadParam, fileKey) {
    return `${this.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(fileKey)}`
  }

  buildCdnDownloadUrl(encryptedQueryParam) {
    return `${this.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
  }

  /** 明文 -> AES-ECB 密文 -> CDN，返回 x-encrypted-param */
  async uploadToCdn(uploadFullUrl, uploadParam, fileKey, aesKeyHex, fileBuffer) {
    const key = Buffer.from(String(aesKeyHex), "hex")
    const encrypted = AesUtils.encryptMedia(fileBuffer, key)

    let url
    if (uploadFullUrl) url = uploadFullUrl
    else if (uploadParam) url = this.buildCdnUploadUrl(uploadParam, fileKey)
    else {
      throw new WeixinApiError("CDN upload URL missing (need upload_full_url or upload_param)", {
        endpoint: "cdn/upload",
        kind: ErrorKind.PARAM,
      })
    }

    const response = await this._fetchWithRetry(url, {
      method: "POST",
      body: encrypted,
      headers: { "Content-Type": "application/octet-stream" },
      timeout: this.apiTimeout,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => "")
      throw new WeixinApiError(`CDN upload failed: ${response.status} ${text}`.trim(), {
        endpoint: "cdn/upload",
        httpStatus: response.status,
      })
    }

    const encryptedParam = response.headers.get("x-encrypted-param")
    if (!encryptedParam) {
      throw new WeixinApiError("CDN 上传成功但未返回 x-encrypted-param", {
        endpoint: "cdn/upload",
        kind: ErrorKind.SERVER,
      })
    }
    return encryptedParam
  }

  async downloadFromCdn(encryptedQueryParam) {
    const url = this.buildCdnDownloadUrl(encryptedQueryParam)
    const response = await this._fetchWithRetry(url, { timeout: this.apiTimeout })
    if (!response.ok) {
      throw new WeixinApiError(`CDN download failed: ${response.status}`, {
        endpoint: "cdn/download",
        httpStatus: response.status,
      })
    }
    return Buffer.from(await response.arrayBuffer())
  }

  /** 下载并解密入站媒体；无密钥时按未加密处理 */
  async downloadAndDecryptMedia(encryptedQueryParam, aesKeyValue) {
    const encrypted = await this.downloadFromCdn(encryptedQueryParam)
    const key = AesUtils.parseMediaAesKey(aesKeyValue)
    if (!key) return encrypted
    return AesUtils.decryptMedia(encrypted, key)
  }

  async getTypingConfig(userId, contextToken) {
    return this.request("POST", ENDPOINTS.CONFIG, {
      body: {
        ilink_user_id: userId,
        context_token: contextToken,
        base_info: this.baseInfo(),
      },
      tokenRequired: true,
    })
  }

  async sendTypingState(userId, typingTicket, cancel = false) {
    return this.request("POST", ENDPOINTS.TYPING, {
      body: {
        ilink_user_id: userId,
        typing_ticket: typingTicket,
        status: cancel ? 2 : 1,
        base_info: this.baseInfo(),
      },
      tokenRequired: true,
      retry: 0,
    })
  }
}

export default WeixinClient