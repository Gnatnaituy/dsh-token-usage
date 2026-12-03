/**
 * Durable ledger of token usage records.
 *
 * The plugin keeps its own append-only ledger instead of re-deriving statistics
 * from session logs on every request. Session logs remain the source of truth
 * and are what the ledger is built from, but they are write-optimized for
 * replay, not for "sum a month across 60 files"; a ledger that is loaded once
 * and appended to in memory keeps the sidebar tab instant while the scans keep
 * it complete.
 *
 * Three files live under the plugin's own directory in the harness home:
 *
 *   `records.jsonl`  — one JSON usage record per line, append-only.
 *   `scan-cache.json` — per-artifact marks: `{ size, mtimeMs, offset, head,
 *                       sessionId, ambient }`. The byte offset is what makes a
 *                       growing log cost "only the new frames" instead of a
 *                       whole-file re-decode.
 *
 * Nothing here reads a location the plugin does not own, and nothing is ever
 * deleted: a corrupt line is skipped on load and left on disk for inspection.
 *
 * Two invariants keep the cache safe to trust:
 *
 *   - the ledger only grows, so a cache describing *at most* the current record
 *     count is still describing the same ledger; only a shorter ledger means
 *     the cache was measured against something that no longer exists;
 *   - the first record id is written with the cache, so a ledger that was
 *     deleted and rebuilt is detected even when it happens to be longer.
 *
 * @module dsh-token-usage/store
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { createRecordIndex, isUsableRecord, recordIndexAdd } from './core.js'
import { scanArtifacts } from './artifact-scan.js'

/** Ledger/cache format marker; bumped when either shape changes. */
const CACHE_VERSION = 2

/** How long live records are buffered before one append hits the disk. */
const FLUSH_DELAY_MS = 500

/** An empty scan cache. */
function emptyCache() {
  return { version: CACHE_VERSION, records: 0, headId: '', files: {} }
}

/**
 * A usage ledger with an in-memory index over an on-disk append log.
 */
export class UsageStore {
  #dir
  #logger
  #records = []
  #index = createRecordIndex()
  #strings = new Map()
  #pending = []
  #flushTimer
  #scanPromise
  #scanWorker
  #lastScanAt = 0
  #lastScan
  #disposed = false
  #useWorker

  /**
   * @param options - plugin-owned ledger directory, the harness sessions root,
   *   a diagnostic sink, and whether the scan may run on a worker thread.
   */
  constructor(options) {
    this.#dir = options.dir
    this.#logger = options.logger
    this.#useWorker = options.worker !== false
    this.sessionsRoot = options.sessionsRoot
  }

  /** Absolute path of the append-only ledger. */
  get ledgerPath() {
    return join(this.#dir, 'records.jsonl')
  }

  /** Absolute path of the artifact scan cache. */
  get cachePath() {
    return join(this.#dir, 'scan-cache.json')
  }

  /** Number of records currently indexed. */
  get size() {
    return this.#records.length
  }

  /** True while a full or incremental scan is in flight. */
  get scanning() {
    return this.#scanPromise !== undefined
  }

  /** Epoch milliseconds of the last completed scan, or 0. */
  get lastScanAt() {
    return this.#lastScanAt
  }

  /** What the last completed scan did: artifacts walked, files read, records added. */
  get lastScan() {
    return this.#lastScan
  }

  /**
   * Load the ledger from disk.
   *
   * Loading is deliberately tolerant: a truncated final line is the expected
   * shape of a crash, and dropping it costs at most the last batch — the next
   * scan re-derives those records from the session logs anyway.
   * @returns the number of records indexed.
   */
  async load() {
    let text = ''
    try {
      text = await readFile(this.ledgerPath, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.#warn('读取用量账本失败', error)
      return 0
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (record === null || typeof record !== 'object') continue
      if (typeof record.id !== 'string' || record.id.length === 0) continue
      if (!recordIndexAdd(this.#index, record.id)) continue
      this.#records.push(this.#normalize(record))
    }
    return this.#records.length
  }

  /**
   * Index new records and schedule one disk append.
   * @param incoming - candidate records from the live stream or a scan.
   * @returns the number of records actually accepted.
   */
  add(incoming) {
    const accepted = []
    for (const record of incoming) {
      if (!isUsableRecord(record)) continue
      if (!recordIndexAdd(this.#index, record.id)) continue
      accepted.push(record)
    }
    if (accepted.length === 0) return 0
    // A loop rather than `push(...accepted)`: a forced re-scan can offer a
    // whole artifact's records at once, and a spread that large overflows the
    // argument limit.
    for (const record of accepted) this.#records.push(record)
    for (const record of accepted) this.#pending.push(record)
    this.#scheduleFlush()
    return accepted.length
  }

  /**
   * Flush buffered records to the ledger immediately.
   * @returns a promise settling when the append is durable.
   */
  async flush() {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = undefined
    }
    if (this.#pending.length === 0) return
    const batch = this.#pending
    this.#pending = []
    const body = `${batch.map((record) => JSON.stringify(record)).join('\n')}\n`
    try {
      await mkdir(this.#dir, { recursive: true })
      await appendFile(this.ledgerPath, body, 'utf8')
    } catch (error) {
      this.#warn('写入用量账本失败', error)
      // Keep the records in memory; they are re-derivable, and a later flush
      // for a newer batch must not silently drop this one.
      this.#pending = [...batch, ...this.#pending]
    }
  }

  /**
   * Re-scan the harness session logs into the ledger.
   *
   * Concurrent callers share one in-flight scan, so a page load landing during
   * the startup scan never doubles the disk work.
   * @param options - `force` re-reads artifacts whose marks still match.
   * @returns a promise settling with how many records the scan added.
   */
  async backfill(options = {}) {
    if (this.#scanPromise !== undefined) return this.#scanPromise
    this.#scanPromise = this.#scan(options.force === true)
      .catch((error) => {
        this.#warn('扫描会话日志失败', error)
        return 0
      })
      .finally(() => {
        this.#scanPromise = undefined
        this.#lastScanAt = Date.now()
      })
    return this.#scanPromise
  }

  /**
   * The records the summary is built from.
   * @returns a shallow copy of the ledger array.
   */
  snapshot() {
    return this.#records.slice()
  }

  /**
   * Records accepted after `from`, for folding only the new tail of the ledger.
   * @param from - ledger length the caller has already folded.
   * @returns a shallow copy of the records at or after that position.
   */
  recordsSince(from) {
    const start = Number.isFinite(from) && from > 0 ? Math.floor(from) : 0
    return start >= this.#records.length ? [] : this.#records.slice(start)
  }

  /**
   * Stop the flush timer, the scan worker and write what is buffered.
   * @returns a promise settling when the final append is durable.
   */
  async dispose() {
    this.#disposed = true
    if (this.#scanWorker !== undefined) {
      const worker = this.#scanWorker
      this.#scanWorker = undefined
      await worker.terminate().catch(() => undefined)
    }
    await this.flush()
  }

  /**
   * Schedule the debounced flush.
   */
  #scheduleFlush() {
    if (this.#flushTimer !== undefined) return
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined
      void this.flush()
    }, FLUSH_DELAY_MS)
    // A pending write must not keep the process alive on shutdown.
    this.#flushTimer.unref?.()
  }

  /**
   * Walk every session artifact and ingest the ones that changed.
   *
   * The walk itself runs on a worker thread; decoding a megabyte of JSONL on
   * the host thread blocks every other request for as long as it takes. A
   * worker that cannot start (or dies unexpectedly) falls back to the same
   * walk in-process, so a missing worker degrades the latency, never the data.
   * @param force - ignore the scan cache and re-read everything.
   * @returns the number of records accepted.
   */
  async #scan(force) {
    const cache = force ? emptyCache() : await this.#readCache()
    const files = { ...cache.files }
    const result = await this.#runScan(files, force)
    if (this.#disposed) return result.accepted
    // The ledger must be durable before the cache claims what was scanned:
    // a cache written ahead of an append would skip those files next boot.
    await this.flush()
    await this.#writeCache({
      version: CACHE_VERSION,
      records: this.#records.length,
      headId: this.#records[0]?.id ?? '',
      files: result.files,
    })
    this.#lastScan = {
      artifacts: result.artifacts,
      read: result.read,
      bytesRead: result.bytesRead,
      accepted: result.accepted,
      at: Date.now(),
    }
    this.#log(`扫描完成：${result.artifacts} 个会话日志，重读 ${result.read} 个，新增 ${result.accepted} 条记录`)
    return result.accepted
  }

  /**
   * Run the scan on a worker, falling back to the host thread when it fails.
   * @param files - cache entries to start from.
   * @param force - ignore those entries and re-read every artifact.
   * @returns the scan result.
   */
  async #runScan(files, force) {
    if (this.#disposed) return { files, artifacts: 0, read: 0, bytesRead: 0, accepted: 0 }
    if (!this.#useWorker) return this.#scanInProcess(files, force)
    try {
      return await this.#scanInWorker(files, force)
    } catch (error) {
      if (this.#disposed) return { files, artifacts: 0, read: 0, bytesRead: 0, accepted: 0 }
      this.#warn('会话扫描 worker 不可用，改在主线程扫描', error)
      return this.#scanInProcess(files, force)
    }
  }

  /**
   * Scan on a worker thread, streaming artifact batches back to the ledger.
   * @param files - cache entries to start from.
   * @param force - ignore those entries and re-read every artifact.
   * @returns the scan result.
   */
  async #scanInWorker(files, force) {
    if (typeof this.sessionsRoot !== 'string' || this.sessionsRoot.length === 0) {
      throw new Error('sessions root is not configured')
    }
    const worker = new Worker(new URL('./scan-worker.js', import.meta.url), {
      workerData: { sessionsRoot: this.sessionsRoot, files, force },
    })
    this.#scanWorker = worker
    let accepted = 0
    let settled = false
    try {
      return await new Promise((resolve, reject) => {
        worker.on('message', (message) => {
          if (message === null || typeof message !== 'object') return
          if (message.type === 'batch') {
            if (Array.isArray(message.records)) accepted += this.add(message.records)
            else if (message.error !== undefined) this.#warn(`跳过无法读取的会话日志 ${message.path}`, message.error)
            return
          }
          if (message.type === 'done') {
            settled = true
            resolve({
              files: message.files ?? files,
              artifacts: Number(message.artifacts) || 0,
              read: Number(message.read) || 0,
              bytesRead: Number(message.bytesRead) || 0,
              accepted,
            })
            return
          }
          if (message.type === 'failed') {
            settled = true
            reject(new Error(String(message.error)))
          }
        })
        worker.on('error', (error) => {
          if (settled) return
          settled = true
          reject(error)
        })
        worker.on('exit', (code) => {
          if (settled) return
          settled = true
          reject(new Error(`scan worker exited with code ${code}`))
        })
      })
    } finally {
      this.#scanWorker = undefined
      await worker.terminate().catch(() => undefined)
    }
  }

  /**
   * Scan on the host thread: the fallback path and the one tests use.
   * @param files - cache entries to start from.
   * @param force - ignore those entries and re-read every artifact.
   * @returns the scan result.
   */
  async #scanInProcess(files, force) {
    let accepted = 0
    const result = await scanArtifacts({
      sessionsRoot: this.sessionsRoot,
      files,
      force,
      shouldStop: () => this.#disposed,
      onBatch: (batch) => {
        if (batch.error !== undefined) {
          this.#warn(`跳过无法读取的会话日志 ${batch.path}`, batch.error)
          return
        }
        accepted += this.add(batch.records)
      },
    })
    return { ...result, accepted }
  }

  /**
   * Read the artifact scan cache, discarding it when it cannot be trusted.
   *
   * The cache is a promise that "every artifact was read up to these marks at
   * the moment the ledger had N records". It stays valid when the ledger grew,
   * because the ledger is append-only: the marks still describe a prefix of the
   * same ledger. It stops being valid when the ledger is shorter than recorded
   * (deleted or truncated) or starts with a different record (rebuilt from
   * another source), because then skipping a read on the cache's word would
   * permanently lose that artifact's records.
   * @returns the cache, or an empty one when it is unusable.
   */
  async #readCache() {
    let parsed
    try {
      parsed = JSON.parse(await readFile(this.cachePath, 'utf8'))
    } catch {
      return emptyCache()
    }
    if (parsed === null || typeof parsed !== 'object') return emptyCache()
    if (parsed.version !== CACHE_VERSION) return emptyCache()
    if (parsed.files === null || typeof parsed.files !== 'object') return emptyCache()
    const recorded = parsed.records
    if (!Number.isInteger(recorded) || recorded < 0) return emptyCache()
    if (this.#records.length < recorded) {
      this.#log('扫描缓存记录的条数多于账本，改为全量重扫')
      return emptyCache()
    }
    if (recorded > 0) {
      if (typeof parsed.headId !== 'string' || this.#records[0]?.id !== parsed.headId) {
        this.#log('扫描缓存与账本不是同一份，改为全量重扫')
        return emptyCache()
      }
    }
    return { version: CACHE_VERSION, records: recorded, headId: parsed.headId, files: parsed.files }
  }

  /**
   * Persist the artifact scan cache.
   * @param cache - marks measured against the current ledger.
   */
  async #writeCache(cache) {
    try {
      await mkdir(this.#dir, { recursive: true })
      await writeFile(this.cachePath, `${JSON.stringify(cache)}\n`, 'utf8')
    } catch (error) {
      this.#warn('写入扫描缓存失败', error)
    }
  }

  /**
   * Normalize one loaded record and intern its repeated strings.
   *
   * Every record repeats its session id and the provider/model pair; a ledger
   * with a million lines holds a million copies unless they share one string.
   * @param record - record parsed from the ledger.
   * @returns the same record, with its shared strings interned.
   */
  #normalize(record) {
    record.provider = typeof record.provider === 'string' ? this.#intern(record.provider) : ''
    record.model = typeof record.model === 'string' ? this.#intern(record.model) : ''
    if (typeof record.session === 'string') record.session = this.#intern(record.session)
    return record
  }

  /**
   * Return the canonical instance of a repeated string.
   * @param value - candidate string.
   * @returns the instance already seen, or the value after remembering it.
   */
  #intern(value) {
    const known = this.#strings.get(value)
    if (known !== undefined) return known
    this.#strings.set(value, value)
    return value
  }

  /**
   * Report a diagnostic through the host logger when one is available.
   * @param message - human-readable summary.
   * @param error - optional cause.
   */
  #warn(message, error) {
    this.#logger?.warn?.(`dsh-token-usage: ${message}`, error)
  }

  /**
   * Report progress through the host logger when one is available.
   * @param message - human-readable summary.
   */
  #log(message) {
    this.#logger?.info?.(`dsh-token-usage: ${message}`)
  }
}
