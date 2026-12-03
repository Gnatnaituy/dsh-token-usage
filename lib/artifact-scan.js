/**
 * Incremental reader over the durable session logs.
 *
 * A session artifact is an append-only sequence of Zstandard frames, so the
 * bytes a previous scan already read can never change. Remembering where that
 * scan stopped turns "re-decode this 5 MB log" into "decode the 40 KB that
 * arrived since", which is the difference between a 110 ms stall and a 1 ms
 * one every time an active session appends a batch.
 *
 * Two things make the offset safe to trust:
 *
 *   - a frame boundary is recorded, never a byte inside a frame, so a tail read
 *     always starts with a frame magic and `scanZstdFrames` can walk it alone;
 *   - the first bytes of the file are fingerprinted, so a log that was replaced
 *     or compacted (same-or-larger size, different content) falls back to a
 *     full read instead of silently skipping its new prefix.
 *
 * Every failure degrades to reading more, never to reading less: a torn tail
 * leaves the offset on the start of the torn frame, and any structural error
 * re-reads the whole artifact.
 *
 * @module dsh-token-usage/artifact-scan
 */

import { open, readFile, readdir, stat } from 'node:fs/promises'

import { foldEvents } from './core.js'
import {
  ZSTD_MAGIC,
  collectSessionArtifacts,
  decodeBuffer,
  parseSessionLog,
  sessionIdFromPath,
  sessionIdOf,
} from './session-scan.js'

/** How many leading bytes identify one artifact across rewrites. */
const HEAD_BYTES = 32

/**
 * Fingerprint the leading bytes of an artifact.
 * @param buffer - bytes from the start of the file (any length).
 * @returns a stable base64 label of at most {@link HEAD_BYTES} bytes.
 */
export function artifactHead(buffer) {
  return buffer.subarray(0, Math.min(HEAD_BYTES, buffer.length)).toString('base64')
}

/**
 * Read an exact byte range from a file.
 *
 * `fs.readFile` has no offset, and reading the whole artifact just to skip a
 * prefix is exactly what this module exists to avoid.
 * @param path - absolute file path.
 * @param start - first byte to read.
 * @param length - how many bytes to read.
 * @returns the bytes actually available (shorter at end of file).
 */
export async function readRange(path, start, length) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return filled === length ? buffer : buffer.subarray(0, filled)
  } finally {
    await handle.close()
  }
}

/**
 * Read one artifact, starting where the previous scan stopped when possible.
 *
 * @param path - absolute artifact path.
 * @param previous - the cache entry the last scan wrote for this path, if any.
 *   Its `offset`, `head`, `sessionId` and `ambient` are what make a tail read
 *   possible; an entry without an offset simply reads the file from the start.
 * @returns the new records, the cache entry to remember, and the marks.
 * @throws when the artifact is structurally corrupt even when read from the
 *   beginning; the caller decides to skip it.
 */
export async function scanArtifact(path, previous) {
  const info = await stat(path)
  const marks = { size: info.size, mtimeMs: info.mtimeMs }

  let offset = 0
  let head
  if (
    previous !== undefined &&
    Number.isInteger(previous.offset) &&
    previous.offset > 0 &&
    previous.offset <= info.size &&
    typeof previous.head === 'string'
  ) {
    head = await readRange(path, 0, HEAD_BYTES)
    if (artifactHead(head) === previous.head) offset = previous.offset
  }

  // Touched but not grown: there is not a single new byte to read.
  if (offset > 0 && info.size === offset) {
    return {
      records: [],
      marks,
      offset,
      head: artifactHead(head),
      sessionId: previous.sessionId,
      ambient: previous.ambient,
      bytesRead: 0,
    }
  }

  let buffer = offset === 0 ? await readFile(path) : await readRange(path, offset, info.size - offset)
  // The tail must begin with a frame magic; anything else means the offset no
  // longer describes this file (a truncate-and-rewrite that kept its head).
  if (offset > 0 && (buffer.length < 4 || buffer.readUInt32LE(0) !== ZSTD_MAGIC)) {
    offset = 0
    buffer = await readFile(path)
  }

  let decoded
  try {
    decoded = decodeBuffer(buffer)
  } catch (error) {
    if (offset === 0) throw error
    // The cached boundary was wrong or the appended bytes are corrupt: only a
    // full read can tell, and reading too much is always safe.
    offset = 0
    buffer = await readFile(path)
    decoded = decodeBuffer(buffer)
  }

  const events = parseSessionLog(decoded.text)
  const carriedSessionId = offset > 0 && typeof previous?.sessionId === 'string' ? previous.sessionId : undefined
  const sessionId = carriedSessionId ?? sessionIdOf(events, sessionIdFromPath(path))
  const carriedAmbient = offset > 0 && previous?.ambient !== undefined ? previous.ambient : undefined
  const { records, ambient } = foldEvents(events, sessionId, { ambient: carriedAmbient })

  // A torn frame is re-read next time: the offset stops at its first byte, so a
  // batch that lands later is never skipped. Its already-decoded records are
  // deduplicated by identity on the next scan.
  const consumed = offset + (decoded.tornStart !== undefined ? decoded.tornStart : buffer.length)

  return {
    records,
    marks,
    offset: consumed,
    head: offset === 0 ? artifactHead(buffer) : artifactHead(head),
    sessionId,
    ambient,
    bytesRead: buffer.length,
  }
}

/**
 * Walk the artifact tree and read the ones that changed since the last scan.
 *
 * Batching is delegated to `onBatch` so the same walk can feed an in-process
 * store or post results to the host thread from a worker. A file that cannot be
 * read is reported and marked as scanned (with no offset), matching the
 * behaviour of a plain full scan: one broken artifact must not re-read the
 * whole corpus on every boot.
 *
 * @param options - sessions root, cached entries, force flag, and a batch sink.
 * @returns the new cache entries and the counts the log line reports.
 */
export async function scanArtifacts(options) {
  const { sessionsRoot, force, onBatch, shouldStop, readdir: readdirImpl = readdir } = options
  const files = { ...(options.files ?? {}) }
  const artifacts = await collectSessionArtifacts(sessionsRoot, readdirImpl)
  let read = 0
  let bytesRead = 0

  for (const path of artifacts) {
    if (shouldStop?.() === true) break
    let info
    try {
      info = await stat(path)
    } catch {
      continue
    }
    const previous = force === true ? undefined : files[path]
    if (previous !== undefined && previous.size === info.size && previous.mtimeMs === info.mtimeMs) continue
    read += 1
    let result
    try {
      result = await scanArtifact(path, previous)
    } catch (error) {
      files[path] = { size: info.size, mtimeMs: info.mtimeMs, offset: 0 }
      onBatch?.({ path, error })
      continue
    }
    files[path] = {
      size: result.marks.size,
      mtimeMs: result.marks.mtimeMs,
      offset: result.offset,
      head: result.head,
      sessionId: result.sessionId,
      ambient: result.ambient,
    }
    bytesRead += result.bytesRead
    onBatch?.({ path, records: result.records })
  }

  // A deleted session leaves a mark nobody will ever match again. Pruning is
  // skipped when the walk found nothing at all, so a transient readdir failure
  // cannot wipe every offset and force a full re-read next time.
  if (artifacts.length > 0) {
    const live = new Set(artifacts)
    for (const path of Object.keys(files)) if (!live.has(path)) delete files[path]
  }

  return { files, artifacts: artifacts.length, read, bytesRead }
}
