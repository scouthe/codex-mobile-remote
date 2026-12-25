import { getCodexAndroidBridge } from '../native/codexAndroid'
import type { UiMessage } from '../types/codex'

/**
 * A small, Android-only conversation snapshot cache.
 *
 * The browser bundle is shared with desktop and ordinary browsers.  The
 * bridge check is therefore part of this module's public contract: without
 * the Android WebView bridge every operation is a no-op.
 */
export type AndroidConversationCacheRecord = {
  threadId: string
  sessionRevision: string
  updatedAtIso: string
  hasMoreOlder: boolean
  /** Retained content is incomplete and must be hydrated even when the revision matches. */
  requiresHydration: boolean
  messages: UiMessage[]
  savedAt: number
}

const DATABASE_NAME = 'codex-remote-android'
const DATABASE_VERSION = 1
const RENDER_FORMAT_VERSION = 3
const STORE_NAME = 'conversation-snapshots'
const MAX_CACHED_THREADS = 20
// Keep several render-window pages locally so mobile history can expand from
// IndexedDB before it needs another network round trip.
const MAX_CACHED_MESSAGES = 200
const MAX_TEXT_LENGTH = 64_000
const MAX_RAW_PAYLOAD_LENGTH = 16_000
const MAX_COMMAND_OUTPUT_LENGTH = 32_000
const MAX_CACHED_BYTES_PER_THREAD = 4 * 1024 * 1024
let lastPruneAt = 0

type StoredRecord = AndroidConversationCacheRecord & { key: string; origin: string; renderFormatVersion?: number }

export function isCurrentAndroidConversationCacheRecord(record: { renderFormatVersion?: unknown } | null): boolean {
  return record?.renderFormatVersion === RENDER_FORMAT_VERSION
}

function isAndroidWebView(scope?: unknown): boolean {
  return getCodexAndroidBridge(scope) !== null
}

function currentOrigin(): string {
  if (typeof window === 'undefined' || !window.location?.origin) return ''
  return window.location.origin
}

function cacheKey(origin: string, threadId: string): string {
  return `${origin}\u0000${threadId}`
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

function sanitizeMessage(message: UiMessage): UiMessage {
  const sanitized: UiMessage = {
    ...message,
    text: boundedText(message.text, MAX_TEXT_LENGTH) ?? '',
    rawPayload: boundedText(message.rawPayload, MAX_RAW_PAYLOAD_LENGTH),
  }
  if (message.commandExecution) {
    sanitized.commandExecution = {
      ...message.commandExecution,
      aggregatedOutput: boundedText(message.commandExecution.aggregatedOutput, MAX_COMMAND_OUTPUT_LENGTH) ?? '',
    }
  }
  return sanitized
}

export function boundAndroidConversationMessages(
  messages: UiMessage[],
  maxBytes = MAX_CACHED_BYTES_PER_THREAD,
): { messages: UiMessage[]; hasDroppedMessages: boolean; requiresHydration: boolean } {
  const retained: UiMessage[] = []
  const encoder = new TextEncoder()
  let serializedBytes = 2 // JSON array brackets.
  let requiresHydration = false
  let firstDroppedMessage: UiMessage | undefined

  // Serialize each candidate once, newest first. Stop at the first omitted
  // persisted row so the result remains a contiguous suffix, not a history
  // with holes. Large metadata on even a single row cannot bypass the budget.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.messageType === 'userMessage.optimistic') continue
    if (retained.length >= MAX_CACHED_MESSAGES) {
      firstDroppedMessage = message
      break
    }
    const sanitized = sanitizeMessage(message)
    const nextBytes = encoder.encode(JSON.stringify(sanitized)).byteLength + (retained.length > 0 ? 1 : 0)
    if (serializedBytes + nextBytes > maxBytes) {
      firstDroppedMessage = message
      break
    }
    retained.push(sanitized)
    serializedBytes += nextBytes
    requiresHydration ||= sanitized.text !== message.text
      || sanitized.rawPayload !== message.rawPayload
      || sanitized.commandExecution?.aggregatedOutput !== message.commandExecution?.aggregatedOutput
  }
  retained.reverse()

  if (firstDroppedMessage) {
    const firstRetainedTurnId = retained[0]?.turnId
    // History pagination uses beforeTurnId. It cannot recover the start of a
    // partially cached turn, or rows whose turn boundary is unknown.
    requiresHydration ||= !firstRetainedTurnId
      || !firstDroppedMessage.turnId
      || firstRetainedTurnId === firstDroppedMessage.turnId
  }
  return { messages: retained, hasDroppedMessages: Boolean(firstDroppedMessage), requiresHydration }
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    } catch {
      resolve(null)
      return
    }
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'key' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
}

function closeQuietly(database: IDBDatabase | null): void {
  try {
    database?.close()
  } catch {
    // Storage errors must never affect conversation loading.
  }
}

export function isAndroidConversationCacheEnabled(scope?: unknown): boolean {
  return isAndroidWebView(scope) && currentOrigin().length > 0
}

/** Read one cached snapshot. Returns null for browsers, missing data, or storage errors. */
export async function readAndroidConversationCache(threadId: string): Promise<AndroidConversationCacheRecord | null> {
  const origin = currentOrigin()
  const normalizedThreadId = threadId.trim()
  if (!normalizedThreadId || !isAndroidWebView() || !origin) return null

  const database = await openDatabase()
  if (!database) return null
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readonly')
      const request = transaction.objectStore(STORE_NAME).get(cacheKey(origin, normalizedThreadId))
      request.onsuccess = () => {
        const value = request.result as StoredRecord | undefined
        if (!value || value.origin !== origin || value.threadId !== normalizedThreadId || !isCurrentAndroidConversationCacheRecord(value)) {
          resolve(null)
          return
        }
        resolve({
          threadId: value.threadId,
          sessionRevision: value.sessionRevision,
          updatedAtIso: value.updatedAtIso,
          hasMoreOlder: value.hasMoreOlder === true,
          requiresHydration: value.requiresHydration === true,
          messages: Array.isArray(value.messages) ? value.messages : [],
          savedAt: typeof value.savedAt === 'number' ? value.savedAt : 0,
        })
      }
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    } finally {
      // Closing after the request has completed is safe; browsers queue it
      // until active transactions finish.
      setTimeout(() => closeQuietly(database), 0)
    }
  })
}

/** Save a bounded snapshot. This operation is deliberately best-effort. */
export async function writeAndroidConversationCache(
  threadId: string,
  snapshot: Pick<AndroidConversationCacheRecord, 'sessionRevision' | 'updatedAtIso' | 'hasMoreOlder' | 'messages'> & {
    /** Preserve incompleteness when writing rows restored from an unhydrated cache. */
    requiresHydration?: boolean
  },
): Promise<void> {
  const origin = currentOrigin()
  const normalizedThreadId = threadId.trim()
  if (!normalizedThreadId || !isAndroidWebView() || !origin) return

  const record: StoredRecord = {
    key: cacheKey(origin, normalizedThreadId),
    origin,
    threadId: normalizedThreadId,
    renderFormatVersion: RENDER_FORMAT_VERSION,
    sessionRevision: snapshot.sessionRevision.trim(),
    updatedAtIso: snapshot.updatedAtIso.trim(),
    hasMoreOlder: false,
    requiresHydration: false,
    messages: [],
    savedAt: Date.now(),
  }
  try {
    // Include record metadata in the 4 MiB budget. Both booleans start false
    // (one byte longer than true), so changing either cannot exceed it.
    const metadataBytes = new TextEncoder().encode(JSON.stringify(record)).byteLength - 2
    if (metadataBytes + 2 > MAX_CACHED_BYTES_PER_THREAD) return
    const bounded = boundAndroidConversationMessages(snapshot.messages, MAX_CACHED_BYTES_PER_THREAD - metadataBytes)
    record.messages = bounded.messages
    record.hasMoreOlder = snapshot.hasMoreOlder === true || bounded.hasDroppedMessages
    record.requiresHydration = snapshot.requiresHydration === true || bounded.requiresHydration
  } catch {
    // Unserializable messages must not turn best-effort caching into an
    // unhandled rejection, nor replace a previously usable snapshot.
    return
  }
  const database = await openDatabase()
  if (!database) return

  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).put(record)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => resolve()
      transaction.onabort = () => resolve()
    } catch {
      resolve()
    } finally {
      setTimeout(() => closeQuietly(database), 0)
    }
  })

  // Keep storage bounded across threads. A prune is intentionally throttled;
  // scanning all records after every streamed write defeats the cache's
  // startup-performance purpose.
  if (Date.now() - lastPruneAt < 30_000) return
  lastPruneAt = Date.now()
  const pruneDatabase = await openDatabase()
  if (!pruneDatabase) return
  await new Promise<void>((resolve) => {
    try {
      const transaction = pruneDatabase.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.getAll()
      request.onsuccess = () => {
        const records = (request.result as StoredRecord[])
          .filter((item) => item.origin === origin)
          .sort((a, b) => b.savedAt - a.savedAt)
        for (const stale of records.slice(MAX_CACHED_THREADS)) store.delete(stale.key)
      }
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => resolve()
      transaction.onabort = () => resolve()
    } catch {
      resolve()
    } finally {
      setTimeout(() => closeQuietly(pruneDatabase), 0)
    }
  })
}

export function matchesCacheScope(threadId: string, scope?: readonly [string,string]): boolean {
  if (!scope) return true
  try {
    const parts = JSON.parse(threadId)
    return Array.isArray(parts) && parts.length === 3 && parts[0] === scope[0] && parts[1] === scope[1]
  } catch { return false }
}

export async function clearAndroidConversationCache(scope?: readonly [string,string]): Promise<void> {
  if (!isAndroidWebView()) return
  const database = await openDatabase()
  if (!database) return
  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.getAll()
      request.onsuccess = () => {
        const origin = currentOrigin()
        for (const record of (request.result as StoredRecord[])) {
          if (record.origin === origin && matchesCacheScope(record.threadId, scope)) store.delete(record.key)
        }
      }
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => resolve()
      transaction.onabort = () => resolve()
    } catch {
      resolve()
    } finally {
      setTimeout(() => closeQuietly(database), 0)
    }
  })
}

export const ANDROID_CONVERSATION_CACHE_LIMITS = {
  maxThreads: MAX_CACHED_THREADS,
  maxMessagesPerThread: MAX_CACHED_MESSAGES,
  maxBytesPerThread: MAX_CACHED_BYTES_PER_THREAD,
} as const
