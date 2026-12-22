import assert from "node:assert/strict"
import test from "node:test"

import {
  DEFAULT_VOICE_SAMPLE_RATE,
  SILK_ENCODE_TYPE,
  encodeToSilk,
  isSilkBuffer,
  isWavBuffer,
  parseWavInfo,
} from "../model/Voice.js"

function buildWav({ sampleRate = 24000, channels = 1, bits = 16, seconds = 1 } = {}) {
  const frames = sampleRate * seconds
  const blockAlign = channels * (bits / 8)
  const dataBytes = frames * blockAlign
  const buffer = Buffer.alloc(44 + dataBytes)

  buffer.write("RIFF", 0)
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write("WAVE", 8)
  buffer.write("fmt ", 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * blockAlign, 28)
  buffer.writeUInt16LE(blockAlign, 32)
  buffer.writeUInt16LE(bits, 34)
  buffer.write("data", 36)
  buffer.writeUInt32LE(dataBytes, 40)

  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000)
    for (let channel = 0; channel < channels; channel++) {
      buffer.writeInt16LE(sample, 44 + i * blockAlign + channel * (bits / 8))
    }
  }
  return buffer
}

const FAKE_SILK = Buffer.concat([Buffer.from([0x02]), Buffer.from("#!SILK_V3"), Buffer.alloc(64, 7)])

test("协议常量与默认采样率", () => {
  assert.equal(SILK_ENCODE_TYPE, 6, "encode_type 6 = silk")
  assert.equal(DEFAULT_VOICE_SAMPLE_RATE, 24000)
})

test("SILK / WAV 魔数识别", () => {
  assert.equal(isSilkBuffer(FAKE_SILK), true)
  assert.equal(isSilkBuffer(Buffer.from("#!SILK_V3" + "x".repeat(32))), true)
  assert.equal(isSilkBuffer(Buffer.from("ID3-mp3")), false)
  assert.equal(isSilkBuffer(Buffer.alloc(0)), false)

  assert.equal(isWavBuffer(buildWav()), true)
  assert.equal(isWavBuffer(FAKE_SILK), false)
})

test("WAV 头解析", () => {
  const info = parseWavInfo(buildWav({ sampleRate: 16000, channels: 2 }))
  assert.equal(info.channels, 2)
  assert.equal(info.sampleRate, 16000)
  assert.equal(info.bitsPerSample, 16)
  assert.equal(info.dataOffset, 44)
  assert.equal(info.dataLength, 16000 * 2 * 2)

  assert.equal(parseWavInfo(FAKE_SILK), null)
})

test("空音频返回失败原因", async () => {
  const result = await encodeToSilk(Buffer.alloc(0))
  assert.equal(result.ok, false)
  assert.match(result.reason, /空音频/)
})

test("已是 SILK 时直接复用（无需编码器）", async () => {
  const result = await encodeToSilk(FAKE_SILK, { sampleRate: 12345 })
  assert.equal(result.ok, true)
  assert.equal(result.source, "silk")
  assert.equal(result.silk, FAKE_SILK)
  assert.equal(result.sampleRate, DEFAULT_VOICE_SAMPLE_RATE, "非法采样率应回落到默认值")
})

async function hasSilkWasm() {
  try {
    await import("silk-wasm")
    return true
  } catch {
    return false
  }
}

test("禁用 ffmpeg 时非 SILK/WAV 返回失败（需要 silk-wasm）", async t => {
  if (!(await hasSilkWasm())) {
    t.skip("silk-wasm 未安装，跳过")
    return
  }
  const result = await encodeToSilk(Buffer.from("ID3-not-audio"), { allowFfmpeg: false })
  assert.equal(result.ok, false)
  assert.match(result.reason, /ffmpeg/)
})

test("ffmpeg 不可用时返回失败原因而不是抛错（需要 silk-wasm）", async t => {
  if (!(await hasSilkWasm())) {
    t.skip("silk-wasm 未安装，跳过")
    return
  }
  const result = await encodeToSilk(buildWav({ channels: 2 }), {
    ffmpegPath: "definitely-not-a-real-ffmpeg-binary",
    timeoutMs: 5000,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /ffmpeg/)
})

test("单声道 16bit WAV 编码为 SILK（需要 silk-wasm）", async t => {
  if (!(await hasSilkWasm())) {
    t.skip("silk-wasm 未安装，跳过")
    return
  }

  const wav = buildWav({ seconds: 1 })
  const result = await encodeToSilk(wav)
  assert.equal(result.ok, true)
  assert.equal(result.source, "wav")
  assert.equal(isSilkBuffer(result.silk), true)
  assert.ok(result.duration > 0, "应返回语音时长")
  assert.equal(result.sampleRate, 24000)
})

test("缺少 silk-wasm 时给出可读原因而不是抛错", async t => {
  if (await hasSilkWasm()) {
    t.skip("已安装 silk-wasm，跳过缺失依赖分支")
    return
  }
  const result = await encodeToSilk(buildWav())
  assert.equal(result.ok, false)
  assert.match(result.reason, /silk-wasm/)
})