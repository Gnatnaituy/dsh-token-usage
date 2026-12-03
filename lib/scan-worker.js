/**
 * Worker half of the session-log scan.
 *
 * Decoding Zstandard frames and parsing ~1 GB of JSONL is CPU-bound and
 * synchronous; run on the host thread it stalls every other request in bursts
 * of up to a hundred milliseconds. This worker owns that work and streams the
 * records back one artifact at a time, so the host only merges small batches.
 *
 * The protocol is deliberately tiny: `batch` per artifact, then `done` with the
 * cache entries, or `failed` when the walk itself broke (a single unreadable
 * artifact is a `batch` carrying an `error`, not a failure).
 *
 * @module dsh-token-usage/scan-worker
 */

import { parentPort, workerData } from 'node:worker_threads'

import { scanArtifacts } from './artifact-scan.js'

const { sessionsRoot, files, force } = workerData ?? {}

try {
  const result = await scanArtifacts({
    sessionsRoot,
    files,
    force: force === true,
    onBatch: (batch) => {
      parentPort?.postMessage({
        type: 'batch',
        path: batch.path,
        records: batch.records,
        error: batch.error === undefined ? undefined : String(batch.error?.message ?? batch.error),
      })
    },
  })
  parentPort?.postMessage({
    type: 'done',
    files: result.files,
    artifacts: result.artifacts,
    read: result.read,
    bytesRead: result.bytesRead,
  })
} catch (error) {
  parentPort?.postMessage({ type: 'failed', error: String(error?.stack ?? error) })
}
