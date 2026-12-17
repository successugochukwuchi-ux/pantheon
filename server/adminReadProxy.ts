import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit as fsLimit,
  orderBy as fsOrderBy,
  query,
  where as fsWhere,
} from 'firebase/firestore';
import { serverDb, ensureServerFirestoreAuth, getFirebaseProjectConfig } from './firebaseServer.js';
import {
  getAdminFirestore,
  getAdminSdkStatus,
  isCredentialOrIamError,
  markAdminFirestoreError,
  serializeAdminDocData,
} from './firebaseAdmin.js';
import {
  fromFirestoreFields,
  firestoreRestGetDoc,
  getFirestoreRestBase,
} from './mcpFeedSync.js';
import {
  isAdminProfileEligible,
  normalizeCampus,
  verifyFirebaseIdToken,
} from './mcpStore.js';
import type { UserProfile } from '../src/types/index.js';

export type ProxyCollectionKey =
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
  | 'reports';

export type ProxySystemDocKey =
  | 'system:config'
  | 'system:promo'
  | 'system:stats'
  | 'system:telegram'
  | 'system:hermes'
  | 'system:magicNote'
  | 'system:mobile'
  | 'system:takano_pay'
  | 'system:webrtc';

export type ProxyResourceKey = ProxyCollectionKey | ProxySystemDocKey;

export type ServerInternalCollectionKey =
  | ProxyCollectionKey
  | 'mcp_token_verifiers'
  | 'mcp_oauth_clients'
  | 'mcp_scope_feeds';

export type ServerWatcherKey = ServerInternalCollectionKey | ProxySystemDocKey;

export interface ProxyAdminActor {
  uid: string;
  email: string;
  username: string;
  level: '4' | '5';
  isOverseer: boolean;
  campus: string;
  idToken: string;
}

export interface StoredDoc extends Record<string, any> {
  id: string;
}

const STREAM_TICKET_SECRET =
  (process.env.MCP_TOKEN_SECRET && process.env.MCP_TOKEN_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');

const VALID_COLLECTION_KEYS = new Set<ProxyCollectionKey>([
  'courses',
  'notes',
  'questionSheets',
  'questions',
  'universities',
  'disciplines',
  'mcp_proposals',
  'mcp_tokens',
  'mcp_audit_logs',
  'announcements',
  'news',
  'activationCodes',
  'feedback',
  'app_versions',
  'priceHistory',
  'cbt_sessions',
  'credentialSets',
  'payment_orders',
  'colodge_withdrawal_requests',
  'users_recent',
  'users_screenshot',
  'users',
  'seasons',
  'reports',
]);

const VALID_SYSTEM_KEYS = new Set<ProxySystemDocKey>([
  'system:config',
  'system:promo',
  'system:stats',
  'system:telegram',
  'system:hermes',
  'system:magicNote',
  'system:mobile',
  'system:takano_pay',
  'system:webrtc',
]);

const OVERSEER_ONLY_KEYS = new Set<ProxyResourceKey>([
  'payment_orders',
  'colodge_withdrawal_requests',
  'users_screenshot',
  'priceHistory',
]);

// Collections readable via anonymous serverDb under firestore.rules
const SERVER_DB_READABLE_KEYS = new Set<ProxyResourceKey>([
  'courses',
  'notes',
  'questionSheets',
  'questions',
  'universities',
  'disciplines',
  'announcements',
  'news',
  'app_versions',
  'cbt_sessions',
  'seasons',
  'system:config',
  'system:promo',
  'system:stats',
  'system:telegram',
  'system:hermes',
  'system:magicNote',
  'system:mobile',
  'system:webrtc',
]);

// Collections whose docs must be filtered by campus (`At`) for Level 4 admins
const DIRECT_CAMPUS_SCOPED_COLLECTIONS = new Set<ProxyCollectionKey>([
  'courses',
  'mcp_proposals',
  'mcp_tokens',
  'mcp_audit_logs',
  'announcements',
  'news',
  'activationCodes',
  'feedback',
  'credentialSets',
  'users',
  'users_recent',
  'payment_orders',
  'colodge_withdrawal_requests',
  'reports',
]);

// Collections where `At` may be absent and inherited from courseId -> course.At
const COURSE_INHERITED_CAMPUS_COLLECTIONS = new Set<ProxyCollectionKey>([
  'notes',
  'questionSheets',
  'questions',
  'cbt_sessions',
]);

// Fallback cache TTLs when Admin SDK onSnapshot isn't active
const COLLECTION_TTL_MS: Record<ProxyCollectionKey, number> = {
  courses: 10 * 60_000,
  notes: 10 * 60_000,
  questionSheets: 10 * 60_000,
  questions: 10 * 60_000,
  universities: 15 * 60_000,
  disciplines: 15 * 60_000,
  mcp_proposals: 5 * 60_000,
  mcp_tokens: 5 * 60_000,
  mcp_audit_logs: 3 * 60_000,
  announcements: 5 * 60_000,
  news: 5 * 60_000,
  activationCodes: 5 * 60_000,
  feedback: 5 * 60_000,
  app_versions: 10 * 60_000,
  priceHistory: 10 * 60_000,
  cbt_sessions: 10 * 60_000,
  credentialSets: 10 * 60_000,
  payment_orders: 5 * 60_000,
  colodge_withdrawal_requests: 5 * 60_000,
  users_recent: 10 * 60_000,
  users_screenshot: 5 * 60_000,
  users: 5 * 60_000,
  seasons: 10 * 60_000,
  reports: 5 * 60_000,
};

const SYSTEM_DOC_TTL_MS = 5 * 60_000;
const LISTENER_IDLE_CLEANUP_MS = 45 * 60_000;
const HEAVY_LISTENER_IDLE_CLEANUP_MS = 8 * 60_000;
const MOBILE_SYNC_SHORT_TTL_MS = 2 * 60_000;
const RENDER_RSS_SOFT_LIMIT_BYTES = 310 * 1024 * 1024;
const PROFILE_AUTH_CACHE_TTL_MS = 5 * 60_000;

const HEAVY_WATCHER_KEYS = new Set<ServerWatcherKey>([
  'notes',
  'questions',
  'questionSheets',
  'mcp_proposals',
  'users',
]);

interface SseSubscriber {
  id: string;
  uid: string;
  isOverseer: boolean;
  campus: string;
  subscribedKeys: Set<string>;
  wantsSummaryProposals: boolean;
  wantsSummaryNotes: boolean;
  res: Response;
  connectedAt: number;
}

interface LiveWatcherState {
  key: ServerWatcherKey;
  docsMap: Map<string, StoredDoc>;
  systemDoc: StoredDoc | null;
  ready: boolean;
  unsubscribe: () => void;
  lastAccessedAt: number;
  readyPromise: Promise<void>;
}

interface CachedSlice {
  scopeKey: string; // 'ALL' or 'campus:<uni>'
  items: StoredDoc[];
  systemDoc?: StoredDoc | null;
  fetchedAt: number;
  expiresAt: number;
}

export function isValidProxyResourceKey(val: string): val is ProxyResourceKey {
  return (
    VALID_COLLECTION_KEYS.has(val as ProxyCollectionKey) ||
    VALID_SYSTEM_KEYS.has(val as ProxySystemDocKey)
  );
}

function isSystemKey(key: ProxyResourceKey): key is ProxySystemDocKey {
  return key.startsWith('system:');
}

export function projectProposalSummary(p: StoredDoc): StoredDoc {
  const payload = p.proposedPayload && typeof p.proposedPayload === 'object' ? p.proposedPayload : {};
  const before = p.beforeSnapshot && typeof p.beforeSnapshot === 'object' ? p.beforeSnapshot : null;
  const diff = p.diffSummary && typeof p.diffSummary === 'object' ? { ...p.diffSummary } : undefined;
  if (diff && 'plxPreview' in diff) {
    diff.plxPreviewLength = typeof diff.plxPreview === 'string' ? diff.plxPreview.length : 0;
    delete diff.plxPreview;
  }

  const compactPayload: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'content' || k === 'questions' || k === 'changedQuestions') continue;
    compactPayload[k] = v;
  }
  const contentLen = typeof payload.content === 'string' ? payload.content.length : 0;
  const questionsCount = Array.isArray(payload.changedQuestions)
    ? payload.changedQuestions.length
    : Array.isArray(payload.questions)
      ? payload.questions.length
      : 0;

  return {
    id: p.id,
    actionType: p.actionType,
    targetCollection: p.targetCollection,
    ...(p.targetDocId ? { targetDocId: p.targetDocId } : {}),
    courseId: p.courseId,
    courseCode: p.courseCode,
    courseTitle: p.courseTitle,
    At: p.At,
    status: p.status,
    rationale: p.rationale,
    baseHash: p.baseHash,
    serverIntegrity: p.serverIntegrity,
    createdByTokenId: p.createdByTokenId,
    createdByTokenLabel: p.createdByTokenLabel,
    createdByAdminUid: p.createdByAdminUid,
    createdByAdminName: p.createdByAdminName,
    createdByAdminLevel: p.createdByAdminLevel,
    ...(p.lastEditedByTokenId ? { lastEditedByTokenId: p.lastEditedByTokenId } : {}),
    ...(p.lastEditedByTokenLabel ? { lastEditedByTokenLabel: p.lastEditedByTokenLabel } : {}),
    ...(p.lastEditedByAdminUid ? { lastEditedByAdminUid: p.lastEditedByAdminUid } : {}),
    ...(p.lastEditedByAdminName ? { lastEditedByAdminName: p.lastEditedByAdminName } : {}),
    ...(p.revisionCount !== undefined ? { revisionCount: p.revisionCount } : {}),
    createdAt: p.createdAt,
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    ...(p.reviewedByUid ? { reviewedByUid: p.reviewedByUid } : {}),
    ...(p.reviewedByName ? { reviewedByName: p.reviewedByName } : {}),
    ...(p.reviewedAt ? { reviewedAt: p.reviewedAt } : {}),
    ...(p.reviewReason ? { reviewReason: p.reviewReason } : {}),
    ...(p.appliedTargetId ? { appliedTargetId: p.appliedTargetId } : {}),
    ...(p.verificationReport ? { verificationReport: p.verificationReport } : {}),
    ...(diff ? { diffSummary: diff } : {}),
    proposedPayload: compactPayload,
    ...(before
      ? {
          beforeSnapshot: {
            ...(before.title ? { title: before.title } : {}),
            ...(before.type ? { type: before.type } : {}),
            ...(before.updatedAt ? { updatedAt: before.updatedAt } : {}),
          },
        }
      : {}),
    _summaryOnly: true,
    _meta: {
      contentLength: contentLen,
      questionsCount,
    },
  };
}

export function projectNoteSummary(n: StoredDoc): StoredDoc {
  const { content, ...rest } = n;
  return {
    ...rest,
    _summaryOnly: true,
    contentLength: typeof content === 'string' ? content.length : 0,
  };
}

export function sanitizeSystemDocForActor(
  key: ProxySystemDocKey,
  docData: StoredDoc | null,
  isOverseer: boolean
): StoredDoc | null {
  if (!docData) return null;
  if (isOverseer) return { ...docData };
  const clone = { ...docData };
  if (key === 'system:takano_pay') {
    delete clone.imapPassword;
    delete clone.llmApiKey;
    delete clone.imapUser;
  } else if (key === 'system:webrtc') {
    delete clone.password;
    delete clone.username;
  }
  return clone;
}

class AdminReadProxyEngine {
  private liveWatchers = new Map<ServerWatcherKey, LiveWatcherState>();
  private fallbackCache = new Map<string, CachedSlice>(); // key = `${resourceKey}::${scopeKey}`
  private inFlight = new Map<string, Promise<any>>();
  private subcollectionCache = new Map<string, { items: StoredDoc[]; expiresAt: number }>();
  private singleDocCache = new Map<string, { doc: StoredDoc | null; expiresAt: number }>();
  private userLookupCache = new Map<string, { doc: StoredDoc | null; expiresAt: number }>();
  private questionsBySheetIndex = new Map<string, StoredDoc[]>();
  private questionsIndexDirty = true;

  // Auth profile cache so repeated proxy calls/navigation don't re-read users/{uid} every second
  private adminProfileCache = new Map<
    string,
    { actor: Omit<ProxyAdminActor, 'idToken'>; expiresAt: number }
  >();

  // SSE stream subscribers + one-time tickets
  private sseClients = new Map<string, SseSubscriber>();
  private usedTickets = new Map<string, number>();

  // Metrics
  private metrics = {
    firestoreLiveReads: 0,
    firestoreListenerUpdates: 0,
    proxyRequestsServed: 0,
    proxyCacheHits: 0,
    estimatedReadsSaved: 0,
    sseEventsBroadcast: 0,
    mutationsPatched: 0,
  };

  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    if (typeof setInterval === 'function') {
      this.idleTimer = setInterval(() => {
        this.cleanupIdleState();
      }, 60_000);
      if (typeof (this.idleTimer as any).unref === 'function') {
        (this.idleTimer as any).unref();
      }
    }
  }

  private cleanupIdleState(): void {
    const now = Date.now();
    for (const [jti, exp] of this.usedTickets.entries()) {
      if (exp < now) this.usedTickets.delete(jti);
    }
    for (const [uid, entry] of this.adminProfileCache.entries()) {
      if (entry.expiresAt < now) this.adminProfileCache.delete(uid);
    }
    for (const [k, entry] of this.userLookupCache.entries()) {
      if (entry.expiresAt < now) this.userLookupCache.delete(k);
    }
    for (const [k, entry] of this.singleDocCache.entries()) {
      if (entry.expiresAt < now) this.singleDocCache.delete(k);
    }
    for (const [k, entry] of this.subcollectionCache.entries()) {
      if (entry.expiresAt < now) this.subcollectionCache.delete(k);
    }
    for (const [slotKey, entry] of this.fallbackCache.entries()) {
      if (entry.expiresAt < now) this.fallbackCache.delete(slotKey);
    }
    if (this.sseClients.size === 0) {
      for (const [key, watcher] of this.liveWatchers.entries()) {
        const idleLimit = HEAVY_WATCHER_KEYS.has(key)
          ? HEAVY_LISTENER_IDLE_CLEANUP_MS
          : LISTENER_IDLE_CLEANUP_MS;
        if (now - watcher.lastAccessedAt > idleLimit) {
          try {
            watcher.unsubscribe();
          } catch {}
          this.liveWatchers.delete(key);
        }
      }
    }

    // Protect Render 512MB RAM tier from spinning down / OOMing under heavy snapshot retention
    const rss = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
    if (rss > RENDER_RSS_SOFT_LIMIT_BYTES) {
      this.subcollectionCache.clear();
      this.questionsBySheetIndex.clear();
      this.questionsIndexDirty = true;
      for (const slotKey of Array.from(this.fallbackCache.keys())) {
        const resourceKey = slotKey.split('::')[0] as ServerWatcherKey;
        if (HEAVY_WATCHER_KEYS.has(resourceKey) || slotKey.startsWith('mobile_sync::')) {
          this.fallbackCache.delete(slotKey);
        }
      }
      if (this.sseClients.size === 0) {
        for (const key of Array.from(this.liveWatchers.keys())) {
          if (HEAVY_WATCHER_KEYS.has(key)) {
            const watcher = this.liveWatchers.get(key);
            if (watcher) {
              try {
                watcher.unsubscribe();
              } catch {}
              this.liveWatchers.delete(key);
            }
          }
        }
      }
    }
  }

  getMetrics() {
    const adminStatus = getAdminSdkStatus();
    const activeWatchers: Record<string, { docsCount: number; ready: boolean }> = {};
    for (const [k, w] of this.liveWatchers.entries()) {
      activeWatchers[k] = {
        docsCount: isSystemKey(k) ? (w.systemDoc ? 1 : 0) : w.docsMap.size,
        ready: w.ready,
      };
    }

    const warmFallbackSlots: Array<{ key: string; scope: string; count: number; ttlRemainingMs: number }> = [];
    const now = Date.now();
    for (const [slotKey, entry] of this.fallbackCache.entries()) {
      if (entry.expiresAt > now) {
        const [resourceKey, scopeKey] = slotKey.split('::');
        warmFallbackSlots.push({
          key: resourceKey,
          scope: scopeKey,
          count: entry.systemDoc ? 1 : entry.items.length,
          ttlRemainingMs: entry.expiresAt - now,
        });
      }
    }

    return {
      mode: adminStatus.firestoreEnabled ? 'firebase-admin-live' : 'shared-ram-cache',
      adminSdk: adminStatus,
      activeSseClients: this.sseClients.size,
      activeLiveWatchers: activeWatchers,
      warmFallbackSlots,
      counters: { ...this.metrics },
    };
  }

  invalidateAdminProfileCache(uid?: string): void {
    if (uid) {
      this.adminProfileCache.delete(uid);
    } else {
      this.adminProfileCache.clear();
    }
  }

  async resolveAdminActor(idToken: string): Promise<ProxyAdminActor> {
    const cleanToken = String(idToken || '').trim();
    if (!cleanToken) {
      const err: any = new Error('Missing Authorization: Bearer token.');
      err.statusCode = 401;
      throw err;
    }

    const verified = await verifyFirebaseIdToken(cleanToken);
    const now = Date.now();
    const cached = this.adminProfileCache.get(verified.uid);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return { ...cached.actor, idToken: cleanToken };
    }

    let profile: UserProfile | null = null;
    // Check live 'users' watcher first if already running
    const usersWatcher = this.liveWatchers.get('users');
    if (usersWatcher?.ready && usersWatcher.docsMap.has(verified.uid)) {
      profile = usersWatcher.docsMap.get(verified.uid) as unknown as UserProfile;
    }

    if (!profile) {
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection('users').doc(verified.uid).get();
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists) {
            profile = serializeAdminDocData({ id: snap.id, ...snap.data() }) as UserProfile;
          }
        } catch (err: any) {
          if (isCredentialOrIamError(err)) {
            markAdminFirestoreError(err);
          } else {
            throw err;
          }
        }
      }
    }

    if (!profile) {
      await ensureServerFirestoreAuth();
      const snap = await getDoc(doc(serverDb, 'users', verified.uid));
      this.metrics.firestoreLiveReads += 1;
      if (snap.exists()) {
        profile = snap.data() as UserProfile;
      }
    }

    if (!profile) {
      const err: any = new Error('Admin user profile not found.');
      err.statusCode = 403;
      throw err;
    }

    const eligibility = isAdminProfileEligible(profile, verified.email);
    if (!eligibility.eligible || !eligibility.level) {
      const err: any = new Error(
        'Access denied: only active Level 4 or Level 5 administrators may access the Admin Proxy.'
      );
      err.statusCode = 403;
      throw err;
    }

    const actorBase: Omit<ProxyAdminActor, 'idToken'> = {
      uid: verified.uid,
      email: verified.email || profile.email || '',
      username: profile.username || profile.email || verified.uid,
      level: eligibility.level,
      isOverseer: eligibility.isOverseer,
      campus: eligibility.campus,
    };

    this.adminProfileCache.set(verified.uid, {
      actor: actorBase,
      expiresAt: now + PROFILE_AUTH_CACHE_TTL_MS,
    });

    return { ...actorBase, idToken: cleanToken };
  }

  issueStreamTicket(actor: ProxyAdminActor): { ticket: string; expiresInSeconds: number } {
    const exp = Date.now() + 60_000;
    const jti = crypto.randomBytes(12).toString('hex');
    const payload = Buffer.from(
      JSON.stringify({
        uid: actor.uid,
        isOverseer: actor.isOverseer,
        campus: actor.campus,
        exp,
        jti,
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', STREAM_TICKET_SECRET)
      .update(payload)
      .digest('base64url');
    return {
      ticket: `${payload}.${sig}`,
      expiresInSeconds: 60,
    };
  }

  verifyAndConsumeStreamTicket(ticket: string): {
    uid: string;
    isOverseer: boolean;
    campus: string;
  } {
    const parts = String(ticket || '').trim().split('.');
    if (parts.length !== 2) {
      throw new Error('Invalid stream ticket format.');
    }
    const [payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', STREAM_TICKET_SECRET)
      .update(payloadB64)
      .digest();
    let incomingSig: Buffer;
    try {
      incomingSig = Buffer.from(sigB64, 'base64url');
    } catch {
      throw new Error('Malformed stream ticket signature.');
    }
    if (
      incomingSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(incomingSig, expectedSig)
    ) {
      throw new Error('Invalid stream ticket signature.');
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed?.uid || !parsed?.exp || !parsed?.jti) {
      throw new Error('Incomplete stream ticket payload.');
    }
    if (Date.now() > Number(parsed.exp)) {
      throw new Error('Stream ticket expired.');
    }
    if (this.usedTickets.has(parsed.jti)) {
      throw new Error('Stream ticket has already been redeemed.');
    }
    this.usedTickets.set(parsed.jti, Number(parsed.exp));
    return {
      uid: String(parsed.uid),
      isOverseer: Boolean(parsed.isOverseer),
      campus: normalizeCampus(parsed.campus),
    };
  }

  private async getCourseUniLookup(actor?: ProxyAdminActor): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    // 1. Check live courses watcher
    const liveCourses = this.liveWatchers.get('courses');
    if (liveCourses?.ready) {
      for (const c of liveCourses.docsMap.values()) {
        map.set(c.id, normalizeCampus(c.At));
      }
      return map;
    }
    // 2. Check fallback cache ('ALL' first, or actor's campus slice)
    const now = Date.now();
    const allCached = this.fallbackCache.get('courses::ALL');
    if (allCached && allCached.expiresAt > now) {
      for (const c of allCached.items) {
        map.set(c.id, normalizeCampus(c.At));
      }
      return map;
    }
    // 3. If actor provided, load courses into shared cache cleanly
    if (actor) {
      const courses = await this.getCollectionRaw('courses', actor).catch(() => [] as StoredDoc[]);
      for (const c of courses) {
        map.set(c.id, normalizeCampus(c.At));
      }
    }
    return map;
  }

  private filterItemsForScope(
    key: ProxyCollectionKey,
    items: StoredDoc[],
    targetCampus: string | null,
    courseUniMap: Map<string, string>
  ): StoredDoc[] {
    if (!targetCampus) return items;
    if (DIRECT_CAMPUS_SCOPED_COLLECTIONS.has(key)) {
      return items.filter((item) => normalizeCampus(item.At) === targetCampus);
    }
    if (COURSE_INHERITED_CAMPUS_COLLECTIONS.has(key)) {
      return items.filter((item) => {
        const directAt = item.At ? normalizeCampus(item.At) : '';
        if (directAt) return directAt === targetCampus;
        const fromCourse = item.courseId ? courseUniMap.get(String(item.courseId)) : undefined;
        return (fromCourse || 'futo') === targetCampus;
      });
    }
    return items;
  }

  private itemBelongsToCampus(
    key: ProxyCollectionKey,
    item: StoredDoc,
    targetCampus: string,
    courseUniMap: Map<string, string>
  ): boolean {
    if (DIRECT_CAMPUS_SCOPED_COLLECTIONS.has(key)) {
      return normalizeCampus(item.At) === targetCampus;
    }
    if (COURSE_INHERITED_CAMPUS_COLLECTIONS.has(key)) {
      const directAt = item.At ? normalizeCampus(item.At) : '';
      if (directAt) return directAt === targetCampus;
      const fromCourse = item.courseId ? courseUniMap.get(String(item.courseId)) : undefined;
      return (fromCourse || 'futo') === targetCampus;
    }
    return true;
  }

  private sortItems(key: ProxyCollectionKey, items: StoredDoc[]): StoredDoc[] {
    const copy = [...items];
    if (key === 'mcp_proposals') {
      copy.sort((a, b) =>
        String(b.updatedAt || b.createdAt || '').localeCompare(
          String(a.updatedAt || a.createdAt || '')
        )
      );
    } else if (key === 'mcp_tokens' || key === 'mcp_audit_logs' || key === 'app_versions') {
      copy.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    } else if (key === 'priceHistory') {
      copy.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    } else if (key === 'courses') {
      copy.sort((a, b) => String(a.code || '').localeCompare(String(b.code || '')));
    } else if (key === 'announcements' || key === 'news' || key === 'feedback' || key === 'reports') {
      copy.sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    }
    return copy;
  }

  private startLiveWatcher(key: ServerWatcherKey): LiveWatcherState | null {
    const existing = this.liveWatchers.get(key);
    if (existing) {
      existing.lastAccessedAt = Date.now();
      return existing;
    }

    const adminDb = getAdminFirestore();
    if (!adminDb) return null;

    let resolveReady!: () => void;
    let rejectReady!: (err: any) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const state: LiveWatcherState = {
      key,
      docsMap: new Map<string, StoredDoc>(),
      systemDoc: null,
      ready: false,
      unsubscribe: () => {},
      lastAccessedAt: Date.now(),
      readyPromise,
    };

    try {
      if (isSystemKey(key)) {
        const docId = key.slice('system:'.length);
        const docRef = adminDb.collection('system').doc(docId);
        let initialSettled = false;
        state.unsubscribe = docRef.onSnapshot(
          (snap) => {
            state.lastAccessedAt = Date.now();
            const serialized = snap.exists
              ? (serializeAdminDocData({ id: snap.id, ...snap.data() }) as StoredDoc)
              : null;
            state.systemDoc = serialized;
            if (!initialSettled) {
              initialSettled = true;
              state.ready = true;
              this.metrics.firestoreLiveReads += 1;
              resolveReady();
            } else {
              this.metrics.firestoreListenerUpdates += 1;
              void this.broadcastSystemUpdate(key, serialized);
            }
          },
          (err) => {
            markAdminFirestoreError(err);
            this.liveWatchers.delete(key);
            try {
              state.unsubscribe();
            } catch {}
            if (!initialSettled) {
              initialSettled = true;
              rejectReady(err);
            }
          }
        );
      } else {
        const colRef = this.buildAdminQuery(adminDb, key);
        let initialSettled = false;
        state.unsubscribe = colRef.onSnapshot(
          (snap) => {
            state.lastAccessedAt = Date.now();
            if (!initialSettled) {
              initialSettled = true;
              state.docsMap.clear();
              for (const d of snap.docs) {
                state.docsMap.set(
                  d.id,
                  serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc
                );
              }
              if (key === 'questions') {
                this.questionsIndexDirty = true;
              }
              state.ready = true;
              this.metrics.firestoreLiveReads += Math.max(1, snap.docs.length);
              resolveReady();
              return;
            }

            const changes = snap.docChanges();
            if (changes.length === 0) return;
            this.metrics.firestoreListenerUpdates += changes.length;

            const patchEvents: Array<{ op: 'upsert' | 'remove'; id: string; doc?: StoredDoc }> = [];
            for (const change of changes) {
              if (change.type === 'removed') {
                state.docsMap.delete(change.doc.id);
                patchEvents.push({ op: 'remove', id: change.doc.id });
              } else {
                const serialized = serializeAdminDocData({
                  id: change.doc.id,
                  ...change.doc.data(),
                }) as StoredDoc;
                state.docsMap.set(change.doc.id, serialized);
                patchEvents.push({ op: 'upsert', id: change.doc.id, doc: serialized });
              }
            }

            if (key === 'questions') {
              this.questionsIndexDirty = true;
            }

            if (!isValidProxyResourceKey(key)) {
              return;
            }

            if (patchEvents.length > 25) {
              void this.broadcastInvalidate(key);
            } else {
              for (const evt of patchEvents) {
                void this.broadcastCollectionPatch(key, evt.op, evt.id, evt.doc);
              }
            }
          },
          (err) => {
            markAdminFirestoreError(err);
            this.liveWatchers.delete(key);
            try {
              state.unsubscribe();
            } catch {}
            if (!initialSettled) {
              initialSettled = true;
              rejectReady(err);
            }
          }
        );
      }
      this.liveWatchers.set(key, state);
      return state;
    } catch (err: any) {
      markAdminFirestoreError(err);
      this.liveWatchers.delete(key);
      return null;
    }
  }

  private buildAdminQuery(adminDb: FirebaseFirestore.Firestore, key: ServerInternalCollectionKey) {
    if (key === 'mcp_audit_logs') {
      return adminDb.collection('mcp_audit_logs').orderBy('createdAt', 'desc').limit(100);
    }
    if (key === 'users_recent') {
      return adminDb.collection('users').orderBy('createdAt', 'desc').limit(50);
    }
    if (key === 'cbt_sessions') {
      return adminDb.collection('cbt_sessions').limit(50);
    }
    if (key === 'users_screenshot') {
      return adminDb.collection('users').where('canTakeScreenshots', '==', true);
    }
    if (key === 'priceHistory') {
      return adminDb.collection('priceHistory').orderBy('updatedAt', 'desc').limit(200);
    }
    if (key === 'app_versions') {
      return adminDb.collection('app_versions').orderBy('createdAt', 'desc').limit(100);
    }
    return adminDb.collection(key);
  }

  private async fetchCollectionViaServerDb(key: ProxyCollectionKey): Promise<StoredDoc[]> {
    await ensureServerFirestoreAuth();
    let qRef: any = collection(serverDb, key);
    if (key === 'cbt_sessions') {
      qRef = query(collection(serverDb, 'cbt_sessions'), fsLimit(50));
    } else if (key === 'app_versions') {
      qRef = query(collection(serverDb, 'app_versions'), fsOrderBy('createdAt', 'desc'), fsLimit(100));
    } else if (key === 'courses' || key === 'notes' || key === 'questionSheets' || key === 'disciplines') {
      qRef = collection(serverDb, key);
    }
    const snap = await getDocs(qRef);
    const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) }) as StoredDoc);
    this.metrics.firestoreLiveReads += Math.max(1, list.length);
    return list;
  }

  private async fetchCollectionViaRest(
    key: ProxyCollectionKey,
    actor: ProxyAdminActor
  ): Promise<StoredDoc[]> {
    const base = getFirestoreRestBase();
    const collectionId =
      key === 'users_recent' || key === 'users_screenshot' ? 'users' : key;

    const runRestQuery = async (structuredQuery: Record<string, any>): Promise<StoredDoc[]> => {
      const resp = await fetch(`${base}:runQuery`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${actor.idToken}`,
        },
        body: JSON.stringify({ structuredQuery }),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(
          `Firestore REST query failed (${key}): ${resp.status} ${errBody.slice(0, 200)}`
        );
      }
      const rows: any[] = await resp.json();
      const docs: StoredDoc[] = [];
      for (const row of rows) {
        if (!row?.document?.name) continue;
        const parts = String(row.document.name).split('/');
        const id = parts[parts.length - 1] || '';
        docs.push({ id, ...fromFirestoreFields(row.document.fields || {}) });
      }
      return docs;
    };

    // Paginated scan for potentially large collections (`mcp_proposals`, `activationCodes`, `notes`, `users`)
    const runPaginatedQuery = async (baseQuery: Record<string, any>, pageSize = 400): Promise<StoredDoc[]> => {
      const all: StoredDoc[] = [];
      let cursorName: string | null = null;
      for (let page = 0; page < 25; page++) {
        const sq: Record<string, any> = {
          ...baseQuery,
          orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
          limit: pageSize,
        };
        if (cursorName) {
          sq.startAt = { values: [{ referenceValue: cursorName }], before: false };
        }
        const resp = await fetch(`${base}:runQuery`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${actor.idToken}`,
          },
          body: JSON.stringify({ structuredQuery: sq }),
        });
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => '');
          throw new Error(
            `Firestore REST paginated query failed (${key}): ${resp.status} ${errBody.slice(0, 200)}`
          );
        }
        const rows: any[] = await resp.json();
        let batchCount = 0;
        let lastName: string | null = null;
        for (const row of rows) {
          if (!row?.document?.name) continue;
          lastName = String(row.document.name);
          const parts = lastName.split('/');
          const id = parts[parts.length - 1] || '';
          all.push({ id, ...fromFirestoreFields(row.document.fields || {}) });
          batchCount++;
        }
        if (batchCount < pageSize || !lastName) break;
        cursorName = lastName;
      }
      return all;
    };

    const campusVariants = Array.from(
      new Set([actor.campus, actor.campus.toUpperCase(), actor.campus.toLowerCase()])
    ).filter(Boolean);

    const campusFilterClause = {
      fieldFilter: {
        field: { fieldPath: 'At' },
        op: 'IN',
        value: { arrayValue: { values: campusVariants.map((c) => ({ stringValue: c })) } },
      },
    };

    let result: StoredDoc[];
    if (key === 'mcp_audit_logs') {
      const sq: Record<string, any> = {
        from: [{ collectionId }],
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
        limit: 100,
      };
      if (!actor.isOverseer) {
        sq.where = campusFilterClause;
      }
      try {
        result = await runRestQuery(sq);
      } catch {
        // Fallback if composite index on (At, createdAt) doesn't exist yet
        const fallbackSq: Record<string, any> = {
          from: [{ collectionId }],
          limit: 100,
        };
        if (!actor.isOverseer) {
          fallbackSq.where = {
            fieldFilter: {
              field: { fieldPath: 'At' },
              op: 'EQUAL',
              value: { stringValue: actor.campus },
            },
          };
        }
        result = await runRestQuery(fallbackSq);
      }
    } else if (key === 'users_recent') {
      const sq: Record<string, any> = {
        from: [{ collectionId: 'users' }],
        limit: 50,
      };
      if (!actor.isOverseer) {
        sq.where = campusFilterClause;
      }
      result = await runRestQuery(sq);
    } else if (key === 'users_screenshot') {
      result = await runRestQuery({
        from: [{ collectionId: 'users' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'canTakeScreenshots' },
            op: 'EQUAL',
            value: { booleanValue: true },
          },
        },
        limit: 300,
      });
    } else if (key === 'priceHistory') {
      result = await runRestQuery({
        from: [{ collectionId }],
        orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'DESCENDING' }],
        limit: 200,
      });
    } else if (!actor.isOverseer && DIRECT_CAMPUS_SCOPED_COLLECTIONS.has(key)) {
      try {
        result = await runRestQuery({
          from: [{ collectionId }],
          where: campusFilterClause,
          limit: 2500,
        });
      } catch {
        result = await runRestQuery({
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'At' },
              op: 'EQUAL',
              value: { stringValue: actor.campus },
            },
          },
          limit: 2500,
        });
      }
    } else {
      result = await runPaginatedQuery({ from: [{ collectionId }] });
    }

    this.metrics.firestoreLiveReads += Math.max(1, result.length);
    return result;
  }

  private async coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, p);
    return p;
  }

  /**
   * Internal collection fetch:
   * 1. Try Firebase Admin SDK shared `onSnapshot` live watcher.
   * 2. Fall back to shared server RAM cache (populated once via `serverDb` or scoped REST).
   */
  private async getCollectionRaw(
    key: ProxyCollectionKey,
    actor: ProxyAdminActor
  ): Promise<StoredDoc[]> {
    // 1. Live Firebase Admin SDK watcher
    const watcher = this.startLiveWatcher(key);
    if (watcher) {
      try {
        await watcher.readyPromise;
        watcher.lastAccessedAt = Date.now();
        const items = Array.from(watcher.docsMap.values());
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += Math.max(1, items.length);
        return items;
      } catch {
        // Admin SDK unavailable — transparently drop to Tier 2 shared RAM cache
      }
    }

    // 2. Fallback Tier 2 Shared RAM Cache
    const now = Date.now();
    // Can read 'ALL' slot if already warm (Level 4 callers get strictly filtered later!)
    const allSlotKey = `${key}::ALL`;
    const allEntry = this.fallbackCache.get(allSlotKey);
    if (allEntry && allEntry.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, allEntry.items.length);
      return allEntry.items;
    }

    const canGlobalServerRead = actor.isOverseer || SERVER_DB_READABLE_KEYS.has(key);
    const scopeKey = canGlobalServerRead ? 'ALL' : `campus:${actor.campus}`;
    const targetSlotKey = `${key}::${scopeKey}`;

    const scopedEntry = this.fallbackCache.get(targetSlotKey);
    if (scopedEntry && scopedEntry.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, scopedEntry.items.length);
      return scopedEntry.items;
    }

    return this.coalesce(`fallback:${targetSlotKey}`, async () => {
      const items = SERVER_DB_READABLE_KEYS.has(key)
        ? await this.fetchCollectionViaServerDb(key)
        : await this.fetchCollectionViaRest(key, actor);

      const ttl = COLLECTION_TTL_MS[key] || 5 * 60_000;
      const tNow = Date.now();
      this.fallbackCache.set(targetSlotKey, {
        scopeKey,
        items,
        fetchedAt: tNow,
        expiresAt: tNow + ttl,
      });
      return items;
    });
  }

  private async getSystemDocRaw(
    key: ProxySystemDocKey,
    actor: ProxyAdminActor
  ): Promise<StoredDoc | null> {
    const docId = key.slice('system:'.length);
    const watcher = this.startLiveWatcher(key);
    if (watcher) {
      try {
        await watcher.readyPromise;
        watcher.lastAccessedAt = Date.now();
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += 1;
        return watcher.systemDoc;
      } catch {}
    }

    const slotKey = `${key}::ALL`;
    const now = Date.now();
    const cached = this.fallbackCache.get(slotKey);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return cached.systemDoc ?? null;
    }

    return this.coalesce(`fallback:${slotKey}`, async () => {
      let result: StoredDoc | null = null;
      if (SERVER_DB_READABLE_KEYS.has(key)) {
        await ensureServerFirestoreAuth();
        const snap = await getDoc(doc(serverDb, 'system', docId));
        this.metrics.firestoreLiveReads += 1;
        if (snap.exists()) {
          result = { id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc;
        }
      } else {
        result = await firestoreRestGetDoc('system', docId, actor.idToken);
        this.metrics.firestoreLiveReads += 1;
      }
      const tNow = Date.now();
      this.fallbackCache.set(slotKey, {
        scopeKey: 'ALL',
        items: [],
        systemDoc: result,
        fetchedAt: tNow,
        expiresAt: tNow + SYSTEM_DOC_TTL_MS,
      });
      return result;
    });
  }

  async getResourceForActor(
    key: ProxyResourceKey,
    actor: ProxyAdminActor,
    options?: {
      summary?: boolean;
      status?: string;
      sheetId?: string;
      university?: string;
      forceRefresh?: boolean;
    }
  ): Promise<{
    key: ProxyResourceKey;
    type: 'collection' | 'system_doc';
    data: StoredDoc[] | StoredDoc | null;
    totalCount?: number;
  }> {
    this.metrics.proxyRequestsServed += 1;

    if (!actor.isOverseer && OVERSEER_ONLY_KEYS.has(key)) {
      const err: any = new Error(
        `Access denied: "${key}" requires Level 5 Overseer privileges.`
      );
      err.statusCode = 403;
      throw err;
    }

    if (options?.forceRefresh) {
      this.invalidateFallbackKey(key, actor);
    }

    if (isSystemKey(key)) {
      const rawDoc = await this.getSystemDocRaw(key, actor);
      return {
        key,
        type: 'system_doc',
        data: sanitizeSystemDocForActor(key, rawDoc, actor.isOverseer),
      };
    }

    const rawItems = await this.getCollectionRaw(key, actor);
    let targetCampus: string | null = null;
    if (!actor.isOverseer) {
      targetCampus = actor.campus;
    } else if (options?.university) {
      targetCampus = normalizeCampus(options.university);
    }

    const courseUniMap = COURSE_INHERITED_CAMPUS_COLLECTIONS.has(key)
      ? await this.getCourseUniLookup(actor)
      : new Map<string, string>();

    let scoped = this.filterItemsForScope(key, rawItems, targetCampus, courseUniMap);
    if (key === 'questions' && options?.sheetId) {
      scoped = scoped.filter((q) => String(q.sheetId || '') === String(options.sheetId));
    }
    if (key === 'mcp_proposals' && options?.status && options.status !== 'all') {
      scoped = scoped.filter((p) => String(p.status || 'pending') === options.status);
    }

    scoped = this.sortItems(key, scoped);
    if (key === 'mcp_audit_logs') {
      scoped = scoped.slice(0, 100);
    }

    if (options?.summary) {
      if (key === 'mcp_proposals') {
        scoped = scoped.map(projectProposalSummary);
      } else if (key === 'notes') {
        scoped = scoped.map(projectNoteSummary);
      }
    }

    return {
      key,
      type: 'collection',
      totalCount: scoped.length,
      data: scoped,
    };
  }

  async getSingleDocForActor(
    collectionName: ProxyCollectionKey,
    docId: string,
    actor: ProxyAdminActor
  ): Promise<StoredDoc | null> {
    this.metrics.proxyRequestsServed += 1;
    const cleanId = String(docId || '').trim();
    if (!cleanId) return null;

    if (!actor.isOverseer && OVERSEER_ONLY_KEYS.has(collectionName)) {
      const err: any = new Error(
        `Access denied: "${collectionName}" requires Level 5 Overseer privileges.`
      );
      err.statusCode = 403;
      throw err;
    }

    let found: StoredDoc | null = null;

    // 1. Live watcher cache
    const watcher = this.liveWatchers.get(collectionName);
    if (watcher?.ready && watcher.docsMap.has(cleanId)) {
      watcher.lastAccessedAt = Date.now();
      found = watcher.docsMap.get(cleanId) || null;
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
    }

    // 2. Fallback collection RAM cache
    if (!found) {
      const now = Date.now();
      for (const slotKey of [`${collectionName}::ALL`, `${collectionName}::campus:${actor.campus}`]) {
        const entry = this.fallbackCache.get(slotKey);
        if (entry && entry.expiresAt > now) {
          const hit = entry.items.find((d) => d.id === cleanId);
          if (hit) {
            found = hit;
            this.metrics.proxyCacheHits += 1;
            this.metrics.estimatedReadsSaved += 1;
            break;
          }
        }
      }
    }

    // 3. Direct Admin SDK / serverDb / REST single-doc fetch (1 read) + merge into cache
    if (!found) {
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection(collectionName).doc(cleanId).get();
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists) {
            found = serializeAdminDocData({ id: snap.id, ...snap.data() }) as StoredDoc;
          }
        } catch (err: any) {
          if (isCredentialOrIamError(err)) {
            markAdminFirestoreError(err);
          } else {
            throw err;
          }
        }
      }
      if (!found) {
        if (SERVER_DB_READABLE_KEYS.has(collectionName)) {
          await ensureServerFirestoreAuth();
          const snap = await getDoc(doc(serverDb, collectionName, cleanId));
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists()) {
            found = { id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc;
          }
        } else {
          found = await firestoreRestGetDoc(collectionName, cleanId, actor.idToken);
          this.metrics.firestoreLiveReads += 1;
        }
      }
      if (found) {
        this.upsertIntoCaches(collectionName, cleanId, found);
      }
    }

    if (!found) return null;

    if (!actor.isOverseer) {
      const courseUniMap = COURSE_INHERITED_CAMPUS_COLLECTIONS.has(collectionName)
        ? await this.getCourseUniLookup(actor)
        : new Map<string, string>();
      if (!this.itemBelongsToCampus(collectionName, found, actor.campus, courseUniMap)) {
        const err: any = new Error(
          `Campus scope violation: ${collectionName}/${cleanId} is outside your "${actor.campus.toUpperCase()}" scope.`
        );
        err.statusCode = 403;
        throw err;
      }
    }

    return found;
  }

  async lookupUserForActor(
    actor: ProxyAdminActor,
    criteria: { email?: string; studentId?: string; uid?: string }
  ): Promise<StoredDoc | null> {
    this.metrics.proxyRequestsServed += 1;
    const email = String(criteria.email || '').trim();
    const studentId = String(criteria.studentId || '').trim();
    const uid = String(criteria.uid || '').trim();
    if (!email && !studentId && !uid) {
      return null;
    }

    const cacheKey = uid
      ? `uid:${uid}`
      : email
        ? `email:${email.toLowerCase()}`
        : `sid:${studentId}`;
    const now = Date.now();
    const cached = this.userLookupCache.get(cacheKey);
    let userDoc: StoredDoc | null = null;
    if (cached && cached.expiresAt > now) {
      userDoc = cached.doc;
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
    }

    // Check live 'users' watcher if active
    const usersWatcher = this.liveWatchers.get('users');
    if (!userDoc && usersWatcher?.ready) {
      if (uid) {
        userDoc = usersWatcher.docsMap.get(uid) || null;
      } else {
        for (const u of usersWatcher.docsMap.values()) {
          if (email && String(u.email || '').toLowerCase().trim() === email.toLowerCase()) {
            userDoc = u;
            break;
          }
          if (studentId && String(u.studentId || '').trim() === studentId) {
            userDoc = u;
            break;
          }
        }
      }
      if (userDoc) {
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += 1;
      }
    }

    if (!userDoc) {
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          if (uid) {
            const s = await adminDb.collection('users').doc(uid).get();
            this.metrics.firestoreLiveReads += 1;
            if (s.exists) userDoc = serializeAdminDocData({ id: s.id, ...s.data() }) as StoredDoc;
          } else if (email) {
            const s = await adminDb.collection('users').where('email', '==', email).limit(1).get();
            this.metrics.firestoreLiveReads += 1;
            if (!s.empty) {
              const d = s.docs[0];
              userDoc = serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc;
            }
          } else if (studentId) {
            const s = await adminDb.collection('users').where('studentId', '==', studentId).limit(1).get();
            this.metrics.firestoreLiveReads += 1;
            if (!s.empty) {
              const d = s.docs[0];
              userDoc = serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc;
            }
          }
        } catch (err: any) {
          if (isCredentialOrIamError(err)) {
            markAdminFirestoreError(err);
          } else {
            throw err;
          }
        }
      }
    }

    if (!userDoc) {
      if (uid) {
        userDoc = await firestoreRestGetDoc('users', uid, actor.idToken);
        this.metrics.firestoreLiveReads += 1;
      } else {
        const base = getFirestoreRestBase();
        const fieldPath = email ? 'email' : 'studentId';
        const value = email || studentId;
        const resp = await fetch(`${base}:runQuery`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${actor.idToken}`,
          },
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'users' }],
              where: {
                fieldFilter: {
                  field: { fieldPath },
                  op: 'EQUAL',
                  value: { stringValue: value },
                },
              },
              limit: 1,
            },
          }),
        });
        this.metrics.firestoreLiveReads += 1;
        if (resp.ok) {
          const rows: any[] = await resp.json();
          const row = rows.find((r) => r?.document?.name);
          if (row) {
            const parts = String(row.document.name).split('/');
            userDoc = {
              id: parts[parts.length - 1] || '',
              ...fromFirestoreFields(row.document.fields || {}),
            };
          }
        }
      }
    }

    this.userLookupCache.set(cacheKey, {
      doc: userDoc,
      expiresAt: Date.now() + 60_000,
    });

    if (!userDoc) return null;

    if (!actor.isOverseer && normalizeCampus(userDoc.At) !== actor.campus) {
      const err: any = new Error(
        `Campus scope violation: User "${userDoc.studentId || userDoc.email}" belongs to "${normalizeCampus(userDoc.At).toUpperCase()}", outside your "${actor.campus.toUpperCase()}" scope.`
      );
      err.statusCode = 403;
      throw err;
    }

    return userDoc;
  }

  async getNoteVideoQuestions(noteId: string, actor: ProxyAdminActor): Promise<StoredDoc[]> {
    this.metrics.proxyRequestsServed += 1;
    const cleanId = String(noteId || '').trim();
    if (!cleanId) return [];

    // Verify Level 4 campus lock on parent note first
    await this.getSingleDocForActor('notes', cleanId, actor);

    return this.getServerVideoQuestions(cleanId);
  }

  // =========================================================================
  // Shared Server Cache Integration with mcpStore.ts
  // =========================================================================

  getWarmAllCollection(key: ProxyCollectionKey): StoredDoc[] | null {
    const watcher = this.liveWatchers.get(key);
    if (watcher?.ready) {
      watcher.lastAccessedAt = Date.now();
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, watcher.docsMap.size);
      return Array.from(watcher.docsMap.values());
    }
    const allSlot = this.fallbackCache.get(`${key}::ALL`);
    if (allSlot && allSlot.expiresAt > Date.now()) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, allSlot.items.length);
      return allSlot.items;
    }
    return null;
  }

  getWarmScopedProposals(scopeCampus: string | null): StoredDoc[] | null {
    const watcher = this.liveWatchers.get('mcp_proposals');
    if (watcher?.ready) {
      watcher.lastAccessedAt = Date.now();
      let list = Array.from(watcher.docsMap.values());
      if (scopeCampus) {
        list = list.filter((p) => normalizeCampus(p.At) === scopeCampus);
      }
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, list.length);
      return this.sortItems('mcp_proposals', list);
    }
    const allSlot = this.fallbackCache.get('mcp_proposals::ALL');
    if (allSlot && allSlot.expiresAt > Date.now()) {
      let list = allSlot.items;
      if (scopeCampus) {
        list = list.filter((p) => normalizeCampus(p.At) === scopeCampus);
      }
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, list.length);
      return this.sortItems('mcp_proposals', list);
    }
    if (scopeCampus) {
      const campusSlot = this.fallbackCache.get(`mcp_proposals::campus:${scopeCampus}`);
      if (campusSlot && campusSlot.expiresAt > Date.now()) {
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += Math.max(1, campusSlot.items.length);
        return this.sortItems('mcp_proposals', campusSlot.items);
      }
    }
    return null;
  }

  // =========================================================================
  // Server-Internal Zero-Read Shared Watcher & Cache API (used by MCP & Healer)
  // =========================================================================

  async getServerCollection(
    key: ServerInternalCollectionKey,
    options?: {
      fallbackLoader?: () => Promise<StoredDoc[]>;
      fallbackTtlMs?: number;
    }
  ): Promise<StoredDoc[] | null> {
    const watcher = this.startLiveWatcher(key);
    if (watcher) {
      try {
        await watcher.readyPromise;
        watcher.lastAccessedAt = Date.now();
        const items = Array.from(watcher.docsMap.values());
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += Math.max(1, items.length);
        return items;
      } catch {
        // Admin SDK unavailable — transparently fall through to shared RAM cache
      }
    }

    const now = Date.now();
    const allSlot = this.fallbackCache.get(`${key}::ALL`);
    if (allSlot && allSlot.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, allSlot.items.length);
      return allSlot.items;
    }

    if (SERVER_DB_READABLE_KEYS.has(key as ProxyResourceKey)) {
      return this.coalesce(`serverFallback:${key}`, async () => {
        const items = await this.fetchCollectionViaServerDb(key as ProxyCollectionKey);
        const ttl = options?.fallbackTtlMs || COLLECTION_TTL_MS[key as ProxyCollectionKey] || 10 * 60_000;
        const tNow = Date.now();
        this.fallbackCache.set(`${key}::ALL`, {
          scopeKey: 'ALL',
          items,
          fetchedAt: tNow,
          expiresAt: tNow + ttl,
        });
        if (key === 'questions') {
          this.questionsIndexDirty = true;
        }
        return items;
      });
    }

    if (options?.fallbackLoader) {
      return this.coalesce(`serverFallbackLoader:${key}`, async () => {
        const items = await options.fallbackLoader!();
        const ttl = options.fallbackTtlMs || COLLECTION_TTL_MS[key as ProxyCollectionKey] || 5 * 60_000;
        const tNow = Date.now();
        this.fallbackCache.set(`${key}::ALL`, {
          scopeKey: 'ALL',
          items,
          fetchedAt: tNow,
          expiresAt: tNow + ttl,
        });
        return items;
      });
    }

    return null;
  }

  getServerSingleDocIfWarm(key: ServerInternalCollectionKey, docId: string): StoredDoc | null {
    const cleanId = String(docId || '').trim();
    if (!cleanId) return null;
    const watcher = this.liveWatchers.get(key);
    if (watcher?.ready) {
      watcher.lastAccessedAt = Date.now();
      return watcher.docsMap.get(cleanId) || null;
    }
    const now = Date.now();
    const allSlot = this.fallbackCache.get(`${key}::ALL`);
    if (allSlot && allSlot.expiresAt > now) {
      return allSlot.items.find((d) => d.id === cleanId) || null;
    }
    const single = this.singleDocCache.get(`${key}::${cleanId}`);
    if (single && single.expiresAt > now) {
      return single.doc;
    }
    return null;
  }

  async getServerSingleDoc(
    key: ServerInternalCollectionKey,
    docId: string,
    options?: {
      startWatcher?: boolean;
      fallbackLoader?: () => Promise<StoredDoc | null>;
      ttlMs?: number;
    }
  ): Promise<StoredDoc | null> {
    const cleanId = String(docId || '').trim();
    if (!cleanId) return null;

    if (options?.startWatcher !== false) {
      const col = await this.getServerCollection(key);
      if (col) {
        const hit = col.find((d) => d.id === cleanId) || null;
        return hit;
      }
    }

    const singleKey = `${key}::${cleanId}`;
    const singleCached = this.singleDocCache.get(singleKey);
    if (singleCached && singleCached.expiresAt > Date.now()) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return singleCached.doc;
    }

    const warm = this.getServerSingleDocIfWarm(key, cleanId);
    if (warm) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return warm;
    }

    const ttlMs = options?.ttlMs ?? 5 * 60_000;

    return this.coalesce(`serverSingle:${singleKey}`, async () => {
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection(key).doc(cleanId).get();
          this.metrics.firestoreLiveReads += 1;
          const found = snap.exists
            ? (serializeAdminDocData({ id: snap.id, ...snap.data() }) as StoredDoc)
            : null;
          if (found) {
            this.upsertIntoCaches(key, cleanId, found);
          } else {
            this.singleDocCache.set(singleKey, { doc: null, expiresAt: Date.now() + Math.min(ttlMs, 30_000) });
          }
          return found;
        } catch (err: any) {
          if (isCredentialOrIamError(err)) markAdminFirestoreError(err);
          else throw err;
        }
      }

      if (options?.fallbackLoader) {
        const found = await options.fallbackLoader();
        if (found) {
          this.upsertIntoCaches(key, cleanId, found);
          this.singleDocCache.set(singleKey, { doc: found, expiresAt: Date.now() + ttlMs });
        } else {
          this.singleDocCache.set(singleKey, { doc: null, expiresAt: Date.now() + Math.min(ttlMs, 30_000) });
        }
        return found;
      }

      if (SERVER_DB_READABLE_KEYS.has(key as ProxyResourceKey)) {
        await ensureServerFirestoreAuth();
        const snap = await getDoc(doc(serverDb, key, cleanId));
        this.metrics.firestoreLiveReads += 1;
        if (!snap.exists()) {
          this.singleDocCache.set(singleKey, { doc: null, expiresAt: Date.now() + Math.min(ttlMs, 30_000) });
          return null;
        }
        const found = { id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc;
        this.upsertIntoCaches(key, cleanId, found);
        this.singleDocCache.set(singleKey, { doc: found, expiresAt: Date.now() + ttlMs });
        return found;
      }

      return null;
    });
  }

  async getServerSystemDoc(key: ProxySystemDocKey): Promise<StoredDoc | null> {
    const docId = key.slice('system:'.length);
    const watcher = this.startLiveWatcher(key);
    if (watcher) {
      try {
        await watcher.readyPromise;
        watcher.lastAccessedAt = Date.now();
        this.metrics.proxyCacheHits += 1;
        this.metrics.estimatedReadsSaved += 1;
        return watcher.systemDoc;
      } catch {}
    }

    const slotKey = `${key}::ALL`;
    const now = Date.now();
    const cached = this.fallbackCache.get(slotKey);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return cached.systemDoc ?? null;
    }

    if (SERVER_DB_READABLE_KEYS.has(key)) {
      return this.coalesce(`serverFallback:${slotKey}`, async () => {
        await ensureServerFirestoreAuth();
        const snap = await getDoc(doc(serverDb, 'system', docId));
        this.metrics.firestoreLiveReads += 1;
        const result = snap.exists()
          ? ({ id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc)
          : null;
        const tNow = Date.now();
        this.fallbackCache.set(slotKey, {
          scopeKey: 'ALL',
          items: [],
          systemDoc: result,
          fetchedAt: tNow,
          expiresAt: tNow + SYSTEM_DOC_TTL_MS,
        });
        return result;
      });
    }

    return null;
  }

  async getServerUserById(uid: string): Promise<StoredDoc | null> {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return null;

    const cacheKey = `uid:${cleanUid}`;
    const now = Date.now();
    const cached = this.userLookupCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return cached.doc;
    }

    const usersWatcher = this.liveWatchers.get('users');
    if (usersWatcher?.ready && usersWatcher.docsMap.has(cleanUid)) {
      usersWatcher.lastAccessedAt = now;
      const docData = usersWatcher.docsMap.get(cleanUid) || null;
      this.userLookupCache.set(cacheKey, { doc: docData, expiresAt: now + 5 * 60_000 });
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += 1;
      return docData;
    }

    return this.coalesce(`serverUser:${cleanUid}`, async () => {
      let userDoc: StoredDoc | null = null;
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection('users').doc(cleanUid).get();
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists) {
            userDoc = serializeAdminDocData({ id: snap.id, ...snap.data() }) as StoredDoc;
          }
        } catch (err: any) {
          if (isCredentialOrIamError(err)) markAdminFirestoreError(err);
          else throw err;
        }
      }
      if (!userDoc) {
        try {
          await ensureServerFirestoreAuth();
          const snap = await getDoc(doc(serverDb, 'users', cleanUid));
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists()) {
            userDoc = { id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc;
          }
        } catch {
          // Non-fatal fallback; caller decides if profile missing
        }
      }
      this.userLookupCache.set(cacheKey, { doc: userDoc, expiresAt: Date.now() + 5 * 60_000 });
      return userDoc;
    });
  }

  private ensureQuestionsBySheetIndex(docs: StoredDoc[]): Map<string, StoredDoc[]> {
    if (!this.questionsIndexDirty && this.questionsBySheetIndex.size > 0) {
      return this.questionsBySheetIndex;
    }
    const index = new Map<string, StoredDoc[]>();
    for (const q of docs) {
      const sid = String(q.sheetId || '').trim();
      if (!sid) continue;
      const list = index.get(sid) || [];
      list.push(q);
      index.set(sid, list);
    }
    for (const list of index.values()) {
      list.sort((a, b) => (a.order || 0) - (b.order || 0));
    }
    this.questionsBySheetIndex = index;
    this.questionsIndexDirty = false;
    return this.questionsBySheetIndex;
  }

  async getServerQuestionsForSheet(
    sheetId: string,
    legacyFallbackLoader?: () => Promise<StoredDoc[]>
  ): Promise<StoredDoc[]> {
    const cleanId = String(sheetId || '').trim();
    if (!cleanId) return [];

    const allQuestions = await this.getServerCollection('questions').catch(() => null);
    if (allQuestions) {
      const idx = this.ensureQuestionsBySheetIndex(allQuestions);
      return [...(idx.get(cleanId) || [])];
    }

    const cacheKey = `sheetQuestions:${cleanId}`;
    const now = Date.now();
    const cached = this.subcollectionCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, cached.items.length);
      return cached.items;
    }

    if (legacyFallbackLoader) {
      return this.coalesce(`serverSheetQs:${cleanId}`, async () => {
        const items = await legacyFallbackLoader();
        this.subcollectionCache.set(cacheKey, { items, expiresAt: Date.now() + 5 * 60_000 });
        return items;
      });
    }
    return [];
  }

  async getServerVideoQuestions(noteId: string): Promise<StoredDoc[]> {
    const cleanId = String(noteId || '').trim();
    if (!cleanId) return [];
    const cacheKey = `videoQuestions:${cleanId}`;
    const now = Date.now();
    const cached = this.subcollectionCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.metrics.proxyCacheHits += 1;
      this.metrics.estimatedReadsSaved += Math.max(1, cached.items.length);
      return cached.items;
    }

    return this.coalesce(`serverVideoQs:${cleanId}`, async () => {
      let items: StoredDoc[] = [];
      let loadedFromAdmin = false;
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection(`notes/${cleanId}/videoQuestions`).get();
          this.metrics.firestoreLiveReads += Math.max(1, snap.docs.length);
          items = snap.docs.map((d) => serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc);
          loadedFromAdmin = true;
        } catch (err: any) {
          if (isCredentialOrIamError(err)) markAdminFirestoreError(err);
          else throw err;
        }
      }
      if (!loadedFromAdmin) {
        await ensureServerFirestoreAuth();
        const snap = await getDocs(collection(serverDb, `notes/${cleanId}/videoQuestions`));
        this.metrics.firestoreLiveReads += Math.max(1, snap.docs.length);
        items = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) }) as StoredDoc);
      }
      this.subcollectionCache.set(cacheKey, { items, expiresAt: Date.now() + 10 * 60_000 });
      return items;
    });
  }

  seedFallbackCollection(
    key: ServerInternalCollectionKey,
    scopeKey: string, // 'ALL' or 'campus:<uni>'
    items: StoredDoc[]
  ): void {
    const now = Date.now();
    const slotKey = `${key}::${scopeKey}`;
    const existing = this.fallbackCache.get(slotKey);
    if (existing && existing.expiresAt > now + 30_000 && existing.items.length >= items.length) {
      return;
    }
    const ttl = COLLECTION_TTL_MS[key as ProxyCollectionKey] || 5 * 60_000;
    this.fallbackCache.set(slotKey, {
      scopeKey,
      items: items.map((d) => ({ ...d })),
      fetchedAt: now,
      expiresAt: now + ttl,
    });
    if (key === 'questions') {
      this.questionsIndexDirty = true;
    }
  }

  private upsertIntoCaches(key: ServerInternalCollectionKey, docId: string, docData: StoredDoc): void {
    const cleanDoc: StoredDoc = { ...docData, id: docId };
    const watcher = this.liveWatchers.get(key);
    if (watcher) {
      watcher.docsMap.set(docId, cleanDoc);
    }
    this.singleDocCache.set(`${key}::${docId}`, {
      doc: cleanDoc,
      expiresAt: Date.now() + 5 * 60_000,
    });
    if (key === 'questions') {
      this.questionsIndexDirty = true;
    }
    if (key === 'users') {
      this.adminProfileCache.delete(docId);
      const cachedEntry = {
        doc: cleanDoc,
        expiresAt: Date.now() + 5 * 60_000,
      };
      this.userLookupCache.set(`uid:${docId}`, cachedEntry);
      if (cleanDoc.studentId) {
        this.userLookupCache.set(`sid:${String(cleanDoc.studentId).trim()}`, cachedEntry);
      }
      if (cleanDoc.email) {
        this.userLookupCache.set(`email:${String(cleanDoc.email).toLowerCase().trim()}`, cachedEntry);
      }
    }
    for (const [slotKey, entry] of this.fallbackCache.entries()) {
      if (!slotKey.startsWith(`${key}::`)) continue;
      if (entry.scopeKey.startsWith('campus:')) {
        const campus = entry.scopeKey.slice('campus:'.length);
        if (
          DIRECT_CAMPUS_SCOPED_COLLECTIONS.has(key as ProxyCollectionKey) &&
          normalizeCampus(cleanDoc.At) !== campus
        ) {
          continue;
        }
      }
      const idx = entry.items.findIndex((i) => i.id === docId);
      if (idx >= 0) {
        entry.items[idx] = { ...entry.items[idx], ...cleanDoc };
      } else {
        entry.items.unshift(cleanDoc);
      }
    }
  }

  private removeFromCaches(key: ServerInternalCollectionKey, docId: string): void {
    const watcher = this.liveWatchers.get(key);
    if (watcher) {
      watcher.docsMap.delete(docId);
    }
    this.singleDocCache.delete(`${key}::${docId}`);
    if (key === 'questions') {
      this.questionsIndexDirty = true;
    }
    if (key === 'users') {
      this.adminProfileCache.delete(docId);
      this.userLookupCache.delete(`uid:${docId}`);
    }
    for (const [slotKey, entry] of this.fallbackCache.entries()) {
      if (!slotKey.startsWith(`${key}::`)) continue;
      entry.items = entry.items.filter((i) => i.id !== docId);
    }
  }

  private invalidateFallbackKey(key: ServerWatcherKey, actor?: ProxyAdminActor): void {
    for (const slotKey of Array.from(this.fallbackCache.keys())) {
      if (!slotKey.startsWith(`${key}::`)) continue;
      if (!actor || actor.isOverseer || slotKey === `${key}::campus:${actor.campus}`) {
        this.fallbackCache.delete(slotKey);
      }
    }
    for (const singleKey of Array.from(this.singleDocCache.keys())) {
      if (singleKey.startsWith(`${key}::`)) {
        this.singleDocCache.delete(singleKey);
      }
    }
    if (key === 'questions') {
      this.questionsIndexDirty = true;
    }
    if (key === 'users' || key === 'users_recent' || key === 'users_screenshot') {
      this.userLookupCache.clear();
      if (!actor) {
        this.adminProfileCache.clear();
      }
    }
  }

  async notifyServerInternalMutation(input: {
    key: ServerInternalCollectionKey;
    op: 'upsert' | 'remove' | 'invalidate';
    docId?: string;
    docData?: Record<string, any> | null;
  }): Promise<void> {
    if (input.op === 'invalidate' || !input.docId) {
      this.invalidateFallbackKey(input.key);
      return;
    }
    if (input.op === 'remove') {
      this.removeFromCaches(input.key, input.docId);
      return;
    }
    if (input.op === 'upsert' && input.docData) {
      this.upsertIntoCaches(input.key, input.docId, { id: input.docId, ...input.docData });
    }
  }

  async notifyMutation(input: {
    key: ProxyResourceKey;
    op: 'upsert' | 'remove' | 'invalidate';
    docId?: string;
    docData?: Record<string, any> | null;
    videoQuestionsNoteId?: string;
  }): Promise<void> {
    this.metrics.mutationsPatched += 1;

    if (
      input.key === 'courses' ||
      input.key === 'notes' ||
      input.key === 'questionSheets' ||
      input.key === 'questions' ||
      input.key === 'disciplines' ||
      input.key === 'system:config'
    ) {
      for (const slotKey of Array.from(this.fallbackCache.keys())) {
        if (slotKey.startsWith('mobile_sync::')) {
          this.fallbackCache.delete(slotKey);
        }
      }
    }

    if (input.videoQuestionsNoteId) {
      this.subcollectionCache.delete(`videoQuestions:${input.videoQuestionsNoteId}`);
    }

    if (isSystemKey(input.key)) {
      if (input.op === 'upsert' && input.docData) {
        const docObj: StoredDoc = {
          id: input.key.slice('system:'.length),
          ...input.docData,
        };
        const w = this.liveWatchers.get(input.key);
        if (w) w.systemDoc = docObj;
        const slot = this.fallbackCache.get(`${input.key}::ALL`);
        if (slot) slot.systemDoc = docObj;
        await this.broadcastSystemUpdate(input.key, docObj);
      } else {
        this.fallbackCache.delete(`${input.key}::ALL`);
        await this.broadcastInvalidate(input.key);
      }
      return;
    }

    if (input.op === 'invalidate' || !input.docId) {
      this.invalidateFallbackKey(input.key);
      await this.broadcastInvalidate(input.key);
      return;
    }

    if (input.op === 'remove') {
      this.removeFromCaches(input.key, input.docId);
      await this.broadcastCollectionPatch(input.key, 'remove', input.docId);
      return;
    }

    if (input.op === 'upsert' && input.docData) {
      const merged: StoredDoc = { id: input.docId, ...input.docData };
      this.upsertIntoCaches(input.key, input.docId, merged);
      await this.broadcastCollectionPatch(input.key, 'upsert', input.docId, merged);
    }
  }

  // =========================================================================
  // Real-Time Scoped SSE Broadcast
  // =========================================================================

  private sendSsePayload(sub: SseSubscriber, eventName: string, payload: unknown): void {
    try {
      if (sub.res.writableEnded) {
        this.sseClients.delete(sub.id);
        return;
      }
      sub.res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      if (typeof (sub.res as any).flush === 'function') {
        (sub.res as any).flush();
      }
      this.metrics.sseEventsBroadcast += 1;
    } catch {
      this.sseClients.delete(sub.id);
    }
  }

  private async broadcastCollectionPatch(
    key: ProxyCollectionKey,
    op: 'upsert' | 'remove',
    docId: string,
    docData?: StoredDoc
  ): Promise<void> {
    if (this.sseClients.size === 0) return;

    let courseUniMap: Map<string, string> | null = null;
    if (COURSE_INHERITED_CAMPUS_COLLECTIONS.has(key)) {
      courseUniMap = await this.getCourseUniLookup();
    }

    for (const sub of this.sseClients.values()) {
      if (!sub.isOverseer && OVERSEER_ONLY_KEYS.has(key)) continue;
      if (sub.subscribedKeys.size > 0 && !sub.subscribedKeys.has(key)) continue;

      if (op === 'upsert' && docData && !sub.isOverseer) {
        const allowed = this.itemBelongsToCampus(
          key,
          docData,
          sub.campus,
          courseUniMap || new Map()
        );
        if (!allowed) continue;
      }

      let outgoingDoc = docData;
      if (op === 'upsert' && docData) {
        if (key === 'mcp_proposals' && sub.wantsSummaryProposals) {
          outgoingDoc = projectProposalSummary(docData);
        } else if (key === 'notes' && sub.wantsSummaryNotes) {
          outgoingDoc = projectNoteSummary(docData);
        }
      }

      this.sendSsePayload(sub, 'resource_patch', {
        key,
        op,
        id: docId,
        ...(outgoingDoc ? { doc: outgoingDoc } : {}),
        ts: Date.now(),
      });
    }
  }

  private async broadcastSystemUpdate(
    key: ProxySystemDocKey,
    docData: StoredDoc | null
  ): Promise<void> {
    if (this.sseClients.size === 0) return;
    for (const sub of this.sseClients.values()) {
      if (!sub.isOverseer && OVERSEER_ONLY_KEYS.has(key)) continue;
      if (sub.subscribedKeys.size > 0 && !sub.subscribedKeys.has(key)) continue;
      const sanitized = sanitizeSystemDocForActor(key, docData, sub.isOverseer);
      this.sendSsePayload(sub, 'system_doc', {
        key,
        doc: sanitized,
        ts: Date.now(),
      });
    }
  }

  private async broadcastInvalidate(key: ProxyResourceKey): Promise<void> {
    if (this.sseClients.size === 0) return;
    for (const sub of this.sseClients.values()) {
      if (!sub.isOverseer && OVERSEER_ONLY_KEYS.has(key)) continue;
      if (sub.subscribedKeys.size > 0 && !sub.subscribedKeys.has(key)) continue;
      this.sendSsePayload(sub, 'resource_invalidate', {
        key,
        ts: Date.now(),
      });
    }
  }

  attachSseClient(
    req: Request,
    res: Response,
    identity: { uid: string; isOverseer: boolean; campus: string }
  ): void {
    const keysParam = String(req.query.keys || '').trim();
    const subscribedKeys = new Set(
      keysParam
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && isValidProxyResourceKey(s))
    );
    const wantsSummaryProposals = req.query.summaryProposals !== '0';
    const wantsSummaryNotes = req.query.summaryNotes === '1';

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setTimeout?.(0);
    res.flushHeaders?.();

    const subId = `sse_${crypto.randomBytes(8).toString('hex')}`;
    const subscriber: SseSubscriber = {
      id: subId,
      uid: identity.uid,
      isOverseer: identity.isOverseer,
      campus: normalizeCampus(identity.campus),
      subscribedKeys,
      wantsSummaryProposals,
      wantsSummaryNotes,
      res,
      connectedAt: Date.now(),
    };

    this.sseClients.set(subId, subscriber);

    const adminStatus = getAdminSdkStatus();
    this.sendSsePayload(subscriber, 'connected', {
      clientId: subId,
      mode: adminStatus.firestoreEnabled ? 'firebase-admin-live' : 'shared-ram-cache',
      scopedCampus: identity.isOverseer ? 'ALL' : subscriber.campus,
      ts: Date.now(),
    });

    const keepAlive = setInterval(() => {
      if (res.writableEnded || !this.sseClients.has(subId)) {
        clearInterval(keepAlive);
        return;
      }
      try {
        res.write(': keepalive\n\n');
        if (typeof (res as any).flush === 'function') {
          (res as any).flush();
        }
      } catch {
        clearInterval(keepAlive);
        this.sseClients.delete(subId);
      }
    }, 25_000);

    const cleanup = () => {
      clearInterval(keepAlive);
      this.sseClients.delete(subId);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  // =========================================================================
  // Lightweight, RAM-Safe Mobile Academic Delta Sync
  // =========================================================================

  private async getSystemConfigForMobile(): Promise<StoredDoc | null> {
    const watcher = this.liveWatchers.get('system:config');
    if (watcher?.ready) {
      watcher.lastAccessedAt = Date.now();
      return watcher.systemDoc;
    }

    const slotKey = 'system:config::ALL';
    const now = Date.now();
    const cached = this.fallbackCache.get(slotKey);
    if (cached && cached.expiresAt > now) {
      return cached.systemDoc ?? null;
    }

    return this.coalesce(`mobile:sysconfig`, async () => {
      let result: StoredDoc | null = null;
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection('system').doc('config').get();
          this.metrics.firestoreLiveReads += 1;
          if (snap.exists) {
            result = serializeAdminDocData({ id: snap.id, ...snap.data() }) as StoredDoc;
          }
        } catch (err: any) {
          if (isCredentialOrIamError(err)) {
            markAdminFirestoreError(err);
          }
        }
      }
      if (!result) {
        await ensureServerFirestoreAuth();
        const snap = await getDoc(doc(serverDb, 'system', 'config'));
        this.metrics.firestoreLiveReads += 1;
        if (snap.exists()) {
          result = { id: snap.id, ...(snap.data() as Record<string, any>) } as StoredDoc;
        }
      }
      const tNow = Date.now();
      this.fallbackCache.set(slotKey, {
        scopeKey: 'ALL',
        items: [],
        systemDoc: result,
        fetchedAt: tNow,
        expiresAt: tNow + SYSTEM_DOC_TTL_MS,
      });
      return result;
    });
  }

  private async getLightweightCatalogForMobile(
    key: 'courses' | 'disciplines'
  ): Promise<StoredDoc[]> {
    const watcher = this.liveWatchers.get(key);
    if (watcher?.ready) {
      watcher.lastAccessedAt = Date.now();
      return Array.from(watcher.docsMap.values());
    }

    const slotKey = `${key}::ALL`;
    const now = Date.now();
    const cached = this.fallbackCache.get(slotKey);
    if (cached && cached.expiresAt > now) {
      return cached.items;
    }

    return this.coalesce(`fallback:${slotKey}`, async () => {
      let items: StoredDoc[] = [];
      const adminDb = getAdminFirestore();
      if (adminDb) {
        try {
          const snap = await adminDb.collection(key).get();
          items = snap.docs.map((d) => serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc);
          this.metrics.firestoreLiveReads += Math.max(1, items.length);
        } catch (err: any) {
          if (isCredentialOrIamError(err)) {
            markAdminFirestoreError(err);
          }
        }
      }
      if (items.length === 0) {
        items = await this.fetchCollectionViaServerDb(key);
      }
      const tNow = Date.now();
      this.fallbackCache.set(slotKey, {
        scopeKey: 'ALL',
        items,
        fetchedAt: tNow,
        expiresAt: tNow + COLLECTION_TTL_MS[key],
      });
      return items;
    });
  }

  private parseDocUpdatedMs(docObj: StoredDoc): number {
    if (typeof docObj.updatedAtMs === 'number' && Number.isFinite(docObj.updatedAtMs)) {
      return docObj.updatedAtMs;
    }
    const raw = docObj.updatedAt || docObj.createdAt;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  async getMobileAcademicDelta(input: {
    sinceMs?: number;
    at?: string;
    semester?: string;
    courseIds?: string[];
  }): Promise<{
    upToDate: boolean;
    version: number;
    courses?: StoredDoc[];
    disciplines?: StoredDoc[];
    deltaNotes?: StoredDoc[];
    deltaSheets?: StoredDoc[];
    legacyQuestionsBySheet?: Record<string, StoredDoc[]>;
    activeNoteIdsByCourse?: Record<string, string[]>;
    activeSheetIdsByCourse?: Record<string, string[]>;
  }> {
    const sysCfg = await this.getSystemConfigForMobile();
    const version = Number(sysCfg?.lastAcademicUpdate || 0);
    const sinceMs = Math.max(0, Number(input.sinceMs || 0));

    if (sinceMs > 0 && version > 0 && sinceMs >= version) {
      return { upToDate: true, version };
    }

    const targetAt = normalizeCampus(input.at || 'futo');
    const targetSemester = String(input.semester || sysCfg?.currentSemester || '1st').trim() || '1st';
    const normSemester = (s: string) => {
      const v = String(s || '').toLowerCase().trim();
      if (v.includes('2') || v.includes('second') || v.includes('rain')) return '2nd';
      return '1st';
    };
    const activeSemNorm = normSemester(targetSemester);

    const [allCourses, allDisciplines] = await Promise.all([
      this.getLightweightCatalogForMobile('courses'),
      this.getLightweightCatalogForMobile('disciplines'),
    ]);

    const scopedCourses = allCourses.filter((c) => {
      const cAt = normalizeCampus(c.At || 'futo');
      const cSem = normSemester(c.semester || '1st');
      return cAt === targetAt && cSem === activeSemNorm;
    });

    const requestedCourseSet =
      Array.isArray(input.courseIds) && input.courseIds.length > 0
        ? new Set(input.courseIds.map((id) => String(id).trim()).filter(Boolean))
        : null;

    const activeCourseIds = scopedCourses
      .filter((c) => !(c.disabled === 1 || c.disabled === true))
      .map((c) => c.id)
      .filter((id) => !requestedCourseSet || requestedCourseSet.has(id));

    if (activeCourseIds.length === 0) {
      return {
        upToDate: false,
        version,
        courses: scopedCourses,
        disciplines: allDisciplines,
        deltaNotes: [],
        deltaSheets: [],
        legacyQuestionsBySheet: {},
        activeNoteIdsByCourse: {},
        activeSheetIdsByCourse: {},
      };
    }

    const activeCourseIdSet = new Set(activeCourseIds);

    // Try already-warm RAM caches first (0 Firestore reads)
    const liveNotes = this.liveWatchers.get('notes');
    const liveSheets = this.liveWatchers.get('questionSheets');
    const liveQuestions = this.liveWatchers.get('questions');
    const now = Date.now();
    const notesAllCache = this.fallbackCache.get('notes::ALL');
    const sheetsAllCache = this.fallbackCache.get('questionSheets::ALL');

    let scopedNotes: StoredDoc[] | null = null;
    let scopedSheets: StoredDoc[] | null = null;

    if (liveNotes?.ready) {
      liveNotes.lastAccessedAt = now;
      scopedNotes = Array.from(liveNotes.docsMap.values()).filter((n) =>
        activeCourseIdSet.has(String(n.courseId || ''))
      );
    } else if (notesAllCache && notesAllCache.expiresAt > now) {
      scopedNotes = notesAllCache.items.filter((n) =>
        activeCourseIdSet.has(String(n.courseId || ''))
      );
    }

    if (liveSheets?.ready) {
      liveSheets.lastAccessedAt = now;
      scopedSheets = Array.from(liveSheets.docsMap.values()).filter((s) =>
        activeCourseIdSet.has(String(s.courseId || ''))
      );
    } else if (sheetsAllCache && sheetsAllCache.expiresAt > now) {
      scopedSheets = sheetsAllCache.items.filter((s) =>
        activeCourseIdSet.has(String(s.courseId || ''))
      );
    }

    // If not already warm in Admin cache, use a short-lived (2 min) campus+semester slot
    // so concurrent mobile syncs share 1 query without pinning all campuses permanently in RAM.
    const mobileSlotKey = `mobile_sync::${targetAt}::${activeSemNorm}`;
    const existingMobileSlot = this.fallbackCache.get(mobileSlotKey);

    if ((!scopedNotes || !scopedSheets) && existingMobileSlot && existingMobileSlot.expiresAt > now) {
      const slotMeta = existingMobileSlot.systemDoc as any;
      if (slotMeta && (!version || slotMeta.version >= version)) {
        if (!scopedNotes && Array.isArray(slotMeta.notes)) {
          scopedNotes = (slotMeta.notes as StoredDoc[]).filter((n) =>
            activeCourseIdSet.has(String(n.courseId || ''))
          );
        }
        if (!scopedSheets && Array.isArray(slotMeta.sheets)) {
          scopedSheets = (slotMeta.sheets as StoredDoc[]).filter((s) =>
            activeCourseIdSet.has(String(s.courseId || ''))
          );
        }
      }
    }

    if (!scopedNotes || !scopedSheets) {
      const fetched = await this.coalesce(`mobile_fetch::${targetAt}::${activeSemNorm}`, async () => {
        const allCampusCourseIds = scopedCourses
          .filter((c) => !(c.disabled === 1 || c.disabled === true))
          .map((c) => c.id);

        const chunks: string[][] = [];
        for (let i = 0; i < allCampusCourseIds.length; i += 10) {
          chunks.push(allCampusCourseIds.slice(i, i + 10));
        }

        const collectedNotes: StoredDoc[] = [];
        const collectedSheets: StoredDoc[] = [];
        const adminDb = getAdminFirestore();

        if (adminDb) {
          for (const chunk of chunks) {
            const [nSnap, sSnap] = await Promise.all([
              adminDb.collection('notes').where('courseId', 'in', chunk).get(),
              adminDb.collection('questionSheets').where('courseId', 'in', chunk).get(),
            ]);
            for (const d of nSnap.docs) {
              collectedNotes.push(serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc);
            }
            for (const d of sSnap.docs) {
              collectedSheets.push(serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc);
            }
          }
        } else {
          await ensureServerFirestoreAuth();
          for (const chunk of chunks) {
            const [nSnap, sSnap] = await Promise.all([
              getDocs(query(collection(serverDb, 'notes'), fsWhere('courseId', 'in', chunk))),
              getDocs(query(collection(serverDb, 'questionSheets'), fsWhere('courseId', 'in', chunk))),
            ]);
            for (const d of nSnap.docs) {
              collectedNotes.push({ id: d.id, ...(d.data() as Record<string, any>) } as StoredDoc);
            }
            for (const d of sSnap.docs) {
              collectedSheets.push({ id: d.id, ...(d.data() as Record<string, any>) } as StoredDoc);
            }
          }
        }

        this.metrics.firestoreLiveReads += Math.max(1, collectedNotes.length + collectedSheets.length);

        const rssNow = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
        if (rssNow < RENDER_RSS_SOFT_LIMIT_BYTES) {
          // Evict older mobile_sync slots to keep max 2 in RAM
          for (const k of Array.from(this.fallbackCache.keys())) {
            if (k.startsWith('mobile_sync::') && k !== mobileSlotKey) {
              this.fallbackCache.delete(k);
            }
          }
          const tSave = Date.now();
          this.fallbackCache.set(mobileSlotKey, {
            scopeKey: `${targetAt}::${activeSemNorm}`,
            items: [],
            systemDoc: { version, notes: collectedNotes, sheets: collectedSheets },
            fetchedAt: tSave,
            expiresAt: tSave + MOBILE_SYNC_SHORT_TTL_MS,
          });
        }

        return { notes: collectedNotes, sheets: collectedSheets };
      });

      if (!scopedNotes) {
        scopedNotes = fetched.notes.filter((n) => activeCourseIdSet.has(String(n.courseId || '')));
      }
      if (!scopedSheets) {
        scopedSheets = fetched.sheets.filter((s) => activeCourseIdSet.has(String(s.courseId || '')));
      }
    }

    const activeNoteIdsByCourse: Record<string, string[]> = {};
    for (const n of scopedNotes) {
      const cid = String(n.courseId || '');
      if (!cid) continue;
      if (!activeNoteIdsByCourse[cid]) activeNoteIdsByCourse[cid] = [];
      activeNoteIdsByCourse[cid].push(n.id);
    }

    const activeSheetIdsByCourse: Record<string, string[]> = {};
    for (const s of scopedSheets) {
      const cid = String(s.courseId || '');
      if (!cid) continue;
      if (!activeSheetIdsByCourse[cid]) activeSheetIdsByCourse[cid] = [];
      activeSheetIdsByCourse[cid].push(s.id);
    }

    const deltaNotes =
      sinceMs === 0
        ? scopedNotes
        : scopedNotes.filter((n) => {
            const ts = this.parseDocUpdatedMs(n);
            return ts === 0 || ts > sinceMs;
          });

    const deltaSheets =
      sinceMs === 0
        ? scopedSheets
        : scopedSheets.filter((s) => {
            const ts = this.parseDocUpdatedMs(s);
            return ts === 0 || ts > sinceMs;
          });

    // Only resolve legacy standalone questions for changed sheets that lack embedded questions
    const legacyQuestionsBySheet: Record<string, StoredDoc[]> = {};
    const sheetsNeedingLegacy = deltaSheets.filter(
      (s) => !Array.isArray(s.questions) || s.questions.length === 0
    );
    if (sheetsNeedingLegacy.length > 0) {
      if (liveQuestions?.ready) {
        liveQuestions.lastAccessedAt = Date.now();
        const neededSet = new Set(sheetsNeedingLegacy.map((s) => s.id));
        for (const q of liveQuestions.docsMap.values()) {
          const sid = String(q.sheetId || '');
          if (neededSet.has(sid)) {
            if (!legacyQuestionsBySheet[sid]) legacyQuestionsBySheet[sid] = [];
            legacyQuestionsBySheet[sid].push(q);
          }
        }
      } else {
        const adminDb = getAdminFirestore();
        const sIds = sheetsNeedingLegacy.map((s) => s.id);
        for (let i = 0; i < sIds.length; i += 10) {
          const chunk = sIds.slice(i, i + 10);
          if (adminDb) {
            const qSnap = await adminDb.collection('questions').where('sheetId', 'in', chunk).get();
            this.metrics.firestoreLiveReads += Math.max(1, qSnap.docs.length);
            for (const d of qSnap.docs) {
              const qObj = serializeAdminDocData({ id: d.id, ...d.data() }) as StoredDoc;
              const sid = String(qObj.sheetId || '');
              if (!legacyQuestionsBySheet[sid]) legacyQuestionsBySheet[sid] = [];
              legacyQuestionsBySheet[sid].push(qObj);
            }
          } else {
            await ensureServerFirestoreAuth();
            const qSnap = await getDocs(query(collection(serverDb, 'questions'), fsWhere('sheetId', 'in', chunk)));
            this.metrics.firestoreLiveReads += Math.max(1, qSnap.docs.length);
            for (const d of qSnap.docs) {
              const qObj = { id: d.id, ...(d.data() as Record<string, any>) } as StoredDoc;
              const sid = String(qObj.sheetId || '');
              if (!legacyQuestionsBySheet[sid]) legacyQuestionsBySheet[sid] = [];
              legacyQuestionsBySheet[sid].push(qObj);
            }
          }
        }
      }
    }

    return {
      upToDate: false,
      version,
      courses: scopedCourses,
      disciplines: allDisciplines,
      deltaNotes,
      deltaSheets,
      legacyQuestionsBySheet,
      activeNoteIdsByCourse,
      activeSheetIdsByCourse,
    };
  }
}

export const adminReadProxy = new AdminReadProxyEngine();

function getBearerFromReq(req: Request): string {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export function mountAdminProxyRoutes(
  app: Express,
  resolveRequestOriginRestriction: (req: Request, res: Response) => boolean
): void {
  app.use('/api/admin/proxy', (req: Request, res: Response, next) => {
    if (!resolveRequestOriginRestriction(req, res)) {
      return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Metrics & active watcher diagnostics
  app.get('/api/admin/proxy/metrics', async (req: Request, res: Response) => {
    try {
      await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      return res.json({ success: true, ...adminReadProxy.getMetrics() });
    } catch (err: any) {
      return res.status(err?.statusCode || 401).json({ success: false, error: err?.message });
    }
  });

  // Issue short-lived one-time HMAC ticket for browser EventSource SSE stream
  app.post('/api/admin/proxy/stream-ticket', async (req: Request, res: Response) => {
    try {
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const { ticket, expiresInSeconds } = adminReadProxy.issueStreamTicket(actor);
      return res.json({ success: true, ticket, expiresInSeconds });
    } catch (err: any) {
      return res.status(err?.statusCode || 401).json({ success: false, error: err?.message });
    }
  });

  // SSE stream authenticated by short-lived HMAC ticket (no Firebase ID token in URL!)
  app.get('/api/admin/proxy/events', (req: Request, res: Response) => {
    try {
      const ticket = String(req.query.ticket || '').trim();
      const identity = adminReadProxy.verifyAndConsumeStreamTicket(ticket);
      adminReadProxy.attachSseClient(req, res, identity);
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Invalid stream ticket.' });
    }
  });

  // Batch bootstrap multiple resources in a single HTTP request (cuts waterfall & reads)
  app.get('/api/admin/proxy/bootstrap', async (req: Request, res: Response) => {
    try {
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const rawKeys = String(req.query.keys || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);

      if (rawKeys.length === 0 || rawKeys.length > 20) {
        return res.status(400).json({
          success: false,
          error: 'Provide 1..20 comma-separated resource keys in ?keys=...',
        });
      }

      const validKeys: ProxyResourceKey[] = [];
      for (const k of rawKeys) {
        if (!isValidProxyResourceKey(k)) {
          return res.status(400).json({ success: false, error: `Unknown resource key: ${k}` });
        }
        if (!actor.isOverseer && OVERSEER_ONLY_KEYS.has(k)) {
          continue; // Skip overseer-only keys cleanly in bootstrap for Level 4 callers
        }
        validKeys.push(k);
      }

      const summaryProposals = req.query.summaryProposals !== '0';
      const summaryNotes = req.query.summaryNotes === '1';
      const forceRefresh = req.query.refresh === '1';

      const entries = await Promise.all(
        validKeys.map(async (key) => {
          const result = await adminReadProxy.getResourceForActor(key, actor, {
            summary:
              (key === 'mcp_proposals' && summaryProposals) || (key === 'notes' && summaryNotes),
            forceRefresh,
          });
          return [key, result.data] as const;
        })
      );

      const resources: Record<string, any> = {};
      for (const [k, data] of entries) {
        resources[k] = data;
      }

      return res.json({
        success: true,
        scope: {
          uid: actor.uid,
          level: actor.level,
          isOverseer: actor.isOverseer,
          campus: actor.isOverseer ? 'ALL' : actor.campus,
        },
        resources,
        proxyMetrics: adminReadProxy.getMetrics(),
      });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Bootstrap read failed.',
      });
    }
  });

  // Fetch single resource (collection or system doc)
  app.get('/api/admin/proxy/resource/:key', async (req: Request, res: Response) => {
    try {
      const key = String(req.params.key || '').trim();
      if (!isValidProxyResourceKey(key)) {
        return res.status(400).json({ success: false, error: `Unknown resource key: ${key}` });
      }
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const summary = req.query.summary === '1';
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const sheetId = typeof req.query.sheetId === 'string' ? req.query.sheetId : undefined;
      const university = typeof req.query.university === 'string' ? req.query.university : undefined;
      const forceRefresh = req.query.refresh === '1';

      const result = await adminReadProxy.getResourceForActor(key, actor, {
        summary,
        status,
        sheetId,
        university,
        forceRefresh,
      });

      return res.json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Failed to read proxied resource.',
      });
    }
  });

  // Fetch full single document (used on demand for full note / proposal / sheet inspection)
  app.get('/api/admin/proxy/doc/:collection/:id', async (req: Request, res: Response) => {
    try {
      const col = String(req.params.collection || '').trim();
      const docId = String(req.params.id || '').trim();
      if (!VALID_COLLECTION_KEYS.has(col as ProxyCollectionKey)) {
        return res.status(400).json({ success: false, error: `Invalid collection: ${col}` });
      }
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const docData = await adminReadProxy.getSingleDocForActor(
        col as ProxyCollectionKey,
        docId,
        actor
      );
      if (!docData) {
        return res.status(404).json({ success: false, error: `${col}/${docId} not found.` });
      }
      return res.json({ success: true, doc: docData });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Failed to fetch document.',
      });
    }
  });

  // Fetch videoQuestions subcollection for a note
  app.get('/api/admin/proxy/video-questions/:noteId', async (req: Request, res: Response) => {
    try {
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const items = await adminReadProxy.getNoteVideoQuestions(
        String(req.params.noteId || ''),
        actor
      );
      return res.json({ success: true, items });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Failed to fetch video questions.',
      });
    }
  });

  // Cached & campus-scoped single user lookup (AdminDevices, elevate/ban, screenshot grants)
  app.post('/api/admin/proxy/users/lookup', async (req: Request, res: Response) => {
    try {
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const { email, studentId, uid } = req.body || {};
      const userDoc = await adminReadProxy.lookupUserForActor(actor, { email, studentId, uid });
      if (!userDoc) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      return res.json({ success: true, user: userDoc });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Failed to lookup user.',
      });
    }
  });

  // Lightweight cache patch + SSE notification after client-side Firestore writes (0 Firestore reads!)
  app.post('/api/admin/proxy/mutate-notify', async (req: Request, res: Response) => {
    try {
      const actor = await adminReadProxy.resolveAdminActor(getBearerFromReq(req));
      const rawOps = Array.isArray(req.body?.ops)
        ? req.body.ops
        : req.body?.key
          ? [req.body]
          : [];

      if (rawOps.length === 0 || rawOps.length > 50) {
        return res.status(400).json({ success: false, error: 'Provide 1..50 mutation notifications.' });
      }

      for (const opItem of rawOps) {
        const key = String(opItem?.key || '').trim();
        if (!isValidProxyResourceKey(key)) continue;
        if (!actor.isOverseer && OVERSEER_ONLY_KEYS.has(key as ProxyResourceKey)) continue;

        const op: 'upsert' | 'remove' | 'invalidate' =
          opItem?.op === 'remove' || opItem?.op === 'invalidate' ? opItem.op : 'upsert';

        // Enforce Level 4 campus boundary on injected payloads
        if (!actor.isOverseer && op === 'upsert' && opItem?.docData && !isSystemKey(key as ProxyResourceKey)) {
          const at = opItem.docData.At;
          if (at && normalizeCampus(at) !== actor.campus) {
            continue;
          }
        }

        await adminReadProxy.notifyMutation({
          key: key as ProxyResourceKey,
          op,
          docId: opItem?.docId ? String(opItem.docId) : undefined,
          docData: opItem?.docData && typeof opItem.docData === 'object' ? opItem.docData : undefined,
          videoQuestionsNoteId: opItem?.videoQuestionsNoteId
            ? String(opItem.videoQuestionsNoteId)
            : undefined,
        });
      }

      return res.json({ success: true });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || 'Failed to process mutation notification.',
      });
    }
  });
}
