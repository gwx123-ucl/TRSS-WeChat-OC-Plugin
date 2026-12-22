logger.info(logger.yellow("- 正在加载 微信个人号 适配器插件"))

import fs from "fs"
import crypto from "crypto"
import QRCode from "qrcode"
import {
  config,
  configSave,
} from './model/Config.js';
import {
  describeMediaRef,
  detectMediaFormat,
  resolveMediaRef,
  sanitizeMediaLogText,
} from "./model/Media.js"
import { WeixinStateStore } from "./model/StateStore.js"
import { processUpdateBatch } from "./model/UpdateProcessor.js"
import { AesUtils as AESUtils, parseMediaAesKey } from "./model/Aes.js"
import { WeixinClient } from "./model/Client.js"
import {
  ErrorKind,
  isSessionExpiredError,
  isTimeoutError,
  isTokenInvalidError,
  isValidVerifyCode,
  parseLoginStatus,
  parseVersion,
} from "./model/Protocol.js"
import { encodeToSilk, SILK_ENCODE_TYPE } from "./model/Voice.js"

// 适配器实现
export const adapter = new class WeixinOCAdapter {
  id = "WeixinOC"
  name = "微信个人号"
  version = "v1.2.0"

  constructor() {
    // 存储 bot 实例
    this.bots = new Map()
    // 待保存的账号数据
    this._pendingSave = new Set()
    // 消息去重缓存
    this._messageCache = new Map()
    /** Map<botId, Map<msgId, message>> */
    this._messageStore = new Map()
    // 防止重复加载
    this._loaded = false
    /** Map<botId:userId, { ticket, timer, expire, owners: Set }> */
    this._typingStates = new Map();
    this._stateStore = new WeixinStateStore(redis, logger)
  }

  /**
   * Redis 缓存获取 syncBuf
   */
  async getWxData(botId) {
    return { syncBuf: await this._stateStore.getSyncBuf(botId) }
  }

  /**
   * 更新并写入 Redis syncBuf (仅当发生改变时)
   */
  async setWxData(botId, key, value) {
    if (key !== "syncBuf") return logger.warn(`[微信个人号][setWxData] 未识别的 Key: ${key}`)
    return this._stateStore.setSyncBuf(botId, value)
  }

  async getContextToken(botId, userId) {
    return this._stateStore.getContextToken(botId, userId)
  }

  async setContextToken(botId, userId, contextToken) {
    return this._stateStore.setContextToken(botId, userId, contextToken)
  }

  async clearContextToken(botId, userId) {
    return this._stateStore.clearContextToken(botId, userId)
  }

  async clearWxData(botId) {
    return this._stateStore.clearBotState(botId)
  }

  /**
   * 生成新的 weixin_personal_XXX ID
   */
  _getNextBotId() {
    let num = 1
    while (true) {
      const id = `weixin_personal_${String(num).padStart(3, "0")}`
      // 检查配置中是否已存在
      const inConfig = config.accounts?.some(a => a.bot_id === id)
      // 检查 Bot 对象中是否已存在
      const inBot = !!Bot[id]
      if (!inConfig && !inBot) return id
      num++
    }
  }

  /**
   * 日志内容过滤，移除敏感信息和过长内容
   * @param {any} msg - 原始消息内容
   * @returns {string} - 过滤后的字符串
   */
  makeLog(msg) {
    return this._sanitizeLogString(Bot.String(msg)).slice(0, 500)
  }

  _sanitizeLogString(text) {
    return sanitizeMediaLogText(text)
  }

  _sanitizeDebugValue(value, seen = new WeakSet()) {
    if (typeof value === "string") return this._sanitizeLogString(value)
    if (!value || typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    if (Array.isArray(value)) return value.map(item => this._sanitizeDebugValue(item, seen))
    const sanitized = {}
    for (const [key, item] of Object.entries(value)) {
      if (/^(authorization|token|bot_token|aes_?key|upload_param|upload_full_url|encrypt_query_param)$/i.test(key)) {
        sanitized[key] = "[redacted]"
      } else {
        sanitized[key] = this._sanitizeDebugValue(item, seen)
      }
    }
    return sanitized
  }

  _debugStringify(value) {
    return JSON.stringify(this._sanitizeDebugValue(value), null, 2)
  }

  /** 缓存引用消息和Bot接收的消息，主要用于 e.getReply 方法调用；缓存的多媒体对象5分钟后自动删除 */
  _cacheMessage(botId, message) {
    if (!message?.message_id) return
    if (!this._messageStore.has(botId)) this._messageStore.set(botId, new Map())
    const botCache = this._messageStore.get(botId)
    const key = message.message_id
    // 如果有重复的消息进来，先清理旧的定时器防止内存泄漏
    if (botCache.has(key)) {
      clearTimeout(botCache.get(key).timer)
      botCache.delete(key)
    }
    // 设置 5 分钟后自动删除的定时器
    const timer = setTimeout(() => {
      botCache.delete(key)
    }, 5 * 60 * 1000)
    botCache.set(key, { message, timer })

    // 单个 Bot 限制缓存数
    while (botCache.size > 2) {
      const oldestKey = botCache.keys().next().value
      // 挤出缓存前把对应的定时器销毁
      clearTimeout(botCache.get(oldestKey).timer)
      botCache.delete(oldestKey)
    }
  }

  _getCachedMessage(botId, messageId) {
    if (!messageId) return null
    const cached = this._messageStore.get(botId)?.get(messageId)
    return cached ? cached.message : null
  }

  _extractImageUrls(message = []) {
    const urls = message
      .filter(item => item?.type === "image" && (item?.url || item?.file))
      .map(item => item.url || item.file)
    return [...new Set(urls)] // 使用 Set 去重，防止 e.img 出现重复元素
  }

  _extractQuotedMeta(msg, itemList = []) {
    for (const item of itemList) {
      const refMsg = item?.ref_msg
      if (!refMsg || typeof refMsg !== "object") continue
      const senderId = refMsg.from_user_id || refMsg.user_id || refMsg.sender_user_id || refMsg.sender_id || refMsg.sender?.user_id
      const senderName = refMsg.from_user_name || refMsg.user_name || refMsg.nickname || refMsg.sender_name || refMsg.sender?.nickname || refMsg.sender?.card
      const messageId = refMsg.message_id || refMsg.msg_id || refMsg.client_id

      const botId = msg.bot_id || ""
      const account = config.accounts.find(a => a.bot_id === botId)
      const fallbackNickname = account?.nickname || senderId

      return {
        message_id: messageId || this._makeQuoteMessageId(botId, msg.message_id || msg.msg_id || this._makeMessageId()),
        sender: senderId ? {
          user_id: String(senderId).startsWith("wx_") ? String(senderId) : `wx_${senderId}`,
          nickname: senderName || fallbackNickname,
        } : null,
      }
    }
    return null
  }

  _buildQuotedSource(botId, msg, quote) {
    if (!quote?.has_quote && !quote?.meta) return null

    const account = config.accounts.find(a => a.bot_id === botId)
    const fallbackNickname = account?.nickname || msg.from_user_id

    const quotedMeta = quote.meta || {}
    const fromUserId = msg.from_user_id
    const sender = quotedMeta.sender || {
      user_id: `wx_${fromUserId}`,
      nickname: msg.from_user_name || fallbackNickname,
    }
    const messageId = quotedMeta.message_id || this._makeQuoteMessageId(botId, msg.message_id || msg.msg_id || this._makeMessageId())
    const quoteMessage = Array.isArray(quote?.message) ? quote.message : []
    const quoteRawMessage = quote?.raw_message || ""
    const img = this._extractImageUrls(quoteMessage)

    const source = {
      bot: Bot[botId],
      self_id: botId,
      post_type: "message",
      message_type: "private",
      message_id: messageId,
      user_id: sender.user_id,
      sender,
      message: quoteMessage,
      raw_message: quoteRawMessage,
      source: undefined,
      reply_id: undefined,
      original_message: quoteMessage,
      original_raw_message: quoteRawMessage,
      time: messageId,
      seq: messageId,
    }

    if (img && img.length > 0) source.img = img
    else delete source.img

    return source
  }

  /**
   * 防抖保存配置
   * @param {string} userId - 需要保存的账号 user_id
   */
  configSaveDebounced(userId) {
    if (userId) this._pendingSave.add(userId)

    // 直接调用 configSave（它已通过 util.debounce 防抖）
    configSave().then(() => {
      this._pendingSave.clear()
    }).catch(console.error)
  }

  // 生成消息 ID
  _makeMessageId() {
    return `${Date.now()}${Math.floor(Math.random() * 1000)}`
  }

  // 生成引用消息 ID
  _makeQuoteMessageId(botId, messageId) {
    return `${botId || 'bot'}_quote_${messageId}`
  }

  _normalizeForwardEntries(entries, rawMessage = "") {
    const normalized = []
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      if (entry == null) continue
      if (typeof entry === "object" && !Array.isArray(entry) && ("message" in entry || "content" in entry)) {
        const message = entry.message ?? entry.content
        if (message == null) continue
        normalized.push({ ...entry, message })
      } else {
        normalized.push({ message: entry })
      }
    }

    const headerText = typeof rawMessage === "string" ? rawMessage.trim() : ""
    while (headerText && normalized.length) {
      const current = normalized[0]?.message
      if (typeof current !== "string" || current.trim() !== headerText) break
      normalized.shift()
    }

    if (!headerText && normalized.length > 1) {
      const first = normalized[0]?.message
      if (typeof first === "string" && first.trim().startsWith("#")) normalized.shift()
    }

    if (normalized.length % 2 === 0 && normalized.length > 0) {
      const half = normalized.length / 2
      const duplicated = normalized.slice(0, half).every((entry, index) => {
        const left = Bot.String(entry?.message ?? "")
        const right = Bot.String(normalized[index + half]?.message ?? "")
        return left === right
      })
      if (duplicated) return normalized.slice(0, half)
    }

    const seen = new Set()
    return normalized.filter(entry => {
      const message = entry?.message
      if (normalized.length > 1 && typeof message === "string" && message.trim().startsWith("#")) return false
      let key
      try { key = JSON.stringify(message) } catch { key = Bot.String(message) }
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  _decodeMediaAesKey(aesKey) {
    return parseMediaAesKey(aesKey)
  }

  /**
   * 下载并解密微信 CDN 媒体文件（通用版，支持图片/视频/语音等）
   */
  async _decodeInboundMedia(botId, item, itemKey = "image_item") {
    const bot = Bot[botId]
    const specificItem = item?.[itemKey] || {}
    const media = specificItem.media || {}
    const encryptedQueryParam = media.encrypt_query_param
    if (!bot?.client || !encryptedQueryParam) return null

    const aesKey = this._decodeMediaAesKey(specificItem.aeskey || media.aes_key)
    try {
      const encryptedBuffer = await bot.client.downloadFromCdn(encryptedQueryParam)
      if (!aesKey) return encryptedBuffer
      return AESUtils.decrypt(encryptedBuffer, aesKey)
    } catch (err) {
      logger.error(`下载引用媒体 (${itemKey}) 失败:`, err)
      return null
    }
  }

  _collectQuotedItems(item, quotedItems = []) {
    const refMsg = item?.ref_msg
    const refItem = refMsg?.message_item
    if (refItem && typeof refItem === "object") {
      quotedItems.push(refItem)
      this._collectQuotedItems(refItem, quotedItems)
    }
    return quotedItems
  }

  async _parseQuotedItems(botId, itemList) {
    const quotedItems = []
    const quoteMessage = []
    const quoteRawParts = []
    const textSet = new Set()
    const imageSet = new Set()
    const mediaSet = new Set()
    const meta = this._extractQuotedMeta({ bot_id: botId }, itemList || [])

    for (const item of itemList || []) this._collectQuotedItems(item, quotedItems)

    if (config.debug) {
      logger.mark("引用解析: 原始 item_list =", this._debugStringify(itemList || []))
      logger.mark("引用解析: 提取到的 ref message_item =", this._debugStringify(quotedItems))
    }

    for (const item of quotedItems) {
      const type = item?.type

      if (type === 1) {
        const text = item.text_item?.text?.trim?.() || ""
        if (text && !textSet.has(text)) {
          textSet.add(text)
          quoteMessage.push({ type: "text", text })
          quoteRawParts.push(text)
        }
        continue
      }

      if (type === 2) {
        const imageKey = item.image_item?.media?.encrypt_query_param
        if (!imageKey || imageSet.has(imageKey)) continue
        imageSet.add(imageKey)
        const imageBuffer = await this._decodeInboundMedia(botId, item, "image_item")
        if (imageBuffer) {
          const b64 = `base64://${imageBuffer.toString("base64")}`
          const mediaInfo = detectMediaFormat(imageBuffer, "image")
          quoteMessage.push({
            type: "image",
            url: b64,
            file: b64,
            name: `image${mediaInfo.extension || ".jpg"}`,
            mime_type: mediaInfo.mimeType,
            file_size: imageBuffer.length,
          })
        } else {
          quoteMessage.push({ type: "text", text: "[引用图片加载失败]" })
        }
        quoteRawParts.push("[引用图片]")
        continue
      }

      if (type === 3) {
        const voiceText = item.voice_item?.text?.trim?.() || ""
        if (voiceText && !textSet.has(voiceText)) {
          textSet.add(voiceText)
          quoteMessage.push({ type: "text", text: voiceText })
          quoteRawParts.push(voiceText)
          continue
        }
        const voiceKey = item.voice_item?.media?.encrypt_query_param
        if (voiceKey && !mediaSet.has(voiceKey)) {
          mediaSet.add(voiceKey)
          const voiceBuffer = await this._decodeInboundMedia(botId, item, "voice_item")
          if (voiceBuffer) {
            const b64 = `base64://${voiceBuffer.toString("base64")}`
            const mediaInfo = detectMediaFormat(voiceBuffer, "voice.silk")
            quoteMessage.push({
              type: "record",
              url: b64,
              file: b64,
              name: `voice${mediaInfo.extension || ".silk"}`,
              mime_type: mediaInfo.mimeType,
              file_size: voiceBuffer.length,
            })
          } else {
            quoteMessage.push({ type: "text", text: "[引用语音加载失败]" })
          }
          quoteRawParts.push("[引用语音]")
        }
        continue
      }

      if (type === 4) {
        const fileKey = item.file_item?.media?.encrypt_query_param
        if (!fileKey || mediaSet.has(fileKey)) continue
        mediaSet.add(fileKey)

        const accountInfo = config.accounts.find(a => a.bot_id === botId)
        if (accountInfo?.allow_download) {
          const fileBuffer = await this._decodeInboundMedia(botId, item, "file_item")
          if (fileBuffer) {
            const b64 = `base64://${fileBuffer.toString("base64")}`
            const fileName = item.file_item?.file_name || "file"
            const mediaInfo = detectMediaFormat(fileBuffer, fileName)
            quoteMessage.push({
              type: "file",
              name: fileName,
              url: b64,
              file: b64,
              mime_type: mediaInfo.mimeType,
              file_size: fileBuffer.length,
            })
          } else {
            quoteMessage.push({ type: "text", text: "[引用文件下载失败]" })
          }
        } else {
          quoteMessage.push({
            type: "file",
            name: item.file_item?.file_name || "file",
            url: fileKey,
          })
        }
        quoteRawParts.push("[引用文件]")
        continue
      }

      if (type === 5) {
        const videoKey = item.video_item?.media?.encrypt_query_param
        if (!videoKey || mediaSet.has(videoKey)) continue
        mediaSet.add(videoKey)
        const videoBuffer = await this._decodeInboundMedia(botId, item, "video_item")
        if (videoBuffer) {
          const b64 = `base64://${videoBuffer.toString("base64")}`
          const mediaInfo = detectMediaFormat(videoBuffer, "video.mp4")
          quoteMessage.push({
            type: "video",
            url: b64,
            file: b64,
            name: `video${mediaInfo.extension || ".mp4"}`,
            file_name: `video${mediaInfo.extension || ".mp4"}`,
            mime_type: mediaInfo.mimeType,
            file_size: item.video_item?.video_size || videoBuffer.length
          })
        } else {
          quoteMessage.push({ type: "text", text: "[引用视频加载失败]" })
        }
        quoteRawParts.push("[引用视频]")
      }
    }

    return {
      has_quote: quotedItems.length > 0 || !!meta,
      message: quoteMessage,
      raw_message: quoteRawParts.join(" "),
      img: this._extractImageUrls(quoteMessage),
      meta,
    }
  }

  async _parseItemList(botId, itemList) {
    const message = []
    const rawMessage = []
    const seenImages = new Set() 

    for (const item of itemList || []) {
      const type = item.type

      switch (type) {
        case 1: // 文本
          const text = item.text_item?.text || ""
          if (text) {
            message.push({ type: "text", text })
            rawMessage.push(text)
          }
          break

        case 2: // 图片
          const imageBuffer = await this._decodeInboundMedia(botId, item, "image_item")
          if (imageBuffer) {
            const b64 = `base64://${imageBuffer.toString("base64")}`
            if (seenImages.has(b64)) break 
            seenImages.add(b64)
            const mediaInfo = detectMediaFormat(imageBuffer, "image")
            message.push({
              type: "image",
              url: b64,
              file: b64,
              name: `image${mediaInfo.extension || ".jpg"}`,
              mime_type: mediaInfo.mimeType,
              file_size: imageBuffer.length,
            })
          } else {
            message.push({ type: "text", text: "[图片加载失败]" })
          }
          rawMessage.push("[图片]")
          break

        case 3: // 语音
          const voiceText = item.voice_item?.text
          if (voiceText) {
            message.push({ type: "text", text: voiceText })
            rawMessage.push(voiceText)
          } else {
            // 解析并下载解密语音 (.silk)
            const voiceBuffer = await this._decodeInboundMedia(botId, item, "voice_item")
            if (voiceBuffer) {
              const b64 = `base64://${voiceBuffer.toString("base64")}`
              const mediaInfo = detectMediaFormat(voiceBuffer, "voice.silk")
              message.push({
                type: "record",
                file: b64,
                url: b64,
                name: `voice${mediaInfo.extension || ".silk"}`,
                mime_type: mediaInfo.mimeType,
                file_size: voiceBuffer.length,
              })
            } else {
              message.push({ type: "text", text: "[语音加载失败]" })
            }
            rawMessage.push("[语音]")
          }
          break

        case 4: // 文件
          const dlAccount = config.accounts.find(a => a.bot_id === botId)
          if (dlAccount?.allow_download) {
            const fileBuffer = await this._decodeInboundMedia(botId, item, "file_item")
            if (fileBuffer) {
              const b64 = `base64://${fileBuffer.toString("base64")}`
              const fileName = item.file_item?.file_name || "file"
              const mediaInfo = detectMediaFormat(fileBuffer, fileName)
              message.push({
                type: "file",
                name: fileName,
                url: b64,
                file: b64,
                mime_type: mediaInfo.mimeType,
                file_size: fileBuffer.length,
              })
            } else {
              message.push({ type: "text", text: "[文件下载失败]" })
            }
          } else {
            message.push({
              type: "file",
              name: item.file_item?.file_name || "file",
              url: item.file_item?.media?.encrypt_query_param,
            })
          }
          rawMessage.push("[文件]")
          break

        case 5: // 视频
          const videoBuffer = await this._decodeInboundMedia(botId, item, "video_item")
          if (videoBuffer) {
            const b64 = `base64://${videoBuffer.toString("base64")}`
            const mediaInfo = detectMediaFormat(videoBuffer, "video.mp4")
            message.push({
              type: "video",
              url: b64,
              file: b64,
              name: `video${mediaInfo.extension || ".mp4"}`,
              file_name: `video${mediaInfo.extension || ".mp4"}`,
              mime_type: mediaInfo.mimeType,
              file_size: item.video_item?.video_size || videoBuffer.length
            })
          } else {
            message.push({ type: "text", text: "[视频加载失败]" })
          }
          rawMessage.push("[视频]")
          break

        default:
          rawMessage.push(`[未知类型:${type}]`)
      }
    }

    return { message, raw_message: rawMessage.join(" ") }
  }

  // Bot 发送“正在输入”状态
  async startTyping(botId, userId) {
    const bot = Bot[botId];
    if (!bot) return;

    const key = `${botId}:${userId}`;
    let state = this._typingStates.get(key);

    // 如果该用户已经在“正在输入”状态中，直接增加一个 owner 并返回 // 这里的 owner 机制防止多个插件同时触发冲突
    if (state) {
      const ownerId = crypto.randomUUID().slice(0, 8);
      state.owners.add(ownerId);
      return ownerId;
    }

    const ownerId = crypto.randomUUID().slice(0, 8);
    state = {
      ticket: null,
      contextToken: null,
      timer: null,
      autoStopTimer: null,
      /** ticket 自身的过期时间 */
      expire: 0,
      owners: new Set([ownerId])
    };
    this._typingStates.set(key, state);

    const perform = async () => {
      try {
        const contextToken = await this.getContextToken(botId, userId.replace(/^wx_/, ""));
        if (!contextToken) return;

        // 如果没有 ticket 或已过期(typing_ticket_ttl)，则重新获取
        if (!state.ticket || state.contextToken !== contextToken || Date.now() > state.expire) {
          const res = await bot.client.getTypingConfig(userId.replace(/^wx_/, ""), contextToken);
          state.ticket = res.typing_ticket;
          state.contextToken = contextToken;
          state.expire = Date.now() + config.typing_ticket_ttl;
        }

        if (state.ticket) {
          await bot.client.sendTypingState(userId.replace(/^wx_/, ""), state.ticket, false);
        }
      } catch (err) {
        // ticket 可能已失效：清空后下一轮续期会重新 getconfig
        state.ticket = null
        state.expire = 0
        logger.error(`[微信个人号] 发送正在输入状态失败: ${err.message}`);
      }
    };

    // 立即执行一次
    await perform();

    // 启动每 5 秒一次的“正在输入”状态续期（防止微信端自动消失）
    state.timer = setInterval(perform, config.typing_keepalive_interval);

    // 设置 typing_ttl_time 毫秒后强制停止
    state.autoStopTimer = setTimeout(() => {
      this.stopTyping(botId, userId, null);
    }, config.typing_ttl_time);

    return ownerId;
  }

  /**
   * @description: Bot 停止“正在输入”状态
   * @param {*} botId
   * @param {*} userId
   * @param {*} ownerId 如果传入了 ownerId，则只删除对应的触发源，如果没有指定 ownerId (强制停止) 或者所有触发源都已结束
   * @return {*}
   */
  async stopTyping(botId, userId, ownerId = null) {
    const key = `${botId}:${userId}`;
    const state = this._typingStates.get(key);
    if (!state) return;

    if (ownerId) {
      state.owners.delete(ownerId);
    }
    if (ownerId === null || state.owners.size === 0) {
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
      if (state.autoStopTimer) {
        clearTimeout(state.autoStopTimer);
        state.autoStopTimer = null;
      }

      if (state.ticket) {
        try {
          const bot = Bot[botId];
          await bot.client.sendTypingState(userId.replace(/^wx_/, ""), state.ticket, true);
        } catch (e) { }
      }
      this._typingStates.delete(key);
    }
  }

  // 构建 Yunzai 消息接收的 e 数据
  async makeMessage(botId, msg) {
    const fromUserId = msg.from_user_id
    const messageId = msg.message_id || msg.msg_id || this._makeMessageId()
    const clientId = msg.client_id || ""

    // 消息去重：使用 msg_id + client_id 组合
    if (!fromUserId) {
      if (config.debug) logger.mark("[微信个人号] 忽略缺少 from_user_id 的消息")
      return
    }

    const messageType = Number(msg.message_type)
    if (Array.isArray(config.ignore_message_types) && config.ignore_message_types.includes(messageType)) {
      if (config.debug) logger.mark(`[微信个人号] 忽略 message_type=${messageType} 的消息`)
      return
    }

    const dedupKey = `${botId}:${messageId}:${clientId}`
    if (this._messageCache.has(dedupKey)) return

    const { message, raw_message } = await this._parseItemList(botId, msg.item_list)

    // 从CDN获取引用消息的内容
    const quote = await this._parseQuotedItems(botId, msg.item_list)
    // 整理构建引用消息
    const quotedSource = this._buildQuotedSource(botId, msg, quote)
    // 将引用消息缓存下来供云崽 e.getReply 方法调用
    if (quotedSource) this._cacheMessage(botId, quotedSource)

    // 按用户保存上下文 token，避免不同会话互相覆盖。
    if (msg.context_token) {
      await this.setContextToken(botId, fromUserId, msg.context_token)
    }

    const accountInfo = config.accounts.find(a => a.bot_id === botId)
    const fallbackNickname = accountInfo?.nickname || fromUserId

    const data = {
      bot: Bot[botId],
      self_id: botId,
      raw: msg,
      post_type: "message",
      message_type: "private",
      user_id: `wx_${fromUserId}`,
      sender: {
        user_id: `wx_${fromUserId}`,
        nickname: msg.from_user_name || fallbackNickname,
      },
      message_id: messageId,
      message: quotedSource
        ? [{ type: "reply", id: quotedSource.message_id }, ...message]
        : [...message],
      raw_message,
      source: quotedSource ? {
        message_id: quotedSource.message_id,
        seq: quotedSource.seq,
        time: quotedSource.time,
        user_id: quotedSource.user_id,
        message: quotedSource.message,
        raw_message: quotedSource.raw_message,
        ...(quotedSource.img?.length ? { img: quotedSource.img } : {}),
        sender: quotedSource.sender,
      } : undefined,
      reply_id: quotedSource?.message_id,
      // 使用 JSON 深拷贝，避免云崽底层处理 message 数组时引发的 [Circular] 引用 bug
      original_message: JSON.parse(JSON.stringify(message)),
      original_raw_message: raw_message,
    }

    // 注入正在输入函数
    data.send_typing = async () => {
      return await this.startTyping(botId, data.user_id);
    };

    data.stop_typing = async (ownerId) => {
      return await this.stopTyping(botId, data.user_id, ownerId);
    };

    // 注入 getReply 函数，兼容 e.getReply(e.reply_id)
    data.getReply = async (replyId = data.reply_id) => {
      if (!replyId) return null;
      return this._getCachedMessage(botId, replyId);
    };

    // 不预设 data.img，交由 Yunzai dealEvent 从 e.message 中自动构建
    delete data.img

    this._cacheMessage(botId, data)

    if (config.debug) {
      logger.mark("引用解析: quote_raw_message =", quote.raw_message || "")
      logger.mark("引用解析: quote_message =", this._debugStringify(quote.message || []))
      logger.mark("引用解析: source =", this._debugStringify(data.source || {}))
      logger.mark("引用解析: final message =", this._debugStringify(data.message || []))
      logger.mark("引用解析: final raw_message =", data.raw_message || "")
    }

    Bot[botId].fl.set(data.user_id, data.sender)

    Bot.makeLog(
      "info",
      `好友消息：[${data.sender.nickname}] ${this.makeLog(raw_message)}`,
      `${data.self_id} <= ${data.user_id}`,
      true
    )
    Bot.em(`${data.post_type}.${data.message_type}`, data)

    // 只有消息成功完成解析并投递后才进入去重缓存，失败重试时不能提前跳过。
    this._messageCache.set(dedupKey, Date.now())
    while (this._messageCache.size > 500) {
      this._messageCache.delete(this._messageCache.keys().next().value)
    }
  }

  /** 语音原生发送：转 SILK -> media_type=4 上传 -> voice_item（失败返回 null，由调用方降级为文件） */
  async _buildVoiceItem(botId, file, toUserId, data = {}) {
    if (!file) return null

    const maxBytes = Math.max(Number(config.media_max_size_mb) || 100, 1) * 1024 * 1024
    const resolved = await resolveMediaRef(file, {
      timeoutMs: config.api_timeout,
      maxBytes,
      fileName: data.name || data.file_name,
    })

    const converted = await encodeToSilk(resolved.buffer, {
      sampleRate: config.voice_sample_rate,
      ffmpegPath: config.voice_ffmpeg_path || "ffmpeg",
      timeoutMs: config.api_timeout,
    })
    if (!converted.ok) {
      Bot.makeLog("warn", `语音转 SILK 失败: ${converted.reason}`, botId, true)
      return null
    }

    const { media } = await this.uploadMedia(botId, converted.silk, toUserId, {
      kind: "voice",
      fileName: "voice.silk",
    })

    const voiceItem = {
      type: 3,
      voice_item: {
        media,
        encode_type: SILK_ENCODE_TYPE,
        bits_per_sample: 16,
        sample_rate: converted.sampleRate,
      },
    }
    if (converted.duration) voiceItem.voice_item.playtime = Math.round(converted.duration)

    if (config.debug) {
      logger.mark(`语音原生发送: source=${converted.source} bytes=${converted.silk.length} playtime=${converted.duration || 0}`)
    }
    return voiceItem
  }

  // 上传文件到微信 CDN
  async uploadMedia(botId, file, toUserId = "", options = {}) {
    const bot = Bot[botId]
    if (!bot) throw new Error("Bot not found")

    const maxBytes = Math.max(Number(config.media_max_size_mb) || 100, 1) * 1024 * 1024
    let resolved
    try {
      resolved = await resolveMediaRef(file, {
        timeoutMs: config.api_timeout,
        maxBytes,
        fileName: options.fileName,
      })
    } catch (error) {
      const reason = error?.code || sanitizeMediaLogText(error?.message || "unknown error")
      throw new Error(`媒体解析失败 (${describeMediaRef(file)}): ${reason}`)
    }
    const fileBuffer = resolved.buffer
    const fileName = resolved.fileName

    const fileKey = crypto.randomUUID().replace(/-/g, "")
    const aesKeyHex = crypto.randomUUID().replace(/-/g, "")
    const rawMd5 = crypto.createHash("md5").update(fileBuffer).digest("hex")
    const cipherSize = AESUtils.aesPaddedSize(fileBuffer.length)

    // 消息段的语义决定上传类型，文件内容仅用于校验格式与保留扩展名。
    const expectedKind = options.kind || resolved.kind
    const mediaType =
      expectedKind === "image" ? 1 : expectedKind === "video" ? 2 : expectedKind === "voice" ? 4 : 3

    // 获取上传 URL
    const uploadUrlRes = await bot.client.getUploadUrl({
      filekey: fileKey,
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize: fileBuffer.length,
      rawfilemd5: rawMd5,
      filesize: cipherSize,
      no_need_thumb: true,
      aeskey: aesKeyHex,
    })

    if (config.debug)
      logger.mark("getUploadUrl 响应:", this._debugStringify(uploadUrlRes))

    const uploadParam = uploadUrlRes.upload_param
    const uploadFullUrl = uploadUrlRes.upload_full_url

    // 上传文件
    const encryptedParam = await bot.client.uploadToCdn(uploadFullUrl, uploadParam, fileKey, aesKeyHex, fileBuffer)

    if (config.debug)
      logger.mark(`CDN 上传返回 encryptedParam: [redacted], length=${encryptedParam?.length || 0}`)

    const aesKeyB64 = Buffer.from(aesKeyHex, "utf8").toString("base64")
    if (config.debug)
      logger.mark(`aes_key base64: [redacted], length=${aesKeyB64.length}`)

    return {
      media: {
        encrypt_query_param: encryptedParam,
        aes_key: aesKeyB64,
        encrypt_type: 1,
      },
      fileSize: cipherSize,
      rawSize: fileBuffer.length,
      fileName,
      mimeType: resolved.mimeType,
      format: resolved.format,
    }
  }

  _inferSegmentType(segment) {
    if (!segment || typeof segment !== "object") return ""
    if (segment.type) return segment.type

    const file = segment.file || segment.url || ""
    const name = segment.name || ""
    const source = typeof file === "string" ? file : name
    const normalized = String(source).toLowerCase()

    if (normalized.startsWith("base64://")) {
      try {
        const mediaInfo = detectMediaFormat(Buffer.from(String(file).slice(9), "base64"), name)
        if (mediaInfo.kind === "video") return "video"
        if (mediaInfo.kind === "audio") return "record"
      } catch { }
      return "image"
    }
    if (normalized.startsWith("data:image/")) return "image"
    if (normalized.startsWith("data:video/")) return "video"
    if (normalized.startsWith("data:audio/")) return "record"
    if (/\.(png|jpe?g|gif|webp|bmp|svg)(\?|#|$)/.test(normalized)) return "image"
    if (/\.(mp4|mov|m4v|webm|avi|mkv)(\?|#|$)/.test(normalized)) return "video"
    if (/\.(mp3|wav|ogg|aac|m4a|amr|silk)(\?|#|$)/.test(normalized)) return "record"
    if (file || name) return "file"
    return ""
  }

  _splitMessageItemList(itemList = []) {
    const batches = []
    let textParts = []

    const flushTextBatch = () => {
      if (!textParts.length) return
      const text = textParts.join("").trim()
      if (text) batches.push([{ type: 1, text_item: { text } }])
      textParts = []
    }

    for (const item of itemList) {
      if (item?.type === 1) {
        const text = item.text_item?.text
        if (typeof text === "string" && text) textParts.push(text)
        continue
      }

      flushTextBatch()
      if (item) batches.push([item])
    }

    flushTextBatch()
    return batches
  }

  // 构建Bot发送消息项 - 标准化与 Yunzai segment 兼容
  async makeMsg(data, msg) {
    if (!Array.isArray(msg)) msg = [msg]

    const itemList = []
    const msgs = []
    const forward = []

    for (let i of msg) {
      // 标准化消息格式
      if (typeof i !== "object") i = { type: "text", data: { text: i } }
      else if (!i.data) i = { type: this._inferSegmentType(i), data: { ...i, type: undefined } }

      switch (i.type) {
        case "text":
          if (i.data.text) {
            msgs.push({ type: "text", text: i.data.text })
            itemList.push({ type: 1, text_item: { text: i.data.text } })
          }
          break

        case "image":
          try {
            const userId = data.user_id?.replace(/^wx_/, "") || ""
            const { media, fileSize } = await this.uploadMedia(
              data.self_id,
              i.data.file || i.data.url,
              userId,
              { kind: "image", fileName: i.data.name || i.data.file_name },
            )
            msgs.push({ type: "image", ...i.data })
            itemList.push({
              type: 2,
              image_item: { media, mid_size: fileSize },
            })
          } catch (err) {
            Bot.makeLog("error", `上传图片失败: ${err.message}`, `${data.self_id} => ${data.user_id}`, true)
            itemList.push({ type: 1, text_item: { text: "[图片上传失败]" } })
          }
          break

        case "video":
          try {
            const userId = data.user_id?.replace(/^wx_/, "") || ""
            const { media, fileSize } = await this.uploadMedia(
              data.self_id,
              i.data.file || i.data.url,
              userId,
              { kind: "video", fileName: i.data.name || i.data.file_name },
            )
            msgs.push({ type: "video", ...i.data })
            itemList.push({
              type: 5,
              video_item: { media, video_size: fileSize },
            })
          } catch (err) {
            Bot.makeLog("error", `上传视频失败: ${err.message}`, `${data.self_id} => ${data.user_id}`, true)
            itemList.push({ type: 1, text_item: { text: "[视频上传失败]" } })
          }
          break

        case "file":
          try {
            const userId = data.user_id?.replace(/^wx_/, "") || ""
            const { media, rawSize, fileName } = await this.uploadMedia(
              data.self_id,
              i.data.file || i.data.url,
              userId,
              { kind: "file", fileName: i.data.name || i.data.file_name },
            )
            msgs.push({ type: "file", ...i.data })
            itemList.push({
              type: 4,
              file_item: {
                media,
                file_name: fileName,
                len: String(rawSize),
              },
            })
          } catch (err) {
            Bot.makeLog("error", `上传文件失败: ${err.message}`, `${data.self_id} => ${data.user_id}`, true)
            itemList.push({ type: 1, text_item: { text: "[文件上传失败]" } })
          }
          break

        case "record": {
          const userId = data.user_id?.replace(/^wx_/, "") || ""
          const voiceMode = String(config.voice_send_mode || "auto").toLowerCase()

          // 优先按协议原生发送语音（voice_item + media_type=4）
          if (voiceMode !== "file") {
            try {
              const voiceItem = await this._buildVoiceItem(data.self_id, i.data.file || i.data.url, userId, i.data)
              if (voiceItem) {
                msgs.push({ type: "record", ...i.data })
                itemList.push(voiceItem)
                break
              }
            } catch (err) {
              Bot.makeLog("warn", `语音原生发送失败: ${err.message}`, `${data.self_id} => ${data.user_id}`, true)
            }

            if (voiceMode === "native") {
              Bot.makeLog("error", "语音原生发送失败（voice_send_mode=native）", `${data.self_id} => ${data.user_id}`, true)
              itemList.push({ type: 1, text_item: { text: "[语音发送失败]" } })
              break
            }
          }

          // 降级：作为文件发送
          try {
            const { media, rawSize, fileName } = await this.uploadMedia(
              data.self_id,
              i.data.file || i.data.url,
              userId,
              { kind: "file", fileName: i.data.name || i.data.file_name || "voice_record" },
            )
            msgs.push({ type: "record", ...i.data })
            itemList.push({
              type: 4,
              file_item: {
                media,
                file_name: fileName,
                len: String(rawSize),
              },
            })
          } catch (err) {
            Bot.makeLog("error", `转发语音为文件失败: ${err.message}`, `${data.self_id} => ${data.user_id}`, true)
            itemList.push({ type: 1, text_item: { text: "[语音上传失败]" } })
          }
          break
        }

        case "at":
        case "reply":
          // 微信个人号不支持 AT 和回复功能，跳过
          continue

        case "button":
          // QQBot 兼容按钮在微信个人号侧无意义，避免被 default 分支序列化成文本发出去
          continue

        case "node":
          forward.push(...this._normalizeForwardEntries(i.data, data.raw_message))
          // 转发消息，暂不支持
          forward.push(...i.data)
          continue

        case "raw":
          // 原始数据透传
          msgs.push(i.data)
          break

        default:
          // 未知类型转为文本
          const text = JSON.stringify(i)
          msgs.push({ type: "text", text })
          itemList.push({ type: 1, text_item: { text } })
      }
    }

    return { itemList, msgs, forward }
  }

  // 发送好友消息
  async sendFriendMsg(data, msg) {
    const botId = data.self_id
    const segmentTypes = (Array.isArray(msg) ? msg : [msg]).map(item => {
      if (typeof item !== "object" || item === null) return typeof item
      return item.type || "object"
    })

    const { itemList, msgs, forward } = await this.makeMsg(data, msg)
    const normalizedForward = this._normalizeForwardEntries(forward, data.raw_message)
    const messageBatches = this._splitMessageItemList(itemList)

    // 从 Redis 中读取目标用户自己的 contextToken。
    const targetUserId = data.user_id.replace(/^wx_/, "")
    const contextToken = await this.getContextToken(botId, targetUserId)
    if (!contextToken) {
      Bot.makeLog(
        "error",
        "缺少上下文 contextToken，无法发送消息。请先让对方给你发一条消息。",
        `${data.self_id} => ${data.user_id}`,
        true
      )
      return { error: "缺少上下文 contextToken ，无法发送消息。请先让对方给你发一条消息。" }
    }

    if (!messageBatches.length && !normalizedForward.length) {
      const reason = "empty_or_unsupported_message"
      Bot.makeLog(
        "info",
        `跳过空消息发送：${reason} types=${segmentTypes.join(",")}`,
        `${data.self_id} => ${data.user_id}`,
        true
      )
      return { data: { skipped: true, reason, segment_types: segmentTypes } }
    }

    try {
      // 停止该用户的“正在输入”状态
      this.stopTyping(botId, data.user_id);

      // 1. 只有合并转发消息 (没有普通图文)
      if (!itemList.length) {
        if (config.debug) logger.mark(`发送转发兼容消息: count=${normalizedForward.length}`)
        const forwardResult = await Bot.sendForwardMsg(msg => this.sendFriendMsg(data, msg), normalizedForward)
        // 取转发消息的第一条 result
        const firstResult = (Array.isArray(forwardResult) && forwardResult.length > 0) ? forwardResult[0] : {}
        // 兼容云崽加个时间戳
        firstResult.time ??= Date.now();
        return { ...firstResult, data: { forward: forwardResult } }
      }

      // 2. 发送普通消息
      Bot.makeLog(
        "info",
        `发送好友消息：${this.makeLog(messageBatches)}`,
        `${data.self_id} => ${data.user_id}`,
        true
      )
      if (config.debug) {
        logger.mark("发送好友消息[原始] msgs:", this._debugStringify(msgs))
        logger.mark("发送好友消息[原始] itemList:", this._debugStringify(itemList))
        logger.mark("发送好友消息[最终] batches:", this._debugStringify(messageBatches))
      }
      const sendResults = []
      for (const batch of messageBatches) {
        const sendResult = await Bot[botId].client.sendMessage(
          data.user_id.replace(/^wx_/, ""),
          batch,
          contextToken,
        )
        const sentMessageId = sendResult?.message_id || sendResult?.msg_id
        if (config.verify_send_message_id !== false && !sentMessageId) {
          Bot.makeLog(
            "warn",
            "sendmessage 未返回 message_id，消息可能被静默丢弃，建议重新登录该账号",
            `${data.self_id} => ${data.user_id}`,
            true,
          )
        }
        sendResults.push(sendResult)
      }
      const result = sendResults[0] || {}

      // 兼容云崽加个时间戳
      result.time ??= Date.now();
      if (config.debug) logger.mark("发送消息结果:", this._debugStringify(sendResults))

      // 3. 混合消息场景：发完普通消息后，还带有合并转发节点
      if (normalizedForward.length) {
        if (config.debug) logger.mark(`发送转发兼容消息: count=${normalizedForward.length}`)
        const forwardResult = await Bot.sendForwardMsg(msg => this.sendFriendMsg(data, msg), normalizedForward)

        // 混合消息的第一条必定是普通消息的 result，所以把 result 展开在最外层
        return { ...result, data: { message: sendResults, forward: forwardResult } }
      }

      // 4. 只有普通消息
      return sendResults.length > 1 ? { ...result, data: { message: sendResults } } : result
    } catch (err) {
      if (config.debug) logger.mark(`发送消息异常: ${err.message}`);

      let errMsg = err.message
      const contextExpired =
        err?.ret === -2 ||
        err?.kind === ErrorKind.PARAM ||
        String(err?.message || "").includes("ret=-2")

      if (isSessionExpiredError(err) || isTokenInvalidError(err)) {
        await this.clearContextToken(botId, targetUserId)
        errMsg = "登录凭证已失效，请重新扫码登录。"
      } else if (contextExpired) {
        await this.clearContextToken(botId, targetUserId)
        errMsg = "上下文 contextToken 已过期，请先让对方给你发一条消息。"
      }

      Bot.makeLog("error", `发送消息失败: ${errMsg}`, `${data.self_id} => ${data.user_id}`, true)
      return { error: errMsg }
    }
  }

  // 撤回消息 (微信个人号协议不支持)
  async recallMsg(data, messageId) {
    Bot.makeLog("info", `撤回消息：${messageId} (不支持)`, data.self_id)
    return { error: "微信个人号协议不支持撤回消息" }
  }

  // 获取好友信息
  async getFriendInfo(data) {
    // 微信 ilink 协议没有直接获取用户信息接口
    const account = config.accounts.find(a => a.bot_id === data.self_id)
    const fallbackNickname = account?.nickname || data.user_id
    return {
      user_id: data.user_id,
      nickname: data.sender?.nickname || fallbackNickname,
    }
  }

  // pickFriend 实现 - 兼容 OneBotv11 签名
  async getMsg(data, message_id) {
    return this._getCachedMessage(data.self_id, message_id)
  }

  async getFriendMsgHistory(data, message_seq, count = 1, reverseOrder = true) {
    // TODO: 如果Wechat开放获取对话历史记录API再重构此函数, 目前仅返回空数组
    const message = this._getCachedMessage(data.self_id, message_seq)
    if (!message) return []
    return Array.from({ length: Math.max(1, count) }, () => message).slice(0, 1)
  }

  pickFriend(data, user_id) {
    const self_id = data.self_id
    if (typeof user_id !== "string") user_id = String(user_id)
    user_id = user_id.replace(/^wx_/, "")
    const full_user_id = `wx_${user_id}`

    const i = {
      ...Bot[self_id]?.fl?.get(full_user_id),
      self_id,
      bot: Bot[self_id],
      user_id: full_user_id,
    }

    return {
      ...i,
      sendMsg: msg => this.sendFriendMsg(i, msg),
      getMsg: message_id => this.getMsg(i, message_id),
      recallMsg: message_id => this.recallMsg(i, message_id),
      getInfo: () => this.getFriendInfo(i),
      getChatHistory: (message_seq, count, reverseOrder = true) => this.getFriendMsgHistory(i, message_seq, count, reverseOrder),
      getAvatarUrl: () => Promise.resolve(""),
    }
  }

  // 消息轮询循环
  async startPolling(botId) {
    const bot = Bot[botId]
    if (!bot) return
    /** 连续错误计数，用于优化重连休眠时间 */
    let errorCount = 0;

    while (Bot[botId] && !Bot[botId]._stop) {
      try {
        const wxData = await this.getWxData(botId)
        const syncBuf = wxData.syncBuf || ""
        const result = await bot.client.getUpdates(syncBuf)
        errorCount = 0;

        // 全部消息处理成功后再推进游标，避免处理中途失败造成消息永久丢失。
        await processUpdateBatch(result, {
          isStopped: () => !Bot[botId] || Bot[botId]._stop,
          handleMessage: msg => this.makeMessage(botId, msg),
          commitSyncBuf: nextSyncBuf => this.setWxData(botId, "syncBuf", nextSyncBuf),
        })
      } catch (err) {
        // 会话过期 / Token 失效：清空游标与上下文，标记失效并通知主人
        if (isSessionExpiredError(err) || isTokenInvalidError(err)) {
          await this._handleAccountOffline(botId, bot, err)
          break
        }

        // 长轮询超时或连接被主动截断属于正常现象，立即续订
        if (isTimeoutError(err)) continue

        // 其他网络波动异常（走自动重连逻辑）
        errorCount++
        const sleepTime = Math.min(errorCount * 5000, 300000)
        Bot.makeLog("warn", `微信消息轮询断开 (尝试第${errorCount}次重连，休眠${sleepTime / 1000}s): ${err.message}`, botId)
        await Bot.sleep(sleepTime)
      }
    }
  }

  /** 按当前配置构造协议客户端（超时 / 重试 / 协议版本集中在这里） */
  _createClient(options = {}) {
    return new WeixinClient({
      id: options.id || "weixin-oc",
      baseUrl: options.baseUrl || config.base_url,
      cdnBaseUrl: config.cdn_base_url,
      apiTimeout: config.api_timeout,
      longPollTimeout: (Number(config.long_poll_timeout) || 35000) + (Number(config.long_poll_grace_ms) || 0),
      maxRetries: config.api_max_retries,
      retryBaseMs: config.api_retry_base_ms,
      channelVersion: config.channel_version,
      appVersion: parseVersion(config.app_client_version),
      botAgent: config.bot_agent,
      token: options.token,
      logger,
    })
  }

  /** 会话过期 / Token 失效的统一收尾：清状态、标记失效、通知主人 */
  async _handleAccountOffline(botId, bot, err) {
    const account = config.accounts.find(a => a.bot_id === botId)
    if (account && bot?.client?.token === account.token) {
      account.token = ""
      account.isDisable = true
      this.configSaveDebounced(account.user_id)
    }

    // 清掉游标与 context_token，避免重新登录后串号或重复投递
    await this.clearWxData(botId)

    if (Bot[botId] === bot) await this.destroyBot(botId)

    const eventData = {
      self_id: botId,
      post_type: "system",
      notice_type: "offline",
      sub_type: "token",
      time: Math.floor(Date.now() / 1000),
      message: "微信 Token 已过期或在其他设备登录，账号已下线",
      tag: "账号下线",
    }
    Bot.makeLog("info", `${eventData.tag}：${err?.message || err}`, botId)
    Bot.sendMasterMsg(`[${eventData.self_id}] ${eventData.tag}：${eventData.message}`)
    Bot.em(`${eventData.post_type}.${eventData.notice_type}.${eventData.sub_type}`, eventData)
  }

  // 连接微信
  async connect(accountConfig = null) {
    const client = this._createClient({
      id: "temp",
      baseUrl: accountConfig?.base_url || config.base_url,
      token: accountConfig?.token,
    })

    // 如果没有 token，需要扫码登录
    if (!accountConfig?.token) {
      return { needLogin: true, client }
    }

    // 从 Redis 获取当前账号的 syncBuf
    let syncBuf = ""
    if (accountConfig?.bot_id) {
      const wxData = await this.getWxData(accountConfig.bot_id)
      syncBuf = wxData.syncBuf
    }

    // 验证 token 是否有效 (通过调用 getUpdates)
    try {
      await client.getUpdates(syncBuf || "")
    } catch (err) {
      const errorMsg = err.stack || err.message || String(err)
      if (config.debug)
        logger.mark(`[Token验证] 测试结果异常信息:\n${errorMsg}`)

      if (isSessionExpiredError(err) || isTokenInvalidError(err)) {
        return { needLogin: true, client, error: `Token 已过期: ${err.message}` }
      }

      if (isTimeoutError(err) || err?.kind === ErrorKind.NETWORK) {
        // Token 大概率是正常的，仅仅是网络阻断或长连接挂起，跳过错误让其继续创建 Bot 并由底层重连接手
      } else {
        // 出现其他所有非正常的 API 报错
        return { needLogin: true, client, error: `Token 验证失败: ${err.message}` }
      }
    }

    // Token 有效或由于正常波动允许通行，创建 bot
    return this.createBot(accountConfig, client)
  }

  // 创建 Bot 实例
  async createBot(accountConfig, client) {
    const id = accountConfig.bot_id

    Bot[id] = {
      adapter: this,
      client: client,
      info: {
        user_id: accountConfig.user_id,
        nickname: accountConfig.nickname || accountConfig.user_id,
      },
      uin: id,
      get nickname() { return this.info.nickname },
      version: {
        id: this.id,
        name: this.name,
        version: this.version,
      },
      stat: { start_time: Date.now() / 1000 },
      pickFriend: (user_id) => this.pickFriend({ self_id: id }, user_id),
      get pickUser() { return this.pickFriend },
      getMsg: async (message_id) => this.getMsg({ self_id: id }, message_id),
      fl: new Map(),
      gl: new Map(),
      gml: new Map(),
      _stop: false,
    }

    // 注册到 Bot.bots，供 prepareEvent 使用
    Bot.bots[id] = Bot[id]
    this.bots.set(id, Bot[id])

    // 启动消息轮询
    this.startPolling(id)

    Bot.makeLog("mark", `${this.name}(${this.id}) 已连接: ${accountConfig.nickname}`, id)
    Bot.em(`connect.${id}`, { self_id: id })

    return { success: true, id }
  }

  // 加载所有账号
  async load() {
    // 防止重复加载
    if (this._loaded) return
    this._loaded = true

    let needSave = false
    for (const account of config.accounts || []) {

      // 兼容性清理：如果 Config 存在这三个属性则删掉并标记需保存以瘦身 // TODO: 下个月删除此段代码
      if ("sync_buf" in account || "context_token" in account || "context_tokens" in account) {
        delete account.sync_buf
        delete account.context_token
        delete account.context_tokens
        needSave = true
      }

      const botId = account.bot_id
      // 跳过已连接的账号
      if (Bot[botId] && !Bot[botId]._stop) {
        Bot.makeLog("info", `微信账号已在连接中: ${account.nickname || account.user_id}`, "WeixinOC")
        continue
      }
      if (account.isDisable) {
        Bot.makeLog("info", `微信账号已失效，跳过连接: ${account.nickname || account.user_id}`, "WeixinOC")
        continue
      }
      if (account.token) {
        Bot.makeLog("info", `正在连接微信账号: ${account.nickname || account.user_id}`, "WeixinOC")
        let result
        try {
          result = await this.connect(account)
        } catch (err) {
          // 单个账号失败不影响其它账号上线
          Bot.makeLog("error", `微信账号 [${account.nickname || account.user_id}] 连接失败: ${err.message}`, "WeixinOC")
          continue
        }

        // 启动时发现 Token 过期，直接清除，避免出现无法响应的僵尸账号
        if (result?.needLogin) {
          Bot.makeLog("mark", `微信账号 [${account.nickname || account.user_id}] 登录凭证已失效，请发送 #微信个人号登录 重新扫码！(原因: ${result.error})`, "WeixinOC")
          account.token = ""
          account.isDisable = true
          await this.clearWxData(account.bot_id)
          needSave = true
        } else {
          await Bot.sleep(2000) // 错峰加载
        }
      }
    }
    if (needSave) await configSave()
  }

  // 销毁 Bot 实例并清理资源
  async destroyBot(botId) {
    if (Bot[botId]) {
      Bot[botId]._stop = true
      await Bot.sleep(1000)
      this.bots.delete(botId)
      if (Bot.bots) delete Bot.bots[botId]
      delete Bot[botId]
      Bot.makeLog("mark", `${this.name} 已断开: ${botId}`, botId)
    }
  }

  // 扫码登录流程（完整状态机：wait / scaned / scaned_but_redirect / need_verifycode / confirmed / expired / denied / binded_redirect）
  async startLogin(e, options = {}) {
    const client = this._createClient({ id: "login" })

    // 1. 获取二维码（带上已登录 token，便于服务端识别“已绑定”场景）
    let qrcodeData
    try {
      qrcodeData = await client.getQRCode({
        botType: config.bot_type,
        localTokenList: (config.accounts || []).map(account => account.token).filter(Boolean),
      })
      if (config.debug) logger.mark("二维码响应:", this._debugStringify(qrcodeData))
    } catch (err) {
      e.reply(`获取二维码失败: ${err.message}`, true)
      return false
    }

    const qrcode = qrcodeData.qrcode
    const qrcodeUrl = qrcodeData.qrcode_img_content
    if (!qrcode || !qrcodeUrl) {
      e.reply("获取二维码失败: 返回数据缺少二维码内容", true)
      logger.error("QRCode response:", qrcodeData)
      return false
    }

    // 2. 生成二维码图片 (使用完整URL)
    let qrImage
    try {
      qrImage = await QRCode.toDataURL(qrcodeUrl, { width: 300, margin: 2 })
      qrImage = qrImage.replace(/^data:image\/png;base64,/, "")
    } catch (err) {
      logger.error("生成二维码图片失败:", err)
    }

    // 3. 发送二维码
    if (qrImage) {
      await e.reply(["请使用微信扫码登录:", segment.image(`base64://${qrImage}`)], true, { recallMsg: 115 })
    } else {
      await e.reply(`请使用微信扫码登录，或手动访问:\n${qrcodeUrl}`, true, { recallMsg: 115 })
    }

    // 给后台运维或纯命令行服务器使用的链接
    logger.mark(`[微信扫码登录] 如果无法在聊天查看图片，可复制此链接在浏览器访问: https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qrcodeUrl)}`)

    const startTime = Date.now()
    const maxWait = Number(config.login_max_wait) || 5 * 60 * 1000
    let redirectHost = ""
    let verifyCode = ""
    let notifiedScanned = false

    while (Date.now() - startTime < maxWait) {
      await Bot.sleep(config.qr_poll_interval)

      let status
      try {
        status = await client.pollQRStatus(qrcode, { redirectHost, verifyCode })
      } catch (err) {
        // 长轮询超时 / 网络抖动都按“继续等待”处理
        if (!isTimeoutError(err) && err?.kind !== ErrorKind.NETWORK) {
          logger.error("轮询二维码状态失败:", err)
        }
        continue
      }

      const parsed = parseLoginStatus(status, { defaultBaseUrl: config.base_url })

      if (parsed.state === "confirmed") {
        return await this._finishLogin(e, parsed)
      }

      if (parsed.state === "pending") {
        if (parsed.redirectHost) redirectHost = parsed.redirectHost
        if (!notifiedScanned && parsed.raw === "scaned") {
          notifiedScanned = true
          e.reply("已扫码，请在手机上确认登录", true)
        }
        continue
      }

      if (parsed.state === "need_verify_code") {
        const code = await this._promptVerifyCode(e, options)
        if (!code) {
          e.reply("未提供验证码，登录已取消", true)
          return false
        }
        verifyCode = code
        continue
      }

      if (parsed.state === "retry") continue

      // already_bound / verify_blocked / denied / expired / error
      if (parsed.state === "already_bound") {
        e.reply("该微信账号已绑定其它 Bot，请先在原设备解绑，或使用 #微信个人号列表 查看已登录账号", true)
        return false
      }
      e.reply(parsed.message || "登录失败，请重试", true)
      return false
    }

    e.reply("登录超时，请重新尝试", true)
    return false
  }

  /** 登录成功后的落库与上线 */
  async _finishLogin(e, parsed) {
    const existing = config.accounts.find(account => account.user_id === parsed.userId)
    let botId

    if (existing) {
      existing.token = parsed.token
      existing.account_id = parsed.accountId
      existing.base_url = parsed.baseUrl
      existing.nickname = existing.nickname || parsed.nickname || parsed.userId
      existing.isDisable = false
      if (!existing.bot_id) existing.bot_id = this._getNextBotId()
      botId = existing.bot_id

      // 旧会话状态全部作废，避免游标 / 上下文串号
      if (Bot[botId]) await this.destroyBot(botId)
      await this.clearWxData(botId)
    } else {
      botId = this._getNextBotId()
      config.accounts.push({
        bot_id: botId,
        token: parsed.token,
        account_id: parsed.accountId,
        user_id: parsed.userId,
        nickname: parsed.nickname || parsed.userId,
        base_url: parsed.baseUrl,
      })
    }

    await configSave()
    const currentAccount = config.accounts.find(account => account.user_id === parsed.userId)

    const result = await this.createBot(
      currentAccount,
      this._createClient({
        id: currentAccount.bot_id,
        baseUrl: currentAccount.base_url || config.base_url,
        token: currentAccount.token,
      }),
    )

    if (result?.success) {
      e.reply(
        `微信登录成功:\n e.nickname: ${currentAccount.nickname}\n e.user_id: wx_${currentAccount.user_id}\n Bot.uin: ${currentAccount.bot_id}\n\n可用指令:\n #微信个人号列表\n #微信个人号设置昵称\n 在微信中发送 #设置主人`,
        true,
      )
    }
    return true
  }

  /** 需要验证码时，向发起登录的会话索要一次输入 */
  async _promptVerifyCode(e, options = {}) {
    if (typeof options.promptVerifyCode !== "function") return ""
    let code = ""
    try {
      code = String(await options.promptVerifyCode() || "").trim()
    } catch (err) {
      logger.error("获取验证码失败:", err)
      return ""
    }
    if (!isValidVerifyCode(code)) {
      e.reply("验证码格式不正确（应为纯数字），登录已取消", true)
      return ""
    }
    return code
  }

}

// 注册适配器
Bot.adapter.push(adapter)
// 启动时加载
adapter.load()

if (!global.segment) {
  global.segment = (await import("oicq")).segment;
}
let ret = [];
const files = fs
  .readdirSync(new URL('./apps', import.meta.url))
  .filter((file) => file.endsWith('.js'));
files.forEach((file) => {
  ret.push(import(`./apps/${file}`))
})
ret = await Promise.allSettled(ret);
let apps = {};
for (let i in files) {
  let name = files[i].replace('.js', '');
  if (ret[i].status !== 'fulfilled') {
    logger.error(`[微信个人号] 载入插件错误：${logger.red(name)}`);
    logger.error(ret[i].reason);
    continue;
  }
  apps[name] = ret[i].value[Object.keys(ret[i].value)[0]];
}
export { apps };

logger.info(logger.green("- 微信个人号适配器插件 加载完成"))
