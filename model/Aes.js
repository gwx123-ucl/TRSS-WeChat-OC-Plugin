/**
 * 微信 CDN 媒体加解密工具（AES-128/192/256-ECB + PKCS7）
 *
 * - 纯 node:crypto 实现，不依赖云崽运行时，便于单测
 * - 微信侧存在三种 aes_key 编码：base64(原始字节) / base64(hex 字符串) / 裸 hex
 */

import crypto from "node:crypto"

function getAlgorithm(key) {
  switch (key.length) {
    case 16:
      return "aes-128-ecb"
    case 24:
      return "aes-192-ecb"
    case 32:
      return "aes-256-ecb"
    default:
      throw new Error(`Unsupported AES key length: ${key.length}`)
  }
}

/** PKCS7 填充：长度恰为块大小整数倍时也要补满一整块 */
function pkcs7Pad(data, blockSize = 16) {
  const padLen = blockSize - (data.length % blockSize)
  return Buffer.concat([data, Buffer.alloc(padLen, padLen)])
}

/** PKCS7 去填充：填充字节非法时原样返回，避免把脏数据静默截断 */
function pkcs7Unpad(data, blockSize = 16) {
  if (!data || data.length === 0) return data
  const padLen = data[data.length - 1]
  if (padLen <= 0 || padLen > blockSize || padLen > data.length) return data
  for (let i = data.length - padLen; i < data.length; i++) {
    if (data[i] !== padLen) return data
  }
  return data.subarray(0, data.length - padLen)
}

/** 裸 ECB 加密（调用方自行填充） */
function encryptRaw(data, key) {
  const cipher = crypto.createCipheriv(getAlgorithm(key), key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

/** 裸 ECB 解密（不做去填充） */
function decryptRaw(data, key) {
  const decipher = crypto.createDecipheriv(getAlgorithm(key), key, null)
  decipher.setAutoPadding(false)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

function encrypt(data, key) {
  return encryptRaw(data, key)
}

function decrypt(data, key) {
  return pkcs7Unpad(decryptRaw(data, key))
}

/** PKCS7 之后的密文长度，getuploadurl 的 filesize 字段必须用它 */
function aesPaddedSize(size) {
  const raw = Number(size) || 0
  return raw + (16 - (raw % 16) || 16)
}

const HEX_KEY_RE = /^([0-9a-fA-F]{32}|[0-9a-fA-F]{48}|[0-9a-fA-F]{64})$/

/**
 * 解析微信下发的 aes_key
 * @returns {Buffer|null} 16/24/32 字节密钥，无法识别时返回 null
 */
function parseMediaAesKey(aesKey) {
  if (!aesKey || typeof aesKey !== "string") return null
  const trimmed = aesKey.trim()
  if (!trimmed) return null

  if (HEX_KEY_RE.test(trimmed)) return Buffer.from(trimmed, "hex")

  let decoded
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    decoded = Buffer.from(padded, "base64")
  } catch {
    return null
  }
  if (!decoded.length) return null

  const decodedText = decoded.toString("utf8").trim()
  if (HEX_KEY_RE.test(decodedText)) return Buffer.from(decodedText, "hex")
  if ([16, 24, 32].includes(decoded.length)) return decoded
  return null
}

/** 出站媒体：明文 -> 密文 */
function encryptMedia(plainBuffer, key) {
  return encryptRaw(pkcs7Pad(plainBuffer), key)
}

/** 入站媒体：密文 -> 明文 */
function decryptMedia(encryptedBuffer, key) {
  return decrypt(encryptedBuffer, key)
}

export const AesUtils = {
  getAlgorithm,
  pkcs7Pad,
  pkcs7Unpad,
  encrypt,
  decrypt,
  encryptRaw,
  decryptRaw,
  aesPaddedSize,
  parseMediaAesKey,
  encryptMedia,
  decryptMedia,
}

export {
  getAlgorithm,
  pkcs7Pad,
  pkcs7Unpad,
  encrypt,
  decrypt,
  encryptRaw,
  decryptRaw,
  aesPaddedSize,
  parseMediaAesKey,
  encryptMedia,
  decryptMedia,
}

export default AesUtils