/**
 * Pure core of dsh-token-usage: no filesystem, no Cordis, no clock of its own.
 *
 * Everything here is a plain function over plain data so the aggregation can be
 * unit-tested in isolation and shared verbatim between the host half (which
 * serves it) and the tests. Nothing in this module throws on malformed input:
 * a usage record that cannot be read is dropped, because one bad line must
 * never blank the whole statistics page.
 *
 * @module dsh-token-usage/core
 */

/** Token counters every window and every row carries, in display order. */
export const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']

/** The usage keys a provider may report, mapped onto our counter names. */
const USAGE_KEYS = {
  inputTokens: 'input',
  outputTokens: 'output',
  cacheReadTokens: 'cacheRead',
  cacheWriteTokens: 'cacheWrite',
  reasoningTokens: 'reasoning',
}

/**
 * Pad a number to two digits.
 * @param value - non-negative integer below 100.
 * @returns the zero-padded decimal string.
 */
function pad2(value) {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * Local-calendar day key of one instant, in the host's own time zone.
 *
 * The plugin aggregates where the harness runs, not where the browser is: the
 * session logs already carry absolute instants and a single local calendar is
 * the only reading that can be consistent across a whole deployment.
 * @param time - epoch milliseconds.
 * @returns `YYYY-MM-DD` in local time, or `''` for a non-finite instant.
 */
export function dayKey(time) {
  if (!Number.isFinite(time)) return ''
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * A zeroed token counter.
 * @returns every field at zero.
 */
export function emptyWindow() {
  const window = { total: 0, requests: 0 }
  for (const field of TOKEN_FIELDS) window[field] = 0
  return window
}

/**
 * Add one record's counters into a window.
 * @param window - accumulator, mutated in place.
 * @param record - usage record or any object with the counters.
 */
export function addInto(window, record) {
  for (const field of TOKEN_FIELDS) window[field] += number(record[field])
  window.requests += 1
  window.total = window.input + window.output + window.cacheRead + window.cacheWrite + window.reasoning
}

/**
 * Coerce one counter to a usable number.
 * @param value - raw counter from a log line or a request.
 * @returns a finite, non-negative integer.
 */
function number(value) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0
}

/**
 * Read the provider-reported usage of one `assistant/message` event.
 *
 * A step whose provider reported nothing is not a billable record: the harness
 * only persists usage when the provider sent it, so an absent block means
 * "unknown", never "zero". Counting it as zero would inflate the request count
 * of every model that streams without usage.
 * @param event - a session event.
 * @returns the normalized counters, or undefined when the event carries none.
 */
export function usageOf(event) {
  const usage = event?.data?.usage
  if (usage === null || typeof usage !== 'object') return undefined
  const record = { provider: '', model: '' }
  let seen = false
  for (const [key, field] of Object.entries(USAGE_KEYS)) {
    const value = number(usage[key])
    record[field] = value
    if (value > 0) seen = true
  }
  if (!seen && number(usage.totalTokens) === 0) return undefined
  return record
}

/**
 * Provider and model an assistant message was produced by.
 *
 * `message.source` is the authoritative per-message attribution (it survives a
 * mid-session model switch); the ambient `request/header` only supplies the
 * fallback for messages persisted without a source.
 * @param event - a session event.
 * @param ambient - the latest `{ provider, model }` seen in the log.
 * @returns the attribution, with empty strings when nothing is known.
 */
function attributionOf(event, ambient) {
  const source = event?.data?.message?.source
  const provider = typeof source?.provider === 'string' && source.provider.length > 0 ? source.provider : ambient.provider
  const model = typeof source?.model === 'string' && source.model.length > 0 ? source.model : ambient.model
  return { provider, model }
}

/**
 * Fold one session log (or one live event stream) into usage records.
 *
 * The fold tracks the ambient request header because older logs predate
 * per-message attribution, and it keeps one record per `assistant/message`
 * that reported usage. `assistant/attempt` and `llm/retry-started` are
 * deliberately ignored: in this harness they carry no usage, and counting them
 * alongside the message they precede would double-count a retried step.
 *
 * The final ambient pair is returned as well, because an incremental reader
 * that starts mid-file has no header of its own and must carry the pair over
 * from the previous scan.
 *
 * @param events - session events in log order.
 * @param sessionId - owning session identity, stamped onto every record.
 * @param options - `ambient` pair carried over from an earlier read of the file.
 * @returns the usage records in log order, plus the ambient pair at the end.
 */
export function foldEvents(events, sessionId, options = {}) {
  const records = []
  const ambient = {
    provider: typeof options.ambient?.provider === 'string' ? options.ambient.provider : '',
    model: typeof options.ambient?.model === 'string' ? options.ambient.model : '',
  }
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (typeof config?.provider === 'string' && config.provider.length > 0) ambient.provider = config.provider
      if (typeof config?.model === 'string' && config.model.length > 0) ambient.model = config.model
      continue
    }
    if (event.type === 'assistant/message') {
      const usage = usageOf(event)
      if (usage === undefined) continue
      const { provider, model } = attributionOf(event, ambient)
      records.push({
        id: `${sessionId}:${number(event.seq)}`,
        t: number(event.time),
        session: sessionId,
        provider,
        model,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        reasoning: usage.reasoning,
      })
    }
  }
  return { records, ambient }
}

/**
 * Fold one session log into usage records, without the trailing ambient pair.
 * @param events - session events in log order.
 * @param sessionId - owning session identity, stamped onto every record.
 * @returns usage records in log order.
 */
export function recordsFromEvents(events, sessionId) {
  return foldEvents(events, sessionId).records
}

/**
 * Record one live `session/event` observation.
 *
 * The live path shares {@link recordsFromEvents} semantics; it simply carries no
 * ambient header, because the message itself is attributed in every format
 * version that streams into a running harness.
 * @param sessionId - owning session identity.
 * @param event - the appended session event.
 * @returns one record, or undefined when the event is not billable.
 */
export function recordFromEvent(sessionId, event) {
  if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') return undefined
  return recordsFromEvents([event], sessionId)[0]
}

/**
 * Reject a record that cannot be aggregated.
 * @param record - candidate record.
 * @returns true when the record carries an id and a finite instant.
 */
export function isUsableRecord(record) {
  return record !== null && typeof record === 'object' && typeof record.id === 'string' && record.id.length > 0 && Number.isFinite(record.t)
}

/**
 * Merge records into a ledger, skipping identities already present.
 *
 * Identity is `sessionId:seq`, so a re-scan of a growing session log re-offers
 * every earlier record of that file and only the new tail is accepted. The
 * function never mutates its inputs and reports what it accepted, which is what
 * lets the store decide whether the on-disk ledger needs another append.
 *
 * @param ledger - existing records, in any order.
 * @param incoming - candidate records.
 * @param seen - optional identity set already in `ledger` (built when omitted).
 * @returns the accepted records and the updated identity set.
 */
export function mergeRecords(ledger, incoming, seen) {
  const known = seen ?? new Set()
  if (seen === undefined) for (const record of ledger) if (isUsableRecord(record)) known.add(record.id)
  const accepted = []
  for (const record of incoming) {
    if (!isUsableRecord(record)) continue
    if (known.has(record.id)) continue
    known.add(record.id)
    accepted.push(record)
  }
  return { accepted, seen: known }
}

/**
 * Parse the `sessionId:seq` identity of a record id.
 *
 * Sequence numbers are the reason this exists: a ledger of a million records
 * can hold a million numeric seqs for the cost of a few megabytes, while the
 * same ids as strings cost an order of magnitude more. Ids that do not end in
 * an integer (a hand-written or future shape) fall back to a string set, so
 * deduplication stays correct no matter what the id looks like.
 * @param id - record identity.
 * @returns the parsed identity, `undefined` when the id is unusable.
 */
function identityOf(id) {
  if (typeof id !== 'string' || id.length === 0) return undefined
  const at = id.lastIndexOf(':')
  if (at <= 0 || at === id.length - 1) return { loose: id }
  const seq = Number(id.slice(at + 1))
  if (!Number.isInteger(seq) || seq < 0) return { loose: id }
  return { session: id.slice(0, at), seq }
}

/**
 * Create the deduplication index a ledger keeps in memory.
 *
 * One numeric set per session (rather than one string set for the whole
 * ledger) is what keeps a large history affordable: at a million records the
 * numeric form is several times smaller and does not allocate per lookup.
 * @returns an empty index.
 */
export function createRecordIndex() {
  return { sessions: new Map(), loose: new Set() }
}

/**
 * Test whether an id is already indexed.
 * @param index - index from {@link createRecordIndex}.
 * @param id - record identity.
 * @returns true when the ledger already knows this identity.
 */
export function recordIndexHas(index, id) {
  const identity = identityOf(id)
  if (identity === undefined) return true
  if (identity.loose !== undefined) return index.loose.has(identity.loose)
  const seqs = index.sessions.get(identity.session)
  return seqs !== undefined && seqs.has(identity.seq)
}

/**
 * Remember an id, reporting whether it was new.
 * @param index - index from {@link createRecordIndex}.
 * @param id - record identity.
 * @returns true when the id had not been seen before.
 */
export function recordIndexAdd(index, id) {
  const identity = identityOf(id)
  if (identity === undefined) return false
  if (identity.loose !== undefined) {
    if (index.loose.has(identity.loose)) return false
    index.loose.add(identity.loose)
    return true
  }
  let seqs = index.sessions.get(identity.session)
  if (seqs === undefined) {
    seqs = new Set()
    index.sessions.set(identity.session, seqs)
  }
  if (seqs.has(identity.seq)) return false
  seqs.add(identity.seq)
  return true
}

/**
 * Every day from `from` to `to` inclusive, as local day keys.
 * @param from - start day key `YYYY-MM-DD`.
 * @param to - end day key `YYYY-MM-DD`.
 * @returns the inclusive day keys; empty when either bound is malformed.
 */
export function dayRange(from, to) {
  const start = parseDayKey(from)
  const end = parseDayKey(to)
  if (start === undefined || end === undefined || end < start) return []
  const days = []
  for (let cursor = start; cursor <= end; cursor += 86_400_000) days.push(keyOfEpoch(cursor))
  return days
}

/**
 * Parse a local day key into the epoch of its UTC midnight.
 *
 * Day arithmetic runs on UTC midnights so a DST transition can never produce a
 * duplicated or skipped calendar column, while the keys themselves stay local.
 * @param key - `YYYY-MM-DD`.
 * @returns epoch milliseconds, or undefined when the key is malformed.
 */
function parseDayKey(key) {
  if (typeof key !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (match === null) return undefined
  const epoch = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(epoch) ? undefined : epoch
}

/**
 * Render the UTC-midnight epoch of a local day back into a day key.
 * @param epoch - epoch milliseconds at UTC midnight.
 * @returns `YYYY-MM-DD`.
 */
function keyOfEpoch(epoch) {
  const date = new Date(epoch)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/**
 * Shift a day key by a whole number of days.
 * @param key - `YYYY-MM-DD`.
 * @param delta - day offset, negative for the past.
 * @returns the shifted key, or `''` when `key` is malformed.
 */
export function shiftDay(key, delta) {
  const epoch = parseDayKey(key)
  if (epoch === undefined) return ''
  return keyOfEpoch(epoch + delta * 86_400_000)
}

/**
 * Human-facing default for an id we have no display name for.
 *
 * The provider directory is the only authority on display names; this is the
 * fallback for a route that has since been removed from the deployment, and it
 * never invents a language the page has not chosen.
 * @param id - provider id from a session log or the LLM directory.
 * @returns a title-cased label, or `''` when there is nothing to title-case.
 */
export function prettifyId(id) {
  const text = typeof id === 'string' ? id : ''
  if (text.length === 0) return ''
  return text
    .split(/[-_/\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Window ids every summary exposes, in display order. */
export const WINDOWS = [
  { id: 'today', days: 1 },
  { id: 'd7', days: 7 },
  { id: 'd30', days: 30 },
  { id: 'all', days: Number.POSITIVE_INFINITY },
]

/**
 * Start an empty aggregate for one clock and one calendar length.
 *
 * The aggregate is the folding state behind {@link buildSummary}: keeping it
 * alive between requests is what makes a live-updating page cheap, because a
 * new record folds into every window at once instead of rebuilding all of them.
 *
 * @param options - `now` (epoch ms, defaults to the current clock) and the
 *   `calendarDays` floor for how much history the heatmap shows.
 * @returns a mutable aggregate.
 */
export function createAggregate(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const calendarDays = Number.isFinite(options.calendarDays) ? options.calendarDays : 371
  const today = dayKey(now)
  const calendarStart = shiftDay(today, -(calendarDays - 1))

  /** Day offset (0 = today) for every day a window cares about. */
  const offsets = new Map()
  for (let offset = 0; offset < 30; offset += 1) offsets.set(shiftDay(today, -offset), offset)

  return {
    now,
    calendarDays,
    today,
    calendarStart,
    offsets,
    timeZone: resolvedTimeZone(),
    totals: { today: emptyWindow(), d7: emptyWindow(), d30: emptyWindow(), all: emptyWindow() },
    calendar: new Map(),
    providers: new Map(),
    firstDay: '',
  }
}

/**
 * Fold one record into every window, the calendar and the provider tree.
 *
 * A record belongs to a window exactly when its day falls inside it; one guard
 * list drives the three levels so they cannot drift apart. A record outside the
 * calendar range still counts in the all-time window, which is why the calendar
 * membership and the window membership are decided separately.
 *
 * @param aggregate - aggregate from {@link createAggregate}, mutated in place.
 * @param record - usage record from the ledger.
 * @returns true when the record was usable and has been folded.
 */
export function foldRecord(aggregate, record) {
  if (!isUsableRecord(record)) return false
  const day = dayKey(record.t)
  if (day === '') return false
  if (aggregate.firstDay === '' || day < aggregate.firstDay) aggregate.firstDay = day

  const offset = aggregate.offsets.get(day)

  if (day >= aggregate.calendarStart) {
    let bucket = aggregate.calendar.get(day)
    if (bucket === undefined) {
      bucket = emptyWindow()
      aggregate.calendar.set(day, bucket)
    }
    addInto(bucket, record)
  }

  const providerId = record.provider.length > 0 ? record.provider : 'unknown'
  const modelId = record.model.length > 0 ? record.model : 'unknown'
  let provider = aggregate.providers.get(providerId)
  if (provider === undefined) {
    provider = {
      id: providerId,
      models: new Map(),
      windows: { today: emptyWindow(), d7: emptyWindow(), d30: emptyWindow(), all: emptyWindow() },
    }
    aggregate.providers.set(providerId, provider)
  }
  let model = provider.models.get(modelId)
  if (model === undefined) {
    model = { id: modelId, windows: { today: emptyWindow(), d7: emptyWindow(), d30: emptyWindow(), all: emptyWindow() } }
    provider.models.set(modelId, model)
  }

  addInto(aggregate.totals.all, record)
  addInto(provider.windows.all, record)
  addInto(model.windows.all, record)
  if (offset !== undefined) {
    addInto(aggregate.totals.d30, record)
    addInto(provider.windows.d30, record)
    addInto(model.windows.d30, record)
    if (offset < 7) {
      addInto(aggregate.totals.d7, record)
      addInto(provider.windows.d7, record)
      addInto(model.windows.d7, record)
    }
    if (offset === 0) {
      addInto(aggregate.totals.today, record)
      addInto(provider.windows.today, record)
      addInto(model.windows.today, record)
    }
  }
  return true
}

/**
 * Render an aggregate into the payload the sidebar tab renders.
 *
 * The calendar columns, the provider ordering and the peak are derived here
 * rather than folded, so they stay correct after any number of deltas without
 * having to be undone.
 *
 * @param aggregate - aggregate from {@link createAggregate}.
 * @param records - how many ledger records the aggregate covers.
 * @returns the summary payload, JSON-safe.
 */
export function finalizeSummary(aggregate, records) {
  const days = []
  for (const day of dayRange(aggregate.calendarStart, aggregate.today)) {
    const bucket = aggregate.calendar.get(day)
    days.push({
      date: day,
      total: bucket === undefined ? 0 : bucket.total,
      input: bucket === undefined ? 0 : bucket.input,
      output: bucket === undefined ? 0 : bucket.output,
      cacheRead: bucket === undefined ? 0 : bucket.cacheRead,
      requests: bucket === undefined ? 0 : bucket.requests,
    })
  }

  return {
    timeZone: aggregate.timeZone,
    today: aggregate.today,
    firstDay: aggregate.firstDay === '' ? null : aggregate.firstDay,
    calendar: {
      start: aggregate.calendarStart,
      end: aggregate.today,
      max: days.reduce((peak, day) => Math.max(peak, day.total), 0),
      activeDays: days.reduce((count, day) => count + (day.total > 0 ? 1 : 0), 0),
      days,
    },
    totals: aggregate.totals,
    providers: [...aggregate.providers.values()]
      .map((provider) => ({
        id: provider.id,
        name: provider.name ?? '',
        windows: provider.windows,
        models: [...provider.models.values()]
          .map((model) => ({ id: model.id, name: model.name ?? '', windows: model.windows }))
          .sort((a, b) => b.windows.all.total - a.windows.all.total || a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => b.windows.all.total - a.windows.all.total || a.id.localeCompare(b.id)),
    records,
  }
}

/**
 * Aggregate a whole ledger into the payload the sidebar tab renders.
 *
 * This is the one-shot form of {@link createAggregate} + {@link foldRecord} +
 * {@link finalizeSummary}; the incremental path in the host half produces the
 * exact same payload from deltas.
 *
 * @param records - usage records from the ledger.
 * @param options - `now` (epoch ms, defaults to the current clock) and the
 *   `calendarDays` floor for how much history the heatmap shows.
 * @returns the summary payload.
 */
export function buildSummary(records, options = {}) {
  const aggregate = createAggregate(options)
  for (const record of records) foldRecord(aggregate, record)
  return finalizeSummary(aggregate, records.length)
}


/**
 * Sum every counter of a window into its `total`.
 * @param window - window with per-field counters.
 * @returns the summed total.
 */
export function totalOf(window) {
  let total = 0
  for (const field of TOKEN_FIELDS) total += number(window[field])
  return total
}

/**
 * Best-effort local time-zone name for the page's footer caption.
 * @returns an IANA zone name, or `'local'` when the runtime cannot name it.
 */
function resolvedTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  } catch {
    return 'local'
  }
}
