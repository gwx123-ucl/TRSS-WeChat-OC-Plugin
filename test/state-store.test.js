import assert from "node:assert/strict"
import test from "node:test"

import { WeixinStateStore } from "../model/StateStore.js"

class FakeRedis {
  constructor() {
    this.hashes = new Map()
    this.failOn = ""
  }

  _hash(key) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map())
    return this.hashes.get(key)
  }

  async hGet(key, field) {
    if (this.failOn === "hGet") throw new Error("redis down")
    return this.hashes.get(key)?.get(field)
  }

  async hSet(key, field, value) {
    if (this.failOn === "hSet") throw new Error("redis down")
    this._hash(key).set(field, value)
    return 1
  }

  async hDel(key, field) {
    this.hashes.get(key)?.delete(field)
    return 1
  }

  async del(key) {
    this.hashes.delete(key)
    return 1
  }
}

function makeStore() {
  const logs = []
  const logger = {
    error: message => logs.push(message),
  }
  return { store: new WeixinStateStore(new FakeRedis(), logger), logs }
}

test("sync_buf 按账号隔离读写", async () => {
  const { store } = makeStore()
  assert.equal(await store.getSyncBuf("bot-1"), "")

  await store.setSyncBuf("bot-1", "cursor-1")
  await store.setSyncBuf("bot-2", "cursor-2")

  assert.equal(await store.getSyncBuf("bot-1"), "cursor-1")
  assert.equal(await store.getSyncBuf("bot-2"), "cursor-2")
  assert.equal(await store.getSyncBuf(""), "")
  assert.equal(await store.setSyncBuf("bot-1", ""), false)
})

test("context_token 按用户隔离并可清理", async () => {
  const { store } = makeStore()
  await store.setContextToken("bot-1", "user-a", "token-a")
  await store.setContextToken("bot-1", "user-b", "token-b")

  assert.equal(await store.getContextToken("bot-1", "user-a"), "token-a")
  assert.equal(await store.getContextToken("bot-1", "user-b"), "token-b")
  assert.equal(await store.getContextToken("bot-1", "user-c"), "")

  await store.clearContextToken("bot-1", "user-a")
  assert.equal(await store.getContextToken("bot-1", "user-a"), "")
  assert.equal(await store.getContextToken("bot-1", "user-b"), "token-b")
})

test("清理账号状态会同时清掉游标与上下文", async () => {
  const { store } = makeStore()
  await store.setSyncBuf("bot-1", "cursor")
  await store.setContextToken("bot-1", "user-a", "token-a")

  await store.clearBotState("bot-1")
  assert.equal(await store.getSyncBuf("bot-1"), "")
  assert.equal(await store.getContextToken("bot-1", "user-a"), "")
})

test("Redis 异常时读操作降级、写操作抛错", async () => {
  const { store, logs } = makeStore()
  store.redis.failOn = "hGet"
  assert.equal(await store.getSyncBuf("bot-1"), "")
  assert.equal(logs.length, 1)

  store.redis.failOn = "hSet"
  await assert.rejects(() => store.setSyncBuf("bot-1", "cursor"), /redis down/)
})