/**
 * 语音出站转码工具：把任意音频转成微信语音（SILK）
 *
 * 协议依据（官方 openclaw-weixin 的 api/types.ts）：
 *   UploadMediaType.VOICE = 4
 *   MessageItemType.VOICE = 3
 *   VoiceItem = { media, encode_type, bits_per_sample, sample_rate, playtime, text }
 *   encode_type: 1=pcm 2=adpcm 3=feature 4=speex 5=amr 6=silk 7=mp3 8=ogg-speex
 *
 * 依赖策略：silk-wasm 为可选依赖（optionalDependencies），缺失时返回 { ok:false, reason }，
 * 调用方据此回退为“文件发送”，不会让插件整体加载失败。
 */

import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export const SILK_ENCODE_TYPE = 6
export const DEFAULT_VOICE_SAMPLE_RATE = 24000
const SUPPORTED_SAMPLE_RATES = new Set([8000, 12000, 16000, 24000, 32000, 44100, 48000])

let silkModulePromise = null

async function loadSilk() {
  if (!silkModulePromise) {
    silkModulePromise = import("silk-wasm").catch(error => {
      silkModulePromise = null
      throw error
    })
  }
  return silkModulePromise
}

function normalizeSampleRate(value) {
  const parsed = Number.parseInt(value, 10)
  if (Number.isFinite(parsed) && SUPPORTED_SAMPLE_RATES.has(parsed)) return parsed
  return DEFAULT_VOICE_SAMPLE_RATE
}

/** 微信 / QQ SILK v3 文件头：0x02 '#!SILK_V3' 或直接 '#!SILK_V3' */
export function isSilkBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 9) return false
  const head = buffer.subarray(0, 10).toString("latin1")
  return head.startsWith("\u0002#!SILK_V3") || head.startsWith("#!SILK_V3")
}

export function isWavBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false
  return buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WAVE"
}

/** 解析 WAV 头，用于判断能否直接交给 silk-wasm 编码（要求单声道 16bit） */
export function parseWavInfo(buffer) {
  if (!isWavBuffer(buffer)) return null

  let offset = 12
  let fmt = null
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.subarray(offset, offset + 4).toString("latin1")
    const chunkSize = buffer.readUInt32LE(offset + 4)
    const body = offset + 8

    if (chunkId === "fmt " && body + 16 <= buffer.length) {
      fmt = {
        formatCode: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      }
    } else if (chunkId === "data") {
      return {
        ...(fmt || {}),
        dataOffset: body,
        dataLength: Math.max(0, Math.min(chunkSize, buffer.length - body)),
      }
    }

    offset = body + chunkSize + (chunkSize % 2)
  }

  return fmt ? { ...fmt, dataOffset: -1, dataLength: 0 } : null
}

function runProcess(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    const stdout = []
    const stderr = []
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      reject(new Error(`进程超时 (${timeoutMs}ms): ${command}`))
    }, Math.max(Number(timeoutMs) || 30000, 1000))

    child.stdout?.on("data", chunk => stdout.push(chunk))
    child.stderr?.on("data", chunk => stderr.push(chunk))
    child.on("error", error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
    })
  })
}

/** 用 ffmpeg 把任意音频转成 单声道 pcm_s16le */
export async function ffmpegToPcm(buffer, options = {}) {
  const { ffmpegPath = "ffmpeg", sampleRate = DEFAULT_VOICE_SAMPLE_RATE, timeoutMs = 30000 } = options
  const rate = normalizeSampleRate(sampleRate)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wechat-oc-voice-"))
  const inputPath = path.join(tmpDir, `in-${crypto.randomUUID()}`)

  try {
    await fs.writeFile(inputPath, buffer)
    const { code, stdout, stderr } = await runProcess(
      ffmpegPath,
      ["-hide_banner", "-loglevel", "error", "-y", "-i", inputPath, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1"],
      timeoutMs,
    )
    if (code !== 0 || !stdout.length) {
      return { ok: false, reason: `ffmpeg 转码失败(code=${code}): ${stderr.toString("utf8").slice(0, 200)}` }
    }
    return { ok: true, pcm: stdout }
  } catch (error) {
    return { ok: false, reason: `ffmpeg 不可用: ${error.message}` }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 把音频转成微信语音（SILK）
 * @returns {Promise<{ok:true, silk:Buffer, duration:number, sampleRate:number, source:string}|{ok:false, reason:string}>}
 */
export async function encodeToSilk(buffer, options = {}) {
  const sampleRate = normalizeSampleRate(options.sampleRate)
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: "空音频数据" }
  }

  // 1) 已经是 SILK：直接复用，不依赖编码器
  if (isSilkBuffer(buffer)) {
    let duration = 0
    try {
      const silk = await loadSilk()
      duration = Number(silk.getDuration?.(buffer)) || 0
    } catch {
      duration = 0
    }
    return { ok: true, silk: buffer, duration, sampleRate, source: "silk" }
  }

  let silk
  try {
    silk = await loadSilk()
  } catch (error) {
    return { ok: false, reason: `silk-wasm 不可用（请 pnpm install 后重试）: ${error.message}` }
  }

  // 2) 单声道 16bit WAV：silk-wasm 可直接编码
  const wav = parseWavInfo(buffer)
  if (wav && wav.channels === 1 && wav.bitsPerSample === 16 && wav.dataOffset >= 0) {
    try {
      const encoded = await silk.encode(buffer, 0)
      return {
        ok: true,
        silk: Buffer.from(encoded.data),
        duration: Number(encoded.duration) || 0,
        sampleRate: wav.sampleRate || sampleRate,
        source: "wav",
      }
    } catch (error) {
      return { ok: false, reason: `WAV 编码失败: ${error.message}` }
    }
  }

  // 3) 其它格式（mp3 / amr / ogg / 多声道 WAV ...）：先 ffmpeg 转 pcm_s16le 再编码
  if (options.allowFfmpeg === false) {
    return { ok: false, reason: "需要 ffmpeg 转码，但已禁用" }
  }

  const pcm = await ffmpegToPcm(buffer, {
    ffmpegPath: options.ffmpegPath,
    sampleRate,
    timeoutMs: options.timeoutMs,
  })
  if (!pcm.ok) return pcm

  try {
    const encoded = await silk.encode(pcm.pcm, sampleRate)
    return {
      ok: true,
      silk: Buffer.from(encoded.data),
      duration: Number(encoded.duration) || 0,
      sampleRate,
      source: "ffmpeg",
    }
  } catch (error) {
    return { ok: false, reason: `PCM 编码失败: ${error.message}` }
  }
}