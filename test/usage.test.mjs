import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createUsageStore, USAGE_FILE, usageEntryFromResult } from '../lib/usage.js'

test('summarizes prompt, output and cache token usage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-usage-'))
  const file = path.join(dir, USAGE_FILE)
  const store = createUsageStore(file)
  store.record(usageEntryFromResult({
    at: 1,
    ok: true,
    provider: 'demo',
    model: 'chat',
    latencyMs: 100,
    usage: {
      inputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 50,
      totalTokens: 1050,
    },
  }))
  store.record(usageEntryFromResult({
    at: 2,
    ok: true,
    provider: 'demo',
    model: 'chat',
    latencyMs: 80,
    usage: {
      inputTokens: 300,
      cacheReadTokens: 700,
      cacheWriteTokens: 0,
      outputTokens: 30,
      totalTokens: 1030,
    },
  }))
  store.record(usageEntryFromResult({
    at: 3,
    ok: false,
    provider: 'demo',
    model: 'chat',
    latencyMs: 20,
    usage: undefined,
    errorCode: 'HTTP_ERROR',
  }))

  const summary = store.summary()
  assert.equal(summary.calls, 3)
  assert.equal(summary.successfulCalls, 2)
  assert.equal(summary.failedCalls, 1)
  assert.equal(summary.cacheReported, true)
  assert.equal(summary.cacheHitRate, 0.75)
  assert.equal(summary.totalPromptTokens, 2000)
  assert.equal(summary.totalOutputTokens, 80)
  assert.equal(summary.cacheReadTokens, 1500)
  assert.equal(summary.medianPromptTokens, 1000)
  assert.equal(summary.medianOutputTokens, 40)
  assert.equal(summary.totalTokens, 2080)

  const reloaded = createUsageStore(file).summary()
  assert.equal(reloaded.cacheHitRate, 0.75)
  assert.equal(reloaded.successfulCalls, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('reports cache hit rate as unknown when the provider does not return cache fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-usage-'))
  const store = createUsageStore(path.join(dir, USAGE_FILE))
  store.record(usageEntryFromResult({
    at: 1,
    ok: true,
    provider: 'demo',
    model: 'chat',
    latencyMs: 100,
    usage: { inputTokens: 100, outputTokens: 10 },
  }))
  const summary = store.summary()
  assert.equal(summary.cacheReported, false)
  assert.equal(summary.cacheHitRate, null)
  assert.equal(summary.totalPromptTokens, 100)
  fs.rmSync(dir, { recursive: true, force: true })
})
