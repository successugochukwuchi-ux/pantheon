import type { User } from 'firebase/auth';
import { getBackendCandidates, RENDER_BACKEND_URL } from './backendConfig';

export type ProxyResourceKey =
  | 'courses'
  | 'notes'
  | 'questionSheets'
  | 'questions'
  | 'universities'
  | 'disciplines'
  | 'mcp_proposals'
  | 'mcp_tokens'
  | 'mcp_audit_logs'
  | 'announcements'
  | 'news'
  | 'activationCodes'
  | 'feedback'
  | 'app_versions'
  | 'priceHistory'
  | 'cbt_sessions'
  | 'credentialSets'
  | 'payment_orders'
  | 'colodge_withdrawal_requests'
  | 'users_recent'
  | 'users_screenshot'
  | 'users'
  | 'seasons'
  | 'reports'
  | 'system:config'
  | 'system:promo'
  | 'system:stats'
  | 'system:telegram'
  | 'system:hermes'
  | 'system:magicNote'
  | 'system:mobile'
  | 'system:takano_pay'
  | 'system:webrtc';

export interface MutationOp {
  key: ProxyResourceKey;
  op: 'upsert' | 'remove' | 'invalidate';
  docId?: string;
  docData?: Record<string, any> | null;
  videoQuestionsNoteId?: string;
}

export interface ProxyMetricsSnapshot {
  mode: 'firebase-admin-live' | 'shared-ram-cache';
  activeSseClients: number;
  counters: {
    firestoreLiveReads: number;
    firestoreListenerUpdates: number;
    proxyRequestsServed: number;
    proxyCacheHits: number;
    estimatedReadsSaved: number;
    sseEventsBroadcast: number;
    mutationsPatched: number;
  };
}

export class ProxyAccessDeniedError extends Error {
  readonly isExplicitRejection = true;
  constructor(message: string) {
    super(message);
    this.name = 'ProxyAccessDeniedError';
  }
}

export class ProxyBackendUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyBackendUnavailableError';
  }
}

export class ProxyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyNotFoundError';
  }
}

interface ResourceSubscriber {
  id: number;
  key: ProxyResourceKey;
  summary?: boolean;
  callback: (data: any) => void;
}

let customBaseUrl = '';
let preferredWorkingBase = '';
let nextSubId = 1;

const browserResourceCache = new Map<string, { data: any; fetchedAt: number }>();
const subscribersByKey = new Map<ProxyResourceKey, Set<ResourceSubscriber>>();
const inFlightRequests = new Map<string, Promise<any>>();

// Singleton EventSource connection state
let activeEventSource: EventSource | null = null;
let sseConnecting = false;
let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sseReconnectAttempts = 0;
let sseCurrentUser: User | null = null;
let sseMode: 'connecting' | 'connected' | 'offline' = 'offline';
let lastMetrics: ProxyMetricsSnapshot | null = null;
const sseStatusListeners = new Set<(status: { sseMode: string; metrics: ProxyMetricsSnapshot | null }) => void>();

export function setProxyPreferredBaseUrl(url?: string | null): void {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (clean && clean.startsWith('http')) {
    customBaseUrl = clean;
  }
}

function getOrderedCandidates(apiPath: string): string[] {
  const baseCandidates = getBackendCandidates(apiPath);
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const extras: string[] = [];
  if (preferredWorkingBase) {
    extras.push(`${preferredWorkingBase}${cleanPath}`);
  }
  if (customBaseUrl) {
    extras.push(`${customBaseUrl}${cleanPath}`);
  }
  extras.push(`${RENDER_BACKEND_URL}${cleanPath}`);
  return Array.from(new Set([...extras, ...baseCandidates]));
}

async function fetchProxyJson(
  user: User,
  apiPath: string,
  options?: { method?: string; body?: any; timeoutMs?: number }
): Promise<{ json: any; usedBase: string }> {
  const idToken = await user.getIdToken();
  const candidates = getOrderedCandidates(apiPath);
  let lastErr: any = null;

  for (const url of candidates) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), options?.timeoutMs ?? 20_000);
    try {
      const resp = await fetch(url, {
        method: options?.method || 'GET',
        headers: {
          Authorization: `Bearer ${idToken}`,
          ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        lastErr = new ProxyBackendUnavailableError(`Non-JSON response from ${url}`);
        continue;
      }
      const data = await resp.json();
      if (resp.status === 401 || resp.status === 403) {
        const msg = data?.error || `Access denied (${resp.status})`;
        if (
          msg.toLowerCase().includes('access denied') ||
          msg.toLowerCase().includes('overseer') ||
          msg.toLowerCase().includes('campus') ||
          msg.toLowerCase().includes('banned')
        ) {
          throw new ProxyAccessDeniedError(msg);
        }
      }
      if (resp.status === 404) {
        throw new ProxyNotFoundError(data?.error || 'Requested resource was not found.');
      }
      if (!resp.ok || data?.success === false) {
        lastErr = new Error(data?.error || `Proxy HTTP ${resp.status}`);
        continue;
      }

      const idx = url.indexOf('/api/');
      const usedBase = idx > 0 ? url.slice(0, idx) : RENDER_BACKEND_URL;
      preferredWorkingBase = usedBase;
      return { json: data, usedBase };
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (err instanceof ProxyAccessDeniedError || err instanceof ProxyNotFoundError) {
        throw err;
      }
      lastErr = err;
    }
  }

  throw new ProxyBackendUnavailableError(
    lastErr?.message || 'Admin read-proxy backend is currently unreachable.'
  );
}

function notifyKeySubscribers(key: ProxyResourceKey, data: any): void {
  const subs = subscribersByKey.get(key);
  if (!subs || subs.size === 0) return;
  for (const sub of subs) {
    try {
      sub.callback(data);
    } catch (err) {
      console.error(`[AdminProxyClient] Subscriber error for ${key}:`, err);
    }
  }
}

function emitStatusListeners(): void {
  for (const cb of sseStatusListeners) {
    try {
      cb({ sseMode, metrics: lastMetrics });
    } catch {}
  }
}

function applyCollectionPatchToLocalCache(
  key: ProxyResourceKey,
  op: 'upsert' | 'remove',
  docId: string,
  docData?: Record<string, any>
): void {
  const existing = browserResourceCache.get(key);
  if (!existing || !Array.isArray(existing.data)) return;

  const list = [...existing.data];
  if (op === 'remove') {
    const next = list.filter((item) => item?.id !== docId);
    browserResourceCache.set(key, { data: next, fetchedAt: Date.now() });
    notifyKeySubscribers(key, next);
    return;
  }

  if (op === 'upsert' && docData) {
    const cleanDoc = { ...docData, id: docId };
    const idx = list.findIndex((item) => item?.id === docId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...cleanDoc };
    } else {
      list.unshift(cleanDoc);
    }
    browserResourceCache.set(key, { data: list, fetchedAt: Date.now() });
    notifyKeySubscribers(key, list);
  }
}

function ensureSseConnected(user: User): void {
  sseCurrentUser = user;
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (subscribersByKey.size === 0) return;
  if (activeEventSource || sseConnecting) return;

  sseConnecting = true;
  sseMode = 'connecting';
  emitStatusListeners();

  void (async () => {
    try {
      const { json, usedBase } = await fetchProxyJson(user, '/api/admin/proxy/stream-ticket', {
        method: 'POST',
        timeoutMs: 12_000,
      });
      const ticket = String(json?.ticket || '').trim();
      if (!ticket || subscribersByKey.size === 0) {
        sseConnecting = false;
        sseMode = 'offline';
        emitStatusListeners();
        return;
      }

      const streamUrl = `${usedBase}/api/admin/proxy/events?ticket=${encodeURIComponent(ticket)}`;
      const es = new EventSource(streamUrl);
      activeEventSource = es;

      es.addEventListener('connected', (evt: MessageEvent) => {
        sseConnecting = false;
        sseReconnectAttempts = 0;
        sseMode = 'connected';
        try {
          const payload = JSON.parse(evt.data);
          if (payload?.mode && lastMetrics) {
            lastMetrics = { ...lastMetrics, mode: payload.mode };
          }
        } catch {}
        emitStatusListeners();
      });

      es.addEventListener('resource_patch', (evt: MessageEvent) => {
        try {
          const payload = JSON.parse(evt.data);
          const key = payload?.key as ProxyResourceKey;
          if (!key) return;
          applyCollectionPatchToLocalCache(key, payload.op, payload.id, payload.doc);
        } catch {}
      });

      es.addEventListener('system_doc', (evt: MessageEvent) => {
        try {
          const payload = JSON.parse(evt.data);
          const key = payload?.key as ProxyResourceKey;
          if (!key) return;
          browserResourceCache.set(key, { data: payload.doc ?? null, fetchedAt: Date.now() });
          notifyKeySubscribers(key, payload.doc ?? null);
        } catch {}
      });

      es.addEventListener('resource_invalidate', (evt: MessageEvent) => {
        try {
          const payload = JSON.parse(evt.data);
          const key = payload?.key as ProxyResourceKey;
          if (!key || !sseCurrentUser) return;
          const subs = subscribersByKey.get(key);
          if (!subs || subs.size === 0) {
            browserResourceCache.delete(key);
            return;
          }
          const wantsFull = Array.from(subs).some((s) => !s.summary);
          void fetchProxiedResource(sseCurrentUser, key, {
            bypassBrowserCache: true,
            summary: !wantsFull,
          })
            .then((fresh) => {
              browserResourceCache.set(key, { data: fresh, fetchedAt: Date.now() });
              notifyKeySubscribers(key, fresh);
            })
            .catch(() => {});
        } catch {}
      });

      es.onerror = () => {
        sseConnecting = false;
        try {
          es.close();
        } catch {}
        if (activeEventSource === es) {
          activeEventSource = null;
        }
        sseMode = 'offline';
        emitStatusListeners();

        if (subscribersByKey.size > 0 && sseCurrentUser) {
          if (sseReconnectTimer) clearTimeout(sseReconnectTimer);
          const delayMs = Math.min(30_000, 2000 * Math.pow(1.6, sseReconnectAttempts));
          sseReconnectAttempts += 1;
          sseReconnectTimer = setTimeout(() => {
            sseReconnectTimer = null;
            if (sseCurrentUser && subscribersByKey.size > 0) {
              ensureSseConnected(sseCurrentUser);
            }
          }, delayMs);
        }
      };
    } catch {
      sseConnecting = false;
      sseMode = 'offline';
      emitStatusListeners();
    }
  })();
}

function teardownSseIfIdle(): void {
  if (subscribersByKey.size > 0) return;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (activeEventSource) {
    try {
      activeEventSource.close();
    } catch {}
    activeEventSource = null;
  }
  sseConnecting = false;
  sseMode = 'offline';
  emitStatusListeners();
}

export async function bootstrapAdminResources(
  user: User,
  keys: ProxyResourceKey[],
  options?: {
    summaryProposals?: boolean;
    summaryNotes?: boolean;
    refresh?: boolean;
    bypassBrowserCache?: boolean;
  }
): Promise<Record<string, any>> {
  const uniqueKeys = Array.from(new Set(keys));
  const result: Record<string, any> = {};
  const missingKeys: ProxyResourceKey[] = [];

  if (!options?.refresh && !options?.bypassBrowserCache) {
    for (const k of uniqueKeys) {
      const cached = browserResourceCache.get(k);
      if (cached) {
        result[k] = cached.data;
      } else {
        missingKeys.push(k);
      }
    }
  } else {
    missingKeys.push(...uniqueKeys);
  }

  if (missingKeys.length === 0) {
    return result;
  }

  const reqKey = `bootstrap:${missingKeys.join(',')}:${options?.summaryProposals !== false ? 1 : 0}:${options?.summaryNotes ? 1 : 0}`;
  const existingReq = inFlightRequests.get(reqKey);
  if (existingReq) {
    const fetched = await existingReq;
    return { ...result, ...fetched };
  }

  const p = (async () => {
    const qs = new URLSearchParams({
      keys: missingKeys.join(','),
      summaryProposals: options?.summaryProposals === false ? '0' : '1',
      ...(options?.summaryNotes ? { summaryNotes: '1' } : {}),
      ...(options?.refresh ? { refresh: '1' } : {}),
    });
    const { json } = await fetchProxyJson(user, `/api/admin/proxy/bootstrap?${qs.toString()}`);
    if (json?.proxyMetrics) {
      lastMetrics = json.proxyMetrics;
      emitStatusListeners();
    }
    const fetchedMap = (json?.resources || {}) as Record<string, any>;
    const now = Date.now();
    for (const [k, val] of Object.entries(fetchedMap)) {
      browserResourceCache.set(k, { data: val, fetchedAt: now });
    }
    return fetchedMap;
  })().finally(() => {
    inFlightRequests.delete(reqKey);
  });

  inFlightRequests.set(reqKey, p);
  const fetched = await p;
  return { ...result, ...fetched };
}

export async function fetchProxiedResource<T = any>(
  user: User,
  key: ProxyResourceKey,
  options?: {
    summary?: boolean;
    status?: string;
    sheetId?: string;
    university?: string;
    refresh?: boolean;
    bypassBrowserCache?: boolean;
  }
): Promise<T> {
  const hasFilter = Boolean(options?.status || options?.sheetId || options?.university || options?.summary);
  if (!hasFilter && !options?.refresh && !options?.bypassBrowserCache) {
    const cached = browserResourceCache.get(key);
    if (cached) {
      return cached.data as T;
    }
  }

  const qs = new URLSearchParams();
  if (options?.summary) qs.set('summary', '1');
  if (options?.status) qs.set('status', options.status);
  if (options?.sheetId) qs.set('sheetId', options.sheetId);
  if (options?.university) qs.set('university', options.university);
  if (options?.refresh) qs.set('refresh', '1');
  const qsStr = qs.toString();
  const path = `/api/admin/proxy/resource/${encodeURIComponent(key)}${qsStr ? `?${qsStr}` : ''}`;

  const existing = inFlightRequests.get(path);
  if (existing) return existing;

  const p = (async () => {
    const { json } = await fetchProxyJson(user, path);
    if (!hasFilter) {
      browserResourceCache.set(key, { data: json.data, fetchedAt: Date.now() });
    }
    return json.data as T;
  })().finally(() => {
    inFlightRequests.delete(path);
  });

  inFlightRequests.set(path, p);
  return p;
}

export async function fetchProxiedDoc<T = any>(
  user: User,
  collectionName: string,
  docId: string
): Promise<T> {
  const path = `/api/admin/proxy/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const { json } = await fetchProxyJson(user, path);
  return json.doc as T;
}

export async function fetchProxiedDocOrNull<T = any>(
  user: User,
  collectionName: string,
  docId: string
): Promise<T | null> {
  try {
    return await fetchProxiedDoc<T>(user, collectionName, docId);
  } catch (err: any) {
    if (err instanceof ProxyNotFoundError) return null;
    throw err;
  }
}

export async function fetchProxiedVideoQuestions(user: User, noteId: string): Promise<any[]> {
  const { json } = await fetchProxyJson(
    user,
    `/api/admin/proxy/video-questions/${encodeURIComponent(noteId)}`
  );
  return Array.isArray(json.items) ? json.items : [];
}

export async function lookupProxiedUser(
  user: User,
  criteria: { email?: string; studentId?: string; uid?: string }
): Promise<any | null> {
  try {
    const { json } = await fetchProxyJson(user, '/api/admin/proxy/users/lookup', {
      method: 'POST',
      body: criteria,
    });
    return json.user || null;
  } catch (err: any) {
    if (err instanceof ProxyAccessDeniedError) throw err;
    if (err instanceof ProxyNotFoundError) return null;
    if (String(err?.message || '').includes('not found')) return null;
    throw err;
  }
}

export function subscribeProxiedResource<T = any>(
  user: User,
  key: ProxyResourceKey,
  callback: (data: T) => void,
  options?: {
    summary?: boolean;
    onError?: (err: Error) => void;
    onCachedData?: T;
  }
): () => void {
  const id = nextSubId++;
  const sub: ResourceSubscriber = { id, key, summary: options?.summary, callback };
  let set = subscribersByKey.get(key);
  if (!set) {
    set = new Set();
    subscribersByKey.set(key, set);
  }
  set.add(sub);

  const cached = browserResourceCache.get(key);
  if (cached) {
    callback(cached.data as T);
  } else {
    void fetchProxiedResource<T>(user, key, { summary: options?.summary })
      .then((data) => {
        if (!hasSubscriber(key, id)) return;
        browserResourceCache.set(key, { data, fetchedAt: Date.now() });
        callback(data);
      })
      .catch((err) => {
        if (options?.onError) options.onError(err);
      });
  }

  ensureSseConnected(user);

  return () => {
    const cur = subscribersByKey.get(key);
    if (cur) {
      cur.delete(sub);
      if (cur.size === 0) {
        subscribersByKey.delete(key);
      }
    }
    teardownSseIfIdle();
  };
}

function hasSubscriber(key: ProxyResourceKey, id: number): boolean {
  const cur = subscribersByKey.get(key);
  if (!cur) return false;
  for (const s of cur) {
    if (s.id === id) return true;
  }
  return false;
}

export async function notifyProxiedMutation(user: User, ops: MutationOp[]): Promise<void> {
  if (!ops || ops.length === 0) return;

  // 1. Optimistically patch browser RAM cache & subscribers immediately
  for (const opItem of ops) {
    if (opItem.key.startsWith('system:')) {
      if (opItem.op === 'upsert' && opItem.docData) {
        browserResourceCache.set(opItem.key, {
          data: { id: opItem.key.slice('system:'.length), ...opItem.docData },
          fetchedAt: Date.now(),
        });
        notifyKeySubscribers(opItem.key, browserResourceCache.get(opItem.key)?.data);
      } else {
        browserResourceCache.delete(opItem.key);
      }
    } else if (opItem.op === 'invalidate') {
      browserResourceCache.delete(opItem.key);
    } else if (opItem.docId) {
      applyCollectionPatchToLocalCache(
        opItem.key,
        opItem.op,
        opItem.docId,
        opItem.docData || undefined
      );
    }
  }

  // 2. Notify Render server so Render RAM + all other connected admin SSE streams update with 0 reads
  try {
    await fetchProxyJson(user, '/api/admin/proxy/mutate-notify', {
      method: 'POST',
      body: { ops },
      timeoutMs: 8000,
    });
  } catch {
    // Best-effort; server TTL or live onSnapshot will still stay consistent
  }
}

export function clearBrowserProxyCache(key?: ProxyResourceKey): void {
  if (key) {
    browserResourceCache.delete(key);
  } else {
    browserResourceCache.clear();
  }
}

export function subscribeProxyStatus(
  cb: (status: { sseMode: string; metrics: ProxyMetricsSnapshot | null }) => void
): () => void {
  sseStatusListeners.add(cb);
  cb({ sseMode, metrics: lastMetrics });
  return () => {
    sseStatusListeners.delete(cb);
  };
}
