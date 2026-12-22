import assert from "node:assert/strict"
import crypto from "node:crypto"
import test from "node:test"

import { AesUtils } from "../model/Aes.js"

const KEY_HEX = "000102030405060708090a0b0c0d0e0f"

test("PKCS7 填充与去填充", () => {
  const data = Buffer.from("hello")
  const padded = AesUtils.pkcs7Pad(data)
  assert.equal(padded.length, 16)
  assert.equal(padded[padded.length - 1], 11)
  assert.deepEqual(AesUtils.pkcs7Unpad(padded), data)

  const exact = Buffer.alloc(16, 1)
  const paddedExact = AesUtils.pkcs7Pad(exact)
  assert.equal(paddedExact.length, 32)
  assert.deepEqual(AesUtils.pkcs7Unpad(paddedExact), exact)
})

test("非法填充不会被静默截断", () => {
  const dirty = Buffer.from([1, 2, 3, 4, 99])
  assert.deepEqual(AesUtils.pkcs7Unpad(dirty), dirty)
  assert.deepEqual(AesUtils.pkcs7Unpad(Buffer.alloc(0)), Buffer.alloc(0))
})

test("密文长度与 PKCS7 一致", () => {
  assert.equal(AesUtils.aesPaddedSize(0), 16)
  assert.equal(AesUtils.aesPaddedSize(1), 16)
  assert.equal(AesUtils.aesPaddedSize(15), 16)
  assert.equal(AesUtils.aesPaddedSize(16), 32)
  assert.equal(AesUtils.aesPaddedSize(17), 32)
})

test("AES-128-ECB 与 FIPS-197 标准向量一致", () => {
  const key = Buffer.from(KEY_HEX, "hex")
  const plain = Buffer.from("00112233445566778899aabbccddeeff", "hex")
  const cipher = AesUtils.encryptRaw(plain, key)
  assert.equal(cipher.toString("hex"), "69c4e0d86a7b0430d8cdb78070b4c55a")
  assert.deepEqual(AesUtils.decryptRaw(cipher, key), plain)
})

test("媒体加解密往返", () => {
  const key = Buffer.from(KEY_HEX, "hex")
  for (const size of [0, 1, 15, 16, 17, 4096]) {
    const plain = crypto.randomBytes(size)
    const encrypted = AesUtils.encryptMedia(plain, key)
    assert.equal(encrypted.length, AesUtils.aesPaddedSize(size))
    assert.deepEqual(AesUtils.decryptMedia(encrypted, key), plain)
  }
})

test("支持 192 / 256 位密钥", () => {
  for (const keyLen of [24, 32]) {
    const key = crypto.randomBytes(keyLen)
    const plain = Buffer.from("trss-yunzai")
    assert.deepEqual(AesUtils.decrypt(AesUtils.encrypt(AesUtils.pkcs7Pad(plain), key), key), plain)
  }
  assert.throws(() => AesUtils.getAlgorithm(Buffer.alloc(15)), /Unsupported AES key length/)
})

test("aes_key 三种编码都能解析", () => {
  const raw = Buffer.from(KEY_HEX, "hex")

  // 1) 裸 hex
  assert.deepEqual(AesUtils.parseMediaAesKey(KEY_HEX), raw)
  assert.deepEqual(AesUtils.parseMediaAesKey(KEY_HEX.toUpperCase()), raw)

  // 2) base64(原始 16 字节)
  assert.deepEqual(AesUtils.parseMediaAesKey(raw.toString("base64")), raw)

  // 3) base64(hex 字符串)
  assert.deepEqual(AesUtils.parseMediaAesKey(Buffer.from(KEY_HEX, "utf8").toString("base64")), raw)

  // base64url 与缺失填充
  const base64url = raw.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  assert.deepEqual(AesUtils.parseMediaAesKey(base64url), raw)
})

test("无法识别的 aes_key 返回 null", () => {
  assert.equal(AesUtils.parseMediaAesKey(""), null)
  assert.equal(AesUtils.parseMediaAesKey("   "), null)
  assert.equal(AesUtils.parseMediaAesKey(null), null)
  assert.equal(AesUtils.parseMediaAesKey(12345), null)
  assert.equal(AesUtils.parseMediaAesKey("not-a-key"), null)
})