import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildProjectlessFolderName,
  callRpcWithArchiveRecovery,
  canonicalizeThreadListResponseForRead,
  canonicalizeWorkspaceRootsStateForRead,
  ensureDefaultFreeModeStateForMissingAuthSync,
  hasUsableCodexAuth,
  isEmptyThreadReadError,
  isThreadMaterializationPendingError,
  isThreadNotFoundError,
  isUnauthenticatedRateLimitError,
  mergeImportedThreadsIntoThreadListResult,
  writeFreeModeStateFile,
  writeWorkspaceRootsState,
} from './codexAppServerBridge'

const originalCodexHome = process.env.CODEX_HOME

afterEach(() => {
  if (originalCodexHome === undefined) {
    delete process.env.CODEX_HOME
  } else {
    process.env.CODEX_HOME = originalCodexHome
  }
})

describe('forked thread list recovery', () => {
  it('merges canonical database metadata once when the official list contains duplicate rollout records', () => {
    const stale = { id: 'shared-thread', path: '/sessions/old.jsonl', updatedAt: 100, preview: 'old', status: { type: 'idle' } }
    const current = { ...stale, path: '/sessions/current.jsonl', updatedAt: 200 }
    const canonical = { ...current, updatedAt: 300, preview: 'current title' }
    const result = mergeImportedThreadsIntoThreadListResult({
      data: [stale, current], nextCursor: 'next-page',
    }, [canonical])

    expect(result).toEqual({ data: [canonical], nextCursor: 'next-page' })
    expect(stale.path).toBe('/sessions/old.jsonl')
  })

  it('does not replace a newer official rollout with a stale cached supplement', () => {
    const current = { id: 'shared-thread', path: '/sessions/current.jsonl', updatedAt: 300, preview: 'new title' }
    const stale = { ...current, path: '/sessions/old.jsonl', updatedAt: 100, preview: 'old title' }
    expect(mergeImportedThreadsIntoThreadListResult({ data: [current], nextCursor: null }, [stale]))
      .toEqual({ data: [current], nextCursor: null })
  })

  it('deduplicates official and supplemental records even when there is no matching database row', () => {
    const stale = { id: 'shared-thread', path: '/sessions/old.jsonl', updatedAt: 100 }
    const current = { ...stale, path: '/sessions/current.jsonl', updatedAt: 200 }
    expect(mergeImportedThreadsIntoThreadListResult({ data: [stale, current] }, []))
      .toEqual({ data: [current] })
    expect(mergeImportedThreadsIntoThreadListResult({ data: [] }, [current, stale]))
      .toEqual({ data: [current] })
  })

  it('excludes current and legacy Guardian threads before the supplement limit, not by title', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-guardian-list-'))
    process.env.CODEX_HOME = codexHome
    try {
      const database = join(codexHome, 'state_5.sqlite')
      const sql = `
        CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
          source TEXT, model_provider TEXT, cwd TEXT, title TEXT, cli_version TEXT,
          first_user_message TEXT, archived INTEGER, has_user_event INTEGER, thread_source TEXT);
        INSERT INTO threads VALUES
          ('modern', '/sessions/modern.jsonl', 1, 400, 'cli', 'custom',
            '/tmp/project', 'Internal approval', '', '', 0, 0, 'guardian_review'),
          ('legacy', '/sessions/legacy.jsonl', 1, 399, '{"subagent":{"other":"guardian"}}', 'custom',
            '/tmp/project', 'Guardian review', '', '', 0, 0, 'subagent'),
          ('legacy-null', '/sessions/legacy-null.jsonl', 1, 398, '{"subAgent": {"other": "guardian"}}', 'custom',
            '/tmp/project', 'Internal', '', '', 0, 0, NULL),
          ('same-title', '/sessions/user.jsonl', 1, 1, 'vscode', 'custom',
            '/tmp/project', 'Guardian review', '', 'Hello', 0, 1, 'user'),
          ('imported', '/sessions/imported.jsonl', 1, 2, 'cli', 'custom',
            '/tmp/project', 'Imported', '', '', 0, 0, NULL);
        WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i < 200)
        INSERT INTO threads SELECT 'chat-'||i, '/sessions/'||i||'.jsonl', 1, i, 'cli', 'custom',
          '/tmp/project', 'Chat', '', 'Hello', 0, 1, 'user' FROM n;
      `
      expect(spawnSync('sqlite3', [database, sql]).status).toBe(0)
      const result = mergeImportedThreadsIntoThreadListResult({ data: [], nextCursor: 'next' }) as {
        data: Array<{ id: string }>; nextCursor: string
      }
      const ids = result.data.map(row => row.id)
      expect(ids).toHaveLength(200)
      expect(ids.slice(0, 3)).toEqual(['chat-200', 'chat-199', 'chat-198'])
      expect(ids.slice(-2)).toEqual(['imported', 'same-title'])
      expect(result.nextCursor).toBe('next')
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('lists an unsent fork but not an ordinary empty thread, and avoids duplicates after first send', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-fork-list-'))
    const sessions = join(codexHome, 'sessions')
    const forkPath = join(sessions, 'rollout-fork.jsonl')
    const emptyPath = join(sessions, 'rollout-empty.jsonl')
    const largePath = join(sessions, 'rollout-large.jsonl')
    process.env.CODEX_HOME = codexHome
    try {
      await mkdir(sessions)
      await writeFile(forkPath, `${JSON.stringify({ type: 'session_meta', payload: { id: 'fork-1', forked_from_id: 'source-1' } })}\n`)
      await writeFile(emptyPath, `${JSON.stringify({ type: 'session_meta', payload: { id: 'empty-1', forked_from_id: null } })}\n`)
      await writeFile(largePath, `${JSON.stringify({ type: 'session_meta', payload: { id: 'large-1' } })}\n`)
      const database = join(codexHome, 'state_5.sqlite')
      const sql = `
        CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
          source TEXT, model_provider TEXT, cwd TEXT, title TEXT, cli_version TEXT,
          first_user_message TEXT, archived INTEGER, has_user_event INTEGER, thread_source TEXT);
        INSERT INTO threads VALUES ('fork-1', '${forkPath}', 100, 100, 'vscode', 'custom',
          '/tmp/project', '', '0.153.4', '', 0, 0, 'user');
        INSERT INTO threads VALUES ('empty-1', '${emptyPath}', 101, 101, 'vscode', 'custom',
          '/tmp/project', '', '0.153.4', '', 0, 0, 'user');
        INSERT INTO threads VALUES ('large-1', '${largePath}', 99, 99, 'vscode', 'custom',
          '/tmp/project', '', '0.153.4', replace(hex(zeroblob(600000)), '0', 'x'), 0, 1, 'user');
      `
      expect(spawnSync('sqlite3', [database, sql]).status).toBe(0)

      const recovered = (() => {
        const originalPath = process.env.PATH
        const [major, minor] = process.versions.node.split('.').map(Number)
        try {
          if (major > 22 || (major === 22 && minor >= 5)) {
            process.env.PATH = '/usr/bin:/bin'
          }
          return mergeImportedThreadsIntoThreadListResult({ data: [], nextCursor: null }) as { data: Array<{ id: string }> }
        } finally {
          if (originalPath === undefined) delete process.env.PATH
          else process.env.PATH = originalPath
        }
      })()
      expect(recovered.data.map((thread) => thread.id)).toEqual(['fork-1', 'large-1'])

      expect(spawnSync('sqlite3', [database, "UPDATE threads SET has_user_event = 1, first_user_message = 'new prompt', updated_at = 102 WHERE id = 'fork-1';"]).status).toBe(0)
      const official = { id: 'fork-1', cwd: '/tmp/project', updatedAt: 102 }
      const afterSend = mergeImportedThreadsIntoThreadListResult({ data: [official], nextCursor: null }) as { data: Array<{ id: string }> }
      expect(afterSend.data.filter((thread) => thread.id === 'fork-1')).toHaveLength(1)
      expect(afterSend.data[0]).toMatchObject({ id: official.id, cwd: official.cwd })

      expect(spawnSync('sqlite3', [database, "UPDATE threads SET archived = 1 WHERE id = 'fork-1';"]).status).toBe(0)
      const archived = mergeImportedThreadsIntoThreadListResult({ data: [], nextCursor: null }) as { data: Array<{ id: string }> }
      expect(archived.data.map((thread) => thread.id)).toEqual(['large-1'])
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})

describe('callRpcWithArchiveRecovery', () => {
  it('sets a fallback name and retries archive when Codex has not materialized a rollout', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    let archiveCalls = 0
    const appServer = {
      async rpc(method: string, params: unknown): Promise<unknown> {
        calls.push({ method, params })
        if (method === 'thread/archive') {
          archiveCalls += 1
          if (archiveCalls === 1) {
            throw new Error('no rollout found for thread test-thread')
          }
          return { ok: true }
        }
        if (method === 'thread/read') {
          return {
            thread: {
              id: 'test-thread',
              preview: 'Preview title',
              path: '/home/user/.codex/sessions/rollout-test-thread.jsonl',
            },
          }
        }
        return { ok: true }
      },
    }

    await expect(callRpcWithArchiveRecovery(appServer, 'thread/archive', { threadId: 'test-thread' })).resolves.toEqual({ ok: true })
    expect(calls).toEqual([
      { method: 'thread/archive', params: { threadId: 'test-thread' } },
      { method: 'thread/read', params: { threadId: 'test-thread', includeTurns: false } },
      { method: 'thread/name/set', params: { threadId: 'test-thread', name: 'Preview title' } },
      { method: 'thread/archive', params: { threadId: 'test-thread' } },
    ])
  })

  it('treats no-rollout archive of an already archived thread as successful', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const appServer = {
      async rpc(method: string, params: unknown): Promise<unknown> {
        calls.push({ method, params })
        if (method === 'thread/archive') {
          throw new Error('no rollout found for thread archived-thread')
        }
        if (method === 'thread/read') {
          return {
            thread: {
              id: 'archived-thread',
              path: '/home/user/.codex/archived_sessions/rollout-archived-thread.jsonl',
            },
          }
        }
        throw new Error(`unexpected method ${method}`)
      },
    }

    await expect(callRpcWithArchiveRecovery(appServer, 'thread/archive', { threadId: 'archived-thread' })).resolves.toBeNull()
    expect(calls).toEqual([
      { method: 'thread/archive', params: { threadId: 'archived-thread' } },
      { method: 'thread/read', params: { threadId: 'archived-thread', includeTurns: false } },
    ])
  })

  it('does not recover unrelated RPC failures', async () => {
    const appServer = {
      async rpc(): Promise<unknown> {
        throw new Error('network failed')
      },
    }

    await expect(callRpcWithArchiveRecovery(appServer, 'thread/archive', { threadId: 'test-thread' })).rejects.toThrow('network failed')
    await expect(callRpcWithArchiveRecovery(appServer, 'thread/read', { threadId: 'test-thread' })).rejects.toThrow('network failed')
  })

  it('resumes and retries turn/start when a restarted app-server has not materialized the thread', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    let startCalls = 0
    const appServer = {
      async rpc(method: string, params: unknown): Promise<unknown> {
        calls.push({ method, params })
        if (method === 'turn/start') {
          startCalls += 1
          if (startCalls === 1) {
            throw new Error('thread not found: test-thread')
          }
          return { turn: { id: 'turn-2' } }
        }
        if (method === 'thread/resume') {
          return { thread: { id: 'test-thread', turns: [] } }
        }
        throw new Error(`unexpected method ${method}`)
      },
    }

    await expect(callRpcWithArchiveRecovery(appServer, 'turn/start', {
      threadId: 'test-thread',
      input: [{ type: 'text', text: 'hi' }],
    })).resolves.toEqual({ turn: { id: 'turn-2' } })
    expect(calls).toEqual([
      {
        method: 'turn/start',
        params: { threadId: 'test-thread', input: [{ type: 'text', text: 'hi' }] },
      },
      { method: 'thread/resume', params: { threadId: 'test-thread' } },
      {
        method: 'turn/start',
        params: { threadId: 'test-thread', input: [{ type: 'text', text: 'hi' }] },
      },
    ])
  })
})

describe('buildProjectlessFolderName', () => {
  it('falls back to unique suffixes after the readable collision range', () => {
    expect(buildProjectlessFolderName('hi', 0, 'ignored')).toBe('hi')
    expect(buildProjectlessFolderName('hi', 1, 'ignored')).toBe('hi-2')
    expect(buildProjectlessFolderName('hi', 19, 'ignored')).toBe('hi-20')
    expect(buildProjectlessFolderName('hi', 20, 'mabc1234-deadbeef')).toBe('hi-mabc1234-deadbeef')
  })

  it('keeps long unique fallback names within the slug length limit', () => {
    const slug = 'a'.repeat(80)
    const folderName = buildProjectlessFolderName(slug, 20, 'mabc1234-deadbeef')
    expect(folderName).toHaveLength(80)
    expect(folderName).toMatch(/-mabc1234-deadbeef$/)
  })
})

describe('canonicalizeWorkspaceRootsStateForRead', () => {
  it('realpaths existing local roots so symlink cwd sessions remain visible', async () => {
    const state = await canonicalizeWorkspaceRootsStateForRead({
      order: ['/workspace-link/projects/demo', 'remote-project-id'],
      labels: {
        '/storage/projects/demo': 'Canonical Demo',
        '/workspace-link/projects/demo': 'Symlink Demo',
        'remote-project-id': 'Remote Demo',
      },
      active: ['/workspace-link/projects/demo'],
      projectOrder: ['remote-project-id', '/workspace-link/projects/demo'],
      remoteProjects: [{
        id: 'remote-project-id',
        hostId: 'remote-ssh-discovered:host',
        remotePath: '/remote/projects/demo',
        label: 'remote-demo',
      }],
    }, async (value) => value.replace('/workspace-link/', '/storage/'))

    expect(state.order).toEqual([
      '/storage/projects/demo',
      'remote-project-id',
    ])
    expect(state.active).toEqual(['/storage/projects/demo'])
    expect(state.projectOrder).toEqual([
      'remote-project-id',
      '/storage/projects/demo',
    ])
    expect(state.labels).toEqual({
      '/storage/projects/demo': 'Canonical Demo',
      'remote-project-id': 'Remote Demo',
    })
    expect(state.remoteProjects[0]?.id).toBe('remote-project-id')
  })
})

describe('writeWorkspaceRootsState', () => {
  it('persists workspace roots in canonical form', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-workspace-roots-'))
    const canonicalRoot = join(codexHome, 'storage', 'projects', 'demo')
    const symlinkParent = join(codexHome, 'workspace-link', 'projects')
    const symlinkRoot = join(symlinkParent, 'demo')
    process.env.CODEX_HOME = codexHome

    try {
      await mkdir(canonicalRoot, { recursive: true })
      await mkdir(symlinkParent, { recursive: true })
      await symlink(canonicalRoot, symlinkRoot)
      await writeWorkspaceRootsState({
        order: [symlinkRoot, 'remote-project-id', canonicalRoot],
        labels: {
          [canonicalRoot]: 'Canonical Demo',
          [symlinkRoot]: 'Symlink Demo',
          'remote-project-id': 'Remote Demo',
        },
        active: [symlinkRoot, canonicalRoot],
        projectOrder: ['remote-project-id', symlinkRoot, canonicalRoot],
        remoteProjects: [{
          id: 'remote-project-id',
          hostId: 'remote-ssh-discovered:host',
          remotePath: '/remote/projects/demo',
          label: 'remote-demo',
        }],
      })

      const rawState = JSON.parse(await readFile(join(codexHome, '.codex-global-state.json'), 'utf8')) as Record<string, unknown>
      expect(rawState['electron-saved-workspace-roots']).toEqual([
        canonicalRoot,
        'remote-project-id',
      ])
      expect(rawState['active-workspace-roots']).toEqual([canonicalRoot])
      expect(rawState['project-order']).toEqual([
        'remote-project-id',
        canonicalRoot,
      ])
      expect(rawState['electron-workspace-root-labels']).toEqual({
        [canonicalRoot]: 'Canonical Demo',
        'remote-project-id': 'Remote Demo',
      })
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})

describe('canonicalizeThreadListResponseForRead', () => {
  it('deduplicates cursor pages before resolving cwd and preserves the pagination cursor', async () => {
    const current = { id: 'shared-thread', cwd: '/new-project', path: '/sessions/current.jsonl', updatedAt: 200 }
    const stale = { ...current, cwd: '/old-project', path: '/sessions/old.jsonl', updatedAt: 100 }
    const realpath = vi.fn(async (path: string) => path)
    expect(await canonicalizeThreadListResponseForRead({ data: [stale, current], nextCursor: 'next' }, realpath))
      .toEqual({ data: [current], nextCursor: 'next' })
    expect(realpath.mock.calls).toEqual([['/new-project']])
  })

  it('realpaths thread cwd values to match canonicalized workspace roots', async () => {
    const payload = await canonicalizeThreadListResponseForRead({
      data: [
        { id: 'symlink-cwd-thread', cwd: '/workspace-link/projects/demo' },
        { id: 'canonical-cwd-thread', cwd: '/storage/projects/demo' },
        { id: 'remote-thread', cwd: 'remote-project-id' },
      ],
      nextCursor: null,
    }, async (value) => value.replace('/workspace-link/', '/storage/'))

    expect(payload).toEqual({
      data: [
        { id: 'symlink-cwd-thread', cwd: '/storage/projects/demo' },
        { id: 'canonical-cwd-thread', cwd: '/storage/projects/demo' },
        { id: 'remote-thread', cwd: 'remote-project-id' },
      ],
      nextCursor: null,
    })
  })

  it('reuses cwd realpath results within one thread list response', async () => {
    const calls: string[] = []
    const payload = await canonicalizeThreadListResponseForRead({
      data: [
        { id: 'first-symlink-thread', cwd: '/workspace-link/projects/demo' },
        { id: 'second-symlink-thread', cwd: '/workspace-link/projects/demo' },
        { id: 'canonical-cwd-thread', cwd: '/storage/projects/demo' },
        { id: 'remote-thread', cwd: 'remote-project-id' },
      ],
      nextCursor: null,
    }, async (value) => {
      calls.push(value)
      return value.replace('/workspace-link/', '/storage/')
    })

    expect(payload).toEqual({
      data: [
        { id: 'first-symlink-thread', cwd: '/storage/projects/demo' },
        { id: 'second-symlink-thread', cwd: '/storage/projects/demo' },
        { id: 'canonical-cwd-thread', cwd: '/storage/projects/demo' },
        { id: 'remote-thread', cwd: 'remote-project-id' },
      ],
      nextCursor: null,
    })
    expect(calls).toEqual([
      '/workspace-link/projects/demo',
      '/storage/projects/demo',
    ])
  })
})

describe('isUnauthenticatedRateLimitError', () => {
  it('matches unauthenticated rate-limit failures from a fresh Codex home', () => {
    expect(isUnauthenticatedRateLimitError(new Error('codex account authentication required to read rate limits'))).toBe(true)
  })

  it('matches direct message fields from Codex stream errors', () => {
    expect(isUnauthenticatedRateLimitError({
      message: 'codex account authentication required to read rate limits',
      codexErrorInfo: 'other',
      additionalDetails: null,
    })).toBe(true)
  })

  it('does not match unrelated authentication failures', () => {
    expect(isUnauthenticatedRateLimitError(new Error('codex account authentication required to send messages'))).toBe(false)
    expect(isUnauthenticatedRateLimitError(new Error('failed to read rate limits'))).toBe(false)
  })
})

describe('isEmptyThreadReadError', () => {
  it('matches Codex empty rollout read failures during immediate thread startup', () => {
    expect(isEmptyThreadReadError(new Error(
      'failed to read thread: thread-store internal error: failed to read thread /tmp/codex-home/sessions/rollout-test.jsonl: rollout at /tmp/codex-home/sessions/rollout-test.jsonl is empty',
    ))).toBe(true)
  })

  it('does not match unrelated thread read failures', () => {
    expect(isEmptyThreadReadError(new Error('failed to read thread: permission denied'))).toBe(false)
    expect(isEmptyThreadReadError(new Error('rollout is empty'))).toBe(false)
  })
})

describe('isThreadMaterializationPendingError', () => {
  it('matches Codex live-state reads before the first message is materialized', () => {
    expect(isThreadMaterializationPendingError(new Error(
      'thread 019e1f04-dca4-7823-8b9a-554b9bd22f57 is not materialized yet; includeTurns is unavailable before first user message',
    ))).toBe(true)
  })

  it('does not match unrelated thread read failures', () => {
    expect(isThreadMaterializationPendingError(new Error('thread read failed: permission denied'))).toBe(false)
    expect(isThreadMaterializationPendingError(new Error('not materialized yet'))).toBe(false)
  })
})

describe('isThreadNotFoundError', () => {
  it('matches app-server thread lookup failures after restart', () => {
    expect(isThreadNotFoundError(new Error('thread not found: 019e2180-6ad7'))).toBe(true)
    expect(isThreadNotFoundError(new Error('no rollout found for thread id 019e2180-6ad7'))).toBe(true)
  })

  it('does not match unrelated errors', () => {
    expect(isThreadNotFoundError(new Error('network failed'))).toBe(false)
    expect(isThreadNotFoundError(new Error('thread read failed: permission denied'))).toBe(false)
  })
})

describe('hasUsableCodexAuth', () => {
  it('returns false when auth.json is missing or does not contain usable tokens', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-no-token-'))
    process.env.CODEX_HOME = codexHome
    try {
      await expect(hasUsableCodexAuth()).resolves.toBe(false)
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: {} }))
      await expect(hasUsableCodexAuth()).resolves.toBe(false)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('returns true when auth.json contains an access token or refresh token', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-with-token-'))
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'access-token' } }))
      await expect(hasUsableCodexAuth()).resolves.toBe(true)
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { refresh_token: 'refresh-token' } }))
      await expect(hasUsableCodexAuth()).resolves.toBe(true)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('warns when auth.json exists but cannot be parsed', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-invalid-auth-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'auth.json'), '{')
      await expect(hasUsableCodexAuth()).resolves.toBe(false)
      expect(warn).toHaveBeenCalledWith(
        '[codex-auth] Unable to read Codex auth state',
        expect.objectContaining({ path: join(codexHome, 'auth.json') }),
      )
    } finally {
      warn.mockRestore()
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})

describe('ensureDefaultFreeModeStateForMissingAuthSync', () => {
  it('creates CODEX_HOME before writing free-mode state', async () => {
    const codexHome = join(tmpdir(), `codex-home-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const statePath = join(codexHome, 'webui-custom-providers.json')
    try {
      await writeFreeModeStateFile(statePath, {
        enabled: true,
        apiKey: 'community-key',
        model: 'openrouter/free',
        customKey: false,
        provider: 'openrouter',
        wireApi: 'responses',
      })

      const info = await stat(statePath)
      expect(info.isFile()).toBe(true)
      expect(info.mode & 0o777).toBe(0o600)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('uses OpenCode Zen as a runtime fallback without creating a state file', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-runtime-zen-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      const state = ensureDefaultFreeModeStateForMissingAuthSync(statePath)

      expect(state?.enabled).toBe(true)
      expect(state?.provider).toBe('opencode-zen')
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('does not synthesize OpenCode Zen after Codex auth exists and no state file is present', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-auth-no-state-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'access-token' } }))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toBeNull()
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('does not synthesize OpenCode Zen when config.toml explicitly selects a model provider', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-config-provider-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'config.toml'), [
        'model = "gpt-5.5"',
        'model_provider = "azure"',
        '',
        '[model_providers.azure]',
        'base_url = "https://example.openai.azure.com/openai/v1"',
        'wire_api = "responses"',
      ].join('\n'))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toBeNull()
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('detects quoted top-level model_provider keys in config.toml', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-quoted-config-provider-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'config.toml'), [
        '"model_provider" = "azure"',
        '',
        '[model_providers.azure]',
        'base_url = "https://example.openai.azure.com/openai/v1"',
        'wire_api = "responses"',
      ].join('\n'))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toBeNull()
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('ignores commented and nested model_provider keys when deciding the runtime fallback', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-nested-provider-config-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'config.toml'), [
        '# model_provider = "azure"',
        '',
        '[profiles.work]',
        'model_provider = "azure"',
      ].join('\n'))

      const state = ensureDefaultFreeModeStateForMissingAuthSync(statePath)

      expect(state?.enabled).toBe(true)
      expect(state?.provider).toBe('opencode-zen')
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('ignores model_provider text inside multiline TOML strings', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-multiline-provider-config-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'config.toml'), [
        'banner = """',
        'model_provider = "azure"',
        '"""',
      ].join('\n'))

      const state = ensureDefaultFreeModeStateForMissingAuthSync(statePath)

      expect(state?.enabled).toBe(true)
      expect(state?.provider).toBe('opencode-zen')
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('ignores community provider state after Codex auth appears', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-auth-community-provider-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'access-token' } }))
      await writeFile(statePath, JSON.stringify({
        enabled: true,
        apiKey: 'community-openrouter-key',
        model: 'openrouter/free',
        customKey: false,
        provider: 'openrouter',
        wireApi: 'responses',
      }))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toBeNull()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('keeps user configured provider state after Codex auth appears', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-auth-custom-provider-'))
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'access-token' } }))
      const configuredState = {
        enabled: true,
        apiKey: 'user-openrouter-key',
        model: 'openrouter/model',
        customKey: true,
        provider: 'openrouter',
        wireApi: 'responses',
      }
      await writeFile(statePath, JSON.stringify(configuredState))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toEqual(configuredState)
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })

  it('ignores the legacy free-mode state filename instead of migrating it', async () => {
    const codexHome = await mkdtemp(join(tmpdir(), 'codex-home-legacy-free-mode-'))
    const legacyStatePath = join(codexHome, 'webui-free-mode.json')
    const statePath = join(codexHome, 'webui-custom-providers.json')
    process.env.CODEX_HOME = codexHome
    try {
      await writeFile(legacyStatePath, JSON.stringify({
        enabled: true,
        apiKey: null,
        model: 'legacy-model',
        provider: 'opencode-zen',
        wireApi: 'responses',
      }))
      await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'access-token' } }))

      expect(ensureDefaultFreeModeStateForMissingAuthSync(statePath)).toBeNull()
      await expect(stat(statePath)).rejects.toThrow()
    } finally {
      await rm(codexHome, { recursive: true, force: true })
    }
  })
})
