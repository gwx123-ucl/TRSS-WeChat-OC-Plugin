import assert from "node:assert/strict"
import test from "node:test"

import { processUpdateBatch } from "../model/UpdateProcessor.js"

test("全部消息处理完成后才提交游标", async () => {
  const handled = []
  const committed = []

  const result = await processUpdateBatch(
    { msgs: [{ message_id: "1" }, { message_id: "2" }], get_updates_buf: "next" },
    {
      handleMessage: async msg => handled.push(msg.message_id),
      commitSyncBuf: async buf => committed.push(buf),
    },
  )

  assert.deepEqual(handled, ["1", "2"])
  assert.deepEqual(committed, ["next"])
  assert.deepEqual(result, { committed: true })
})

test("处理失败时不提交游标，避免丢消息", async () => {
  const committed = []
  await assert.rejects(
    () =>
      processUpdateBatch(
        { msgs: [{ message_id: "1" }, { message_id: "2" }], get_updates_buf: "next" },
        {
          handleMessage: async msg => {
            if (msg.message_id === "2") throw new Error("boom")
          },
          commitSyncBuf: async buf => committed.push(buf),
        },
      ),
    /boom/,
  )
  assert.deepEqual(committed, [])
})

test("停止标记生效后不再处理与提交", async () => {
  const handled = []
  const committed = []
  let stopped = false

  const result = await processUpdateBatch(
    { msgs: [{ message_id: "1" }, { message_id: "2" }], get_updates_buf: "next" },
    {
      isStopped: () => stopped,
      handleMessage: async msg => {
        handled.push(msg.message_id)
        stopped = true
      },
      commitSyncBuf: async buf => committed.push(buf),
    },
  )

  assert.deepEqual(handled, ["1"])
  assert.deepEqual(committed, [])
  assert.deepEqual(result, { committed: false })
})

test("响应缺少游标或消息列表时保持幂等", async () => {
  const committed = []
  const handlers = {
    handleMessage: async () => {},
    commitSyncBuf: async buf => committed.push(buf),
  }

  assert.deepEqual(await processUpdateBatch({}, handlers), { committed: false })
  assert.deepEqual(await processUpdateBatch({ msgs: [] }, handlers), { committed: false })
  assert.deepEqual(await processUpdateBatch(null, handlers), { committed: false })
  assert.deepEqual(await processUpdateBatch({ msgs: "oops" }, handlers), { committed: false })
  assert.deepEqual(committed, [])
})