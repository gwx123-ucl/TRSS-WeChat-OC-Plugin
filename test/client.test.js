import assert from "node:assert/strict"
import test from "node:test"

import { AesUtils } from "../model/Aes.js"
import { ENDPOINTS, WeixinClient } from "../model/Client.js"
import { ErrorKind, encodeClientVersion } from "../model/Protocol.js"

function makeResponse({ status = 200, body = "", headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headerMap.get(String(name).toLowerCase()) ?? null },
    text: async () => buffer.toString("utf8"),
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    body: { destroy() {} },
  }
}

function makeClient(options = {}) {
  const calls = []
  const delays = []
  const client = new WeixinClient({
    baseUrl: "https://api.test",
    cdnBaseUrl: "https://cdn.test/c2c",
    token: "token-1",
    fetchImpl: async (url, fetchOptions) => {
      calls.push({ url, options: fetchOptions })
      const responder = options.responder || (() => makeResponse({ body: { ret: 0 } }))
      return responder(url, fetchOptions, calls.length)
    },
    sleep: async ms => {
      delays.push(ms)
    },
    logger: { debug() {} },
    ...options.client,
  })
  return { client, calls, delays }
}

test("业务接口带完整鉴权头与 base_info", async () => {
  const { client, calls } = makeClient()
  await client.getUpdates("buf-1")

  assert.equal(calls.length, 1)
  const [{ url, options }] = calls
  assert.equal(url, `https://api.test/${ENDPOINTS.UPDATES}`)
  assert.equal(options.method, "POST")
  assert.equal(options.headers["iLink-App-Id"], "bot")
  assert.equal(options.headers["iLink-App-ClientVersion"], String(encodeClientVersion()))
  assert.equal(options.headers.AuthorizationType, "ilink_bot_token")
  assert.equal(options.headers.Authorization, "Bearer token-1")
  assert.match(Buffer.from(options.headers["X-WECHAT-UIN"], "base64").toString("utf8"), /^\d+$/)

  const body = JSON.parse(options.body)
  assert.equal(body.get_updates_buf, "buf-1")
  assert.equal(body.base_info.channel_version, "2.4.10")
  assert.equal(body.base_info.bot_agent, "TRSS-Yunzai")
})

test("扫码状态轮询只带 App 头且不跟随重定向", async () => {
  const { client, calls } = makeClient()
  await client.pollQRStatus("qr-1")

  const [{ url, options }] = calls
  assert.equal(url, `https://api.test/${ENDPOINTS.QRCODE_STATUS}?qrcode=qr-1`)
  assert.equal(options.headers["iLink-App-Id"], "bot")
  assert.equal(options.headers.AuthorizationType, undefined)
  assert.equal(options.headers["X-WECHAT-UIN"], undefined)
  assert.equal(options.redirect, "manual")
})

test("应用层 errcode=-14 归类为会话过期", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: { ret: 0, errcode: -14, errmsg: "session expired" } }),
  })

  await assert.rejects(
    () => client.getUpdates(""),
    error => {
      assert.equal(error.name, "WeixinApiError")
      assert.equal(error.kind, ErrorKind.SESSION_EXPIRED)
      assert.equal(error.errcode, -14)
      assert.equal(error.retryable, false)
      return true
    },
  )
  assert.equal(calls.length, 1, "会话过期不应重试")
})

test("HTTP 401 归类为凭证失效且不重试", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ status: 401, body: "unauthorized" }),
  })

  await assert.rejects(() => client.getUpdates(""), error => error.kind === ErrorKind.TOKEN_INVALID)
  assert.equal(calls.length, 1)
})

test("5xx 走指数退避重试，成功后返回结果", async () => {
  const { client, calls, delays } = makeClient({
    client: { maxRetries: 2, retryBaseMs: 100 },
    responder: (_url, _options, attempt) =>
      attempt < 3 ? makeResponse({ status: 500, body: "boom" }) : makeResponse({ body: { ret: 0, msgs: [] } }),
  })

  const result = await client.getUpdates("")
  assert.deepEqual(result, { ret: 0, msgs: [] })
  assert.equal(calls.length, 3)
  assert.equal(delays.length, 2)
  assert.ok(delays[1] > delays[0], "退避间隔应递增")
})

test("重试耗尽后抛出最后一次错误", async () => {
  const { client, calls } = makeClient({
    client: { maxRetries: 1 },
    responder: () => makeResponse({ status: 503, body: "unavailable" }),
  })

  await assert.rejects(() => client.getUpdates(""), error => error.kind === ErrorKind.SERVER)
  assert.equal(calls.length, 2)
})

test("sendmessage 不重试，避免重复投递", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ status: 500, body: "boom" }),
  })

  await assert.rejects(
    () => client.sendMessage("u@im.wechat", [{ type: 1, text_item: { text: "hi" } }], "ctx"),
    error => error.kind === ErrorKind.SERVER,
  )
  assert.equal(calls.length, 1)
})

test("sendmessage 请求体符合协议", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: { ret: 0, message_id: "m-1" } }),
  })

  const result = await client.sendMessage("u@im.wechat", [{ type: 1, text_item: { text: "hi" } }], "ctx-1")
  assert.equal(result.message_id, "m-1")

  const body = JSON.parse(calls[0].options.body)
  assert.equal(body.msg.to_user_id, "u@im.wechat")
  assert.equal(body.msg.context_token, "ctx-1")
  assert.equal(body.msg.message_type, 2)
  assert.equal(body.msg.message_state, 2)
  assert.equal(body.msg.from_user_id, "")
  assert.match(body.msg.client_id, /^[0-9a-f]{32}$/)
  assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: "hi" } }])
})

test("获取二维码优先 POST 并携带 local_token_list", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: { ret: 0, qrcode: "qr", qrcode_img_content: "https://qr" } }),
  })

  const result = await client.getQRCode({ botType: "3", localTokenList: ["old-token", ""] })
  assert.equal(result.qrcode, "qr")

  const [{ url, options }] = calls
  assert.equal(url, `https://api.test/${ENDPOINTS.QRCODE}?bot_type=3`)
  assert.equal(options.method, "POST")
  const body = JSON.parse(options.body)
  assert.deepEqual(body.local_token_list, ["old-token"])
  assert.equal(body.base_info.channel_version, "2.4.10")
})

test("老服务端不支持 POST 时回退 GET", async () => {
  const { client, calls } = makeClient({
    responder: (_url, _options, attempt) =>
      attempt === 1
        ? makeResponse({ status: 405, body: "method not allowed" })
        : makeResponse({ body: { ret: 0, qrcode: "qr", qrcode_img_content: "https://qr" } }),
  })

  const result = await client.getQRCode()
  assert.equal(result.qrcode, "qr")
  assert.equal(calls.length, 2)
  assert.equal(calls[0].options.method, "POST")
  assert.equal(calls[1].options.method, "GET")
})

test("登录接口 3xx 视为异常", async () => {
  const { client } = makeClient({
    responder: () => makeResponse({ status: 302, headers: { location: "https://evil.com" } }),
  })

  await assert.rejects(() => client.pollQRStatus("qr"), error => error.httpStatus === 302)
})

test("轮询支持 redirect_host 与验证码，并校验主机", async () => {
  const { client, calls } = makeClient()

  await assert.rejects(
    () => client.pollQRStatus("qr", { redirectHost: "evil.com" }),
    error => error.kind === ErrorKind.PARAM,
  )
  await assert.rejects(
    () => client.pollQRStatus("qr", { verifyCode: "12a" }),
    error => error.kind === ErrorKind.PARAM,
  )
  assert.equal(calls.length, 0, "参数非法时不应发起请求")

  await client.pollQRStatus("qr", { redirectHost: "a.weixin.qq.com", verifyCode: "123456" })
  const [{ url }] = calls
  assert.equal(url, `https://a.weixin.qq.com/${ENDPOINTS.QRCODE_STATUS}?qrcode=qr&verify_code=123456`)
})

test("getuploadurl 自动注入 base_info", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: { ret: 0, upload_param: "p" } }),
  })

  await client.getUploadUrl({ filekey: "f", media_type: 1 })
  const body = JSON.parse(calls[0].options.body)
  assert.equal(body.filekey, "f")
  assert.equal(body.base_info.channel_version, "2.4.10")

  await client.getUploadUrl({ filekey: "f", base_info: { channel_version: "custom" } })
  const explicit = JSON.parse(calls[1].options.body)
  assert.deepEqual(explicit.base_info, { channel_version: "custom" })
})

test("CDN 上传加密并返回 x-encrypted-param", async () => {
  const aesKeyHex = "00112233445566778899aabbccddeeff"
  const plain = Buffer.from("hello wechat")
  let uploaded

  const { client, calls } = makeClient({
    responder: (_url, options) => {
      uploaded = options.body
      return makeResponse({ headers: { "x-encrypted-param": "download-param" } })
    },
  })

  const param = await client.uploadToCdn("", "upload-param", "file-key", aesKeyHex, plain)
  assert.equal(param, "download-param")
  assert.equal(calls[0].url, "https://cdn.test/c2c/upload?encrypted_query_param=upload-param&filekey=file-key")
  assert.equal(calls[0].options.headers["Content-Type"], "application/octet-stream")

  const key = Buffer.from(aesKeyHex, "hex")
  assert.deepEqual(AesUtils.decryptMedia(uploaded, key), plain)
})

test("CDN 上传缺少回执头时报错", async () => {
  const { client } = makeClient({ responder: () => makeResponse({ body: "" }) })

  await assert.rejects(
    () => client.uploadToCdn("", "upload-param", "file-key", "00112233445566778899aabbccddeeff", Buffer.from("x")),
    error => /x-encrypted-param/.test(error.message),
  )
})

test("CDN 下载并解密入站媒体", async () => {
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex")
  const plain = Buffer.from("inbound media")
  const encrypted = AesUtils.encryptMedia(plain, key)

  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: encrypted }),
  })

  const decrypted = await client.downloadAndDecryptMedia("query-param", key.toString("base64"))
  assert.deepEqual(decrypted, plain)
  assert.equal(calls[0].url, "https://cdn.test/c2c/download?encrypted_query_param=query-param")
})

test("无密钥时按未加密处理", async () => {
  const plain = Buffer.from("plain bytes")
  const { client } = makeClient({ responder: () => makeResponse({ body: plain }) })

  const result = await client.downloadAndDecryptMedia("query-param", "")
  assert.deepEqual(result, plain)
})

test("正在输入接口", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ body: { ret: 0, typing_ticket: "ticket-1" } }),
  })

  const config = await client.getTypingConfig("u@im.wechat", "ctx-1")
  assert.equal(config.typing_ticket, "ticket-1")
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    ilink_user_id: "u@im.wechat",
    context_token: "ctx-1",
    base_info: { channel_version: "2.4.10", bot_agent: "TRSS-Yunzai" },
  })

  await client.sendTypingState("u@im.wechat", "ticket-1", false)
  assert.equal(JSON.parse(calls[1].options.body).status, 1)

  await client.sendTypingState("u@im.wechat", "ticket-1", true)
  assert.equal(JSON.parse(calls[2].options.body).status, 2)
})

test("非 JSON 响应归类为未知错误", async () => {
  const { client } = makeClient({ responder: () => makeResponse({ body: "<html>oops</html>" }) })
  await assert.rejects(() => client.getUpdates(""), error => /非 JSON/.test(error.message))
})

test("网络异常归类为 network 且可重试", async () => {
  let attempts = 0
  const { client, calls } = makeClient({
    client: { maxRetries: 1 },
    responder: () => {
      attempts++
      if (attempts === 1) throw new Error("fetch failed")
      return makeResponse({ body: { ret: 0 } })
    },
  })

  const result = await client.getUpdates("")
  assert.deepEqual(result, { ret: 0 })
  assert.equal(calls.length, 2)
})
test("POST 载荷不被识别时回退 GET", async () => {
  const { client, calls } = makeClient({
    responder: (_url, _options, attempt) =>
      attempt === 1
        ? makeResponse({ body: { ret: -1, errmsg: "invalid param" } })
        : makeResponse({ body: { ret: 0, qrcode: "qr", qrcode_img_content: "https://qr" } }),
  })

  const result = await client.getQRCode()
  assert.equal(result.qrcode, "qr")
  assert.equal(calls[0].options.method, "POST")
  assert.equal(calls[1].options.method, "GET")
})

test("凭证类错误不回退，直接抛出", async () => {
  const { client, calls } = makeClient({
    responder: () => makeResponse({ status: 401, body: "unauthorized" }),
  })

  await assert.rejects(() => client.getQRCode(), error => error.kind === ErrorKind.TOKEN_INVALID)
  assert.equal(calls.length, 1)
})