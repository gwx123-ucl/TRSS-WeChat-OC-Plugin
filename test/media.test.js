import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  describeMediaRef,
  detectMediaFormat,
  resolveMediaRef,
  sanitizeMediaLogText,
} from "../model/Media.js"

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(16, 1)])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 2)])

test("按内容识别媒体格式", () => {
  assert.equal(detectMediaFormat(PNG, "x.bin").format, "png")
  assert.equal(detectMediaFormat(JPEG, "x.bin").format, "jpg")
  assert.equal(detectMediaFormat(PNG, "x.bin").kind, "image")
  assert.equal(detectMediaFormat(Buffer.from("unknown"), "clip.mp4").format, "mp4")
})

test("Buffer / base64 / data URI 解析", async () => {
  const fromBuffer = await resolveMediaRef(PNG)
  assert.equal(fromBuffer.format, "png")
  assert.equal(fromBuffer.buffer.length, PNG.length)

  const fromBase64 = await resolveMediaRef(`base64://${PNG.toString("base64")}`, { fileName: "a.bin" })
  assert.equal(fromBase64.format, "png")
  assert.equal(fromBase64.fileName, "a.png")

  const dataUri = `data:image/png;base64,${PNG.toString("base64")}`
  const fromDataUri = await resolveMediaRef(dataUri)
  assert.equal(fromDataUri.mimeType, "image/png")
})

test("本地文件与大小上限", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wechat-oc-media-"))
  const file = path.join(dir, "photo.bin")
  await fs.writeFile(file, PNG)

  const resolved = await resolveMediaRef(file)
  assert.equal(resolved.format, "png")
  assert.equal(resolved.fileName, "photo.png")

  await assert.rejects(() => resolveMediaRef(file, { maxBytes: 4 }), /exceeds/)

  const fileUri = new URL(`file:///${file.replace(/\\/g, "/")}`)
  const fromUri = await resolveMediaRef(fileUri.href)
  assert.equal(fromUri.format, "png")

  await fs.rm(dir, { recursive: true, force: true })
})

test("HTTP 媒体可注入 fetch 实现", async () => {
  const resolved = await resolveMediaRef("https://example.com/a.png", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map([
        ["content-length", String(PNG.length)],
        ["content-type", "image/png"],
      ]),
      arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength),
    }),
  })
  assert.equal(resolved.format, "png")
  assert.equal(resolved.fileName, "a.png")
})

test("不支持的引用类型报错", async () => {
  await assert.rejects(() => resolveMediaRef(12345), TypeError)
  await assert.rejects(() => resolveMediaRef("base64://not-base64!!"), /Invalid/)
})

test("日志脱敏", () => {
  const sanitized = sanitizeMediaLogText(
    "url=https://cdn.test/c2c/download?encrypted_query_param=abc&token=secret base64://QUJD data:image/png;base64,QUJD",
  )
  assert.ok(!sanitized.includes("secret"))
  assert.ok(!sanitized.includes("QUJD"))
  assert.match(sanitized, /https:\/\/cdn\.test\/c2c\/download\?\.\.\./)
  assert.match(sanitized, /base64:\/\/\.\.\./)
  assert.match(sanitized, /data:image\/png;base64,\.\.\./)

  const inline = sanitizeMediaLogText("token=secret encrypt_query_param=abc upload_param=xyz")
  assert.match(inline, /token=\.\.\./)
  assert.match(inline, /encrypt_query_param=\.\.\./)
  assert.match(inline, /upload_param=\.\.\./)
  assert.ok(!inline.includes("secret"))
  assert.ok(!inline.includes("abc"))
  assert.ok(!inline.includes("xyz"))
})

test("引用描述不泄露内容", () => {
  assert.match(describeMediaRef("base64://QUJD"), /base64 media length=4/)
  assert.match(describeMediaRef("https://example.com/a.png?x=1"), /https URL host=example\.com/)
  assert.match(describeMediaRef(Buffer.alloc(8)), /buffer/)
})