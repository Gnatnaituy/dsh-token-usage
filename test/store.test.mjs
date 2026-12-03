/**
 * Tests for the ledger store: cache validity, byte-offset increments, the
 * worker path and the failure modes that must never blank a history.
 *
 * Every case drives the real filesystem in a temporary directory with the same
 * frame layout the harness writes, so the scan path under test is the one that
 * runs on a user's machine — only without a harness.
 */

import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { after, test } from 'node:test'

import { UsageStore } from '../lib/store.js'

/** Compress one JSONL batch the way the persistence backend does. */
function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
}

/** One billable `assistant/message` line. */
function message(seq, usage, extra = {}) {
  return JSON.stringify({
    type: 'assistant/message',
    seq,
    time: extra.time ?? seq,
    data: {
      message: { role: 'assistant', source: { kind: 'model', provider: extra.provider ?? 'deepseek-account', model: extra.model ?? 'deepseek-flash' } },
      usage,
    },
  })
}

/** Every temporary tree this file created, removed when the file is done. */
const temporary = []

after(async () => {
  await Promise.all(temporary.map((base) => rm(base, { recursive: true, force: true })))
})

/** A ledger directory and an artifact tree beside it. */
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-token-usage-'))
  temporary.push(base)
  const dir = join(base, 'ledger')
  const sessionsRoot = join(base, 'sessions')
  await mkdir(dir, { recursive: true })
  await mkdir(sessionsRoot, { recursive: true })
  return { base, dir, sessionsRoot }
}

/** Write one session artifact: a header event, then the given JSONL lines. */
async function writeSession(sessionsRoot, project, id, lines) {
  const artifact = join(sessionsRoot, project, id, 'session.v4.jsonl.zstd')
  await mkdir(dirname(artifact), { recursive: true })
  const text = [JSON.stringify({ type: 'session', version: 4, id, cwd: '/tmp', createdAt: 1 }), ...lines].join('\n')
  await writeFile(artifact, frame(`${text}\n`))
  return artifact
}

/** A store plus a logger that records what the plugin said. */
function openStore(dir, sessionsRoot, options = {}) {
  const logger = {
    infos: [],
    warnings: [],
    info(message) {
      this.infos.push(message)
    },
    warn(message, error) {
      this.warnings.push([message, error])
    },
  }
  const store = new UsageStore({ dir, sessionsRoot, logger, worker: false, ...options })
  return { store, logger }
}

/** The cache as written to disk. */
async function readCache(dir) {
  return JSON.parse(await readFile(join(dir, 'scan-cache.json'), 'utf8'))
}

test('a completed scan is reused after a restart instead of re-read', async () => {
  const { dir, sessionsRoot } = await fixture()
  const first = await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])
  const second = await writeSession(sessionsRoot, '--b--', 'session-b', [message(1, { inputTokens: 5, outputTokens: 5 })])
  const total = (await stat(first)).size + (await stat(second)).size

  const { store: one } = openStore(dir, sessionsRoot)
  assert.equal(await one.load(), 0)
  assert.equal(await one.backfill(), 2)
  assert.equal(one.lastScan.read, 2)
  assert.equal(one.lastScan.bytesRead, total)
  await one.dispose()

  const { store: two, logger } = openStore(dir, sessionsRoot)
  assert.equal(await two.load(), 2)
  assert.equal(await two.backfill(), 0)
  assert.equal(two.lastScan.read, 0)
  assert.equal(two.lastScan.bytesRead, 0)
  assert.doesNotMatch(logger.infos.join('\n'), /全量重扫/)
  await two.dispose()
})

test('the cache survives records the live stream appended after the scan', async () => {
  // The regression this pins: a scan writes the cache with N records, then any
  // live message makes the ledger N+1 — a cache that demands equality is then
  // discarded on every boot and the whole corpus is re-read for nothing.
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  assert.equal(await one.backfill(), 1)
  one.add([
    {
      id: 'session-live:1',
      t: Date.now(),
      session: 'session-live',
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
  ])
  await one.dispose() // flush writes the record the cache does not know about

  const { store: two, logger } = openStore(dir, sessionsRoot)
  assert.equal(await two.load(), 2)
  assert.equal(await two.backfill(), 0)
  assert.equal(two.lastScan.read, 0)
  assert.doesNotMatch(logger.infos.join('\n'), /全量重扫/)
  await two.dispose()
})

test('a ledger that lost records invalidates the cache', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  await one.backfill()
  await one.dispose()

  await writeFile(join(dir, 'records.jsonl'), '') // crash, manual cleanup, anything
  const { store: two, logger } = openStore(dir, sessionsRoot)
  assert.equal(await two.load(), 0)
  assert.equal(await two.backfill(), 1)
  assert.equal(two.lastScan.read, 1)
  assert.equal(two.size, 1)
  assert.match(logger.infos.join('\n'), /全量重扫/)
  await two.dispose()
})

test('a different ledger of the same length still invalidates the cache', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  await one.backfill()
  await one.dispose()

  // Same number of records, but a different first record: the marks no longer
  // describe this ledger, so skipping the read would lose the artifact.
  const foreign = {
    id: 'session-other:99',
    t: 1,
    session: 'session-other',
    provider: 'p',
    model: 'm',
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  }
  await writeFile(join(dir, 'records.jsonl'), `${JSON.stringify(foreign)}\n`)

  const { store: two } = openStore(dir, sessionsRoot)
  assert.equal(await two.load(), 1)
  await two.backfill()
  assert.equal(two.lastScan.read, 1)
  assert.equal(two.size, 2)
  await two.dispose()
})

test('a growing artifact is read from its byte offset, not from the start', async () => {
  const { dir, sessionsRoot } = await fixture()
  const artifact = await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  await one.backfill()
  await one.dispose()

  const appended = frame(`${message(2, { inputTokens: 7, outputTokens: 1 })}\n`)
  await appendFile(artifact, appended)

  const { store: two } = openStore(dir, sessionsRoot)
  assert.equal(await two.load(), 1)
  assert.equal(await two.backfill(), 1)
  assert.equal(two.lastScan.read, 1)
  assert.equal(two.lastScan.bytesRead, appended.length)
  assert.equal(two.size, 2)
  const cache = await readCache(dir)
  assert.equal(cache.files[artifact].offset, (await stat(artifact)).size)
  await two.dispose()
})

test('a torn tail keeps the offset on the torn frame and lands once it completes', async () => {
  const { dir, sessionsRoot } = await fixture()
  const artifact = await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  await one.backfill()
  const scanned = (await stat(artifact)).size
  await one.dispose()

  const tail = frame(`${message(2, { inputTokens: 7, outputTokens: 1 })}\n`)
  await appendFile(artifact, tail.subarray(0, tail.length - 5))
  const { store: torn } = openStore(dir, sessionsRoot)
  await torn.load()
  await torn.backfill()
  assert.equal((await readCache(dir)).files[artifact].offset, scanned)
  await torn.dispose()

  await appendFile(artifact, tail.subarray(tail.length - 5))
  const { store: done } = openStore(dir, sessionsRoot)
  await done.load()
  await done.backfill()
  assert.equal(done.size, 2)
  assert.equal((await readCache(dir)).files[artifact].offset, scanned + tail.length)
  await done.dispose()
})

test('an unreadable artifact is skipped, warned about and does not re-read the corpus', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])
  const broken = join(sessionsRoot, '--bad--', 'session-bad', 'session.v4.jsonl.zstd')
  await mkdir(dirname(broken), { recursive: true })
  // A frame magic followed by a reserved header bit: structurally corrupt.
  await writeFile(broken, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x18, 0, 0, 0, 0]))

  const { store, logger } = openStore(dir, sessionsRoot)
  await store.load()
  await store.backfill()
  assert.equal(store.size, 1)
  assert.equal(store.lastScan.read, 2)
  assert.ok(logger.warnings.some(([text]) => text.includes('跳过无法读取')))
  assert.equal((await readCache(dir)).files[broken].offset, 0)
  await store.dispose()

  const { store: again } = openStore(dir, sessionsRoot)
  await again.load()
  await again.backfill()
  assert.equal(again.lastScan.read, 0)
  await again.dispose()
})

test('a deleted artifact is pruned from the cache', async () => {
  const { dir, sessionsRoot } = await fixture()
  const kept = await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])
  const removed = await writeSession(sessionsRoot, '--b--', 'session-b', [message(1, { inputTokens: 5, outputTokens: 5 })])

  const { store: one } = openStore(dir, sessionsRoot)
  await one.load()
  await one.backfill()
  await one.dispose()

  await unlink(removed)
  const { store: two } = openStore(dir, sessionsRoot)
  await two.load()
  await two.backfill()
  assert.equal(two.lastScan.read, 0)
  assert.deepEqual(Object.keys((await readCache(dir)).files), [kept])
  await two.dispose()
})

test('a forced rescan re-reads every artifact but does not duplicate records', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store } = openStore(dir, sessionsRoot)
  await store.load()
  await store.backfill()
  assert.equal(await store.backfill({ force: true }), 0)
  assert.equal(store.lastScan.read, 1)
  assert.equal(store.size, 1)
  await store.dispose()
})

test('the scan runs on a worker thread when one is available', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])
  await writeSession(sessionsRoot, '--b--', 'session-b', [message(1, { inputTokens: 5, outputTokens: 5 })])

  const { store, logger } = openStore(dir, sessionsRoot, { worker: true })
  assert.equal(await store.load(), 0)
  assert.equal(await store.backfill(), 2)
  assert.equal(store.lastScan.read, 2)
  assert.equal(store.size, 2)
  assert.doesNotMatch(logger.warnings.join('\n'), /worker/)
  await store.dispose()
})

test('duplicate identities are rejected by the record index', async () => {
  const { dir, sessionsRoot } = await fixture()
  await writeSession(sessionsRoot, '--a--', 'session-a', [message(1, { inputTokens: 10, outputTokens: 2 })])

  const { store } = openStore(dir, sessionsRoot)
  await store.load()
  await store.backfill()
  const duplicate = {
    id: 'session-a:1',
    t: 2,
    session: 'session-a',
    provider: 'p',
    model: 'm',
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  }
  assert.equal(store.add([duplicate]), 0)
  assert.equal(store.size, 1)
  await store.dispose()
})
