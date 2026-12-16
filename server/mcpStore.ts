import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  serverTimestamp,
} from 'firebase/firestore';
import { serverDb, ensureServerFirestoreAuth as ensureFirebaseServerAuth } from './firebaseServer.js';
import { getAdminAuth, markAdminAuthFailure } from './firebaseAdmin.js';
import { adminReadProxy } from './adminReadProxy.js';
import type {
  Course,
  Discipline,
  McpAuditLog,
  McpProposal,
  McpTokenRecord,
  Note,
  Question,
  QuestionSheet,
  UserProfile,
  VideoQuestion,
} from '../src/types/index.js';

export interface McpSessionContext {
  tokenId: string;
  tokenHash: string;
  tokenLabel: string;
  adminUid: string;
  adminUsername: string;
  adminEmail: string;
  adminLevel: '4' | '5';
  scopedCampus: string; // normalized lowercase campus e.g. 'futo'
  isOverseer: boolean;
  campusFeedHash?: string;
  campusFeedMap?: Record<string, string>;
}

const RUNTIME_MCP_SECRET =
  (process.env.MCP_TOKEN_SECRET && process.env.MCP_TOKEN_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');

const OVERSEER_EMAIL = 'successugochukwuchi@gmail.com';

let cachedFirebaseWebConfig: { apiKey?: string; projectId?: string } | null = null;
function getFirebaseWebConfig(): { apiKey?: string; projectId?: string } {
  if (cachedFirebaseWebConfig) return cachedFirebaseWebConfig;
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(process.cwd(), '../firebase-applet-config.json'),
    typeof __dirname !== 'undefined' ? path.resolve(__dirname, '../firebase-applet-config.json') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        cachedFirebaseWebConfig = JSON.parse(fs.readFileSync(p, 'utf-8'));
        return cachedFirebaseWebConfig || {};
      }
    } catch {}
  }
  cachedFirebaseWebConfig = { projectId: 'pantheon-study' };
  return cachedFirebaseWebConfig;
}

export async function ensureServerFirestoreAuth(): Promise<void> {
  await ensureFirebaseServerAuth();
}

export function normalizeCampus(val?: string | null): string {
  return String(val || 'futo').toLowerCase().trim() || 'futo';
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function isValidSha256Hex(input: unknown): input is string {
  return typeof input === 'string' && /^[a-f0-9]{64}$/.test(input);
}

export function signProposalIntegrity(payload: {
  actionType: string;
  targetCollection: string;
  courseId: string;
  At: string;
  baseHash: string;
  createdByTokenId: string;
  createdAt: string;
}): string {
  const canonical = JSON.stringify([
    payload.actionType,
    payload.targetCollection,
    payload.courseId,
    payload.At,
    payload.baseHash,
    payload.createdByTokenId,
    payload.createdAt,
  ]);
  return crypto.createHmac('sha256', RUNTIME_MCP_SECRET).update(canonical).digest('hex');
}

export function isAdminProfileEligible(
  profile: Partial<UserProfile> | null | undefined,
  verifiedEmail?: string
): { eligible: boolean; level: '4' | '5' | null; isOverseer: boolean; campus: string } {
  if (!profile) {
    return { eligible: false, level: null, isOverseer: false, campus: 'futo' };
  }
  if (profile.isBanned) {
    return { eligible: false, level: null, isOverseer: false, campus: 'futo' };
  }
  const emailLower = (verifiedEmail || profile.email || '').toLowerCase().trim();
  const levelStr = String(profile.level || '1').trim();
  const isOverseer = levelStr === '5' || emailLower === OVERSEER_EMAIL;
  const isLevel4 = levelStr === '4' || isOverseer;
  if (!isLevel4) {
    return { eligible: false, level: null, isOverseer: false, campus: 'futo' };
  }
  return {
    eligible: true,
    level: isOverseer ? '5' : '4',
    isOverseer,
    campus: normalizeCampus(profile.At),
  };
}

/**
 * Verifies a Firebase Auth ID token without requiring IAM permissions
 * (uses Identity Toolkit REST lookup, with optional firebase-admin fallback).
 */
export async function verifyFirebaseIdToken(
  idToken: string
): Promise<{ uid: string; email?: string; emailVerified?: boolean }> {
  const cleanToken = String(idToken || '').trim();
  if (!cleanToken) {
    throw new Error('Missing Firebase ID token.');
  }

  const adminAuth = getAdminAuth();
  if (adminAuth) {
    try {
      const decoded = await adminAuth.verifyIdToken(cleanToken, false);
      return {
        uid: String(decoded.uid),
        email: decoded.email ? String(decoded.email) : undefined,
        emailVerified: Boolean(decoded.email_verified),
      };
    } catch (err: any) {
      markAdminAuthFailure(err);
      const code = String(err?.code || '');
      if (code.startsWith('auth/id-token-expired') || code.startsWith('auth/argument-error')) {
        throw new Error(err?.message || 'Invalid or expired Firebase ID token.');
      }
      // Fall through to Identity Toolkit REST if Admin Auth cannot run cleanly
    }
  }

  const config = getFirebaseWebConfig();
  if (config.apiKey) {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: cleanToken }),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Invalid or expired Firebase session (${res.status}): ${errText.slice(0, 120)}`);
    }
    const data: any = await res.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user?.localId) {
      throw new Error('Firebase ID token did not resolve to a valid user.');
    }
    return {
      uid: String(user.localId),
      email: user.email ? String(user.email) : undefined,
      emailVerified: Boolean(user.emailVerified),
    };
  }

  throw new Error('Firebase Web API key is unavailable for ID token verification.');
}

export interface AuthenticatedUserContext {
  uid: string;
  email: string;
  username: string;
  studentId: string;
  level: string;
  isVendor: boolean;
  isAdmin: boolean;
  isOverseer: boolean;
  isVendorOrAdmin: boolean;
  campus: string;
}

export async function resolveUserContextFromFirebaseIdToken(
  idToken: string
): Promise<AuthenticatedUserContext> {
  const verified = await verifyFirebaseIdToken(idToken);
  const profile = (await adminReadProxy.getServerUserById(verified.uid)) as UserProfile | null;
  if (!profile) {
    throw new Error('User profile was not found.');
  }
  if (profile.isBanned) {
    throw new Error('Account has been suspended.');
  }
  const emailLower = (verified.email || profile.email || '').toLowerCase().trim();
  const levelStr = String(profile.level || '1').trim();
  const roleLower = String((profile as any).role || '').toLowerCase().trim();
  const deptLower = String(profile.department || '').toLowerCase().trim();
  const acadLower = String(profile.academicLevel || '').toLowerCase().trim();
  const isOverseer = levelStr === '5' || emailLower === OVERSEER_EMAIL || roleLower === 'overseer';
  const isAdmin =
    levelStr === '4' ||
    isOverseer ||
    Boolean((profile as any).isAdmin) ||
    roleLower === 'admin' ||
    roleLower === 'superadmin';
  const isVendor = levelStr === '3' || deptLower === 'vendor' || acadLower === 'vendor';
  return {
    uid: verified.uid,
    email: verified.email || profile.email || '',
    username: profile.username || profile.email || verified.uid,
    studentId: String(profile.studentId || ''),
    level: isOverseer ? '5' : levelStr,
    isVendor,
    isAdmin,
    isOverseer,
    isVendorOrAdmin: isVendor || isAdmin,
    campus: normalizeCampus(profile.At),
  };
}

export async function resolveAdminContextFromFirebaseIdToken(
  idToken: string
): Promise<{
  uid: string;
  email: string;
  username: string;
  level: '4' | '5';
  isOverseer: boolean;
  campus: string;
}> {
  const verified = await verifyFirebaseIdToken(idToken);
  const profile = (await adminReadProxy.getServerUserById(verified.uid)) as UserProfile | null;
  if (!profile) {
    throw new Error('Admin user profile was not found in Firestore.');
  }
  const check = isAdminProfileEligible(profile, verified.email);
  if (!check.eligible || !check.level) {
    throw new Error('Access denied: only active Level 4 or Level 5 administrators may use MCP.');
  }
  return {
    uid: verified.uid,
    email: verified.email || profile.email || '',
    username: profile.username || profile.email || verified.uid,
    level: check.level,
    isOverseer: check.isOverseer,
    campus: check.campus,
  };
}

export function generateScopedMcpTokenPayload(params: {
  adminUid: string;
  adminEmail: string;
  adminUsername: string;
  adminLevel: '4' | '5';
  campus: string;
  label: string;
  expiresInDays: number;
}): {
  rawToken: string;
  tokenRecord: Omit<McpTokenRecord, 'id'>;
  verifierRecord: {
    tokenId: string;
    tokenHash: string;
    label: string;
    adminUid: string;
    adminLevel: '4' | '5';
    At: string;
    createdAt: string;
    expiresAt: string;
    isRevoked: boolean;
  };
} {
  const safeDays = Math.min(Math.max(Math.floor(Number(params.expiresInDays) || 30), 1), 365);
  const tokenId = `tok_${crypto.randomBytes(8).toString('hex')}`;
  const secret = crypto.randomBytes(24).toString('base64url');
  const rawToken = `clmcp_${tokenId}_${secret}`;
  const tokenHash = sha256Hex(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);
  const cleanLabel = String(params.label || 'Admin MCP Agent').trim().slice(0, 80) || 'Admin MCP Agent';
  const normalizedAt = normalizeCampus(params.campus);

  const tokenRecord: Omit<McpTokenRecord, 'id'> = {
    tokenId,
    tokenPrefix: `${rawToken.slice(0, 14)}...${rawToken.slice(-4)}`,
    tokenHash,
    label: cleanLabel,
    adminUid: params.adminUid,
    adminEmail: params.adminEmail,
    adminUsername: params.adminUsername,
    adminLevel: params.adminLevel,
    At: normalizedAt,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    isRevoked: false,
  };

  const verifierRecord = {
    tokenId,
    tokenHash,
    label: cleanLabel,
    adminUid: params.adminUid,
    adminLevel: params.adminLevel,
    At: normalizedAt,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    isRevoked: false,
  };

  return { rawToken, tokenRecord, verifierRecord };
}

const TOKEN_AUTH_CACHE_TTL_MS = 5 * 60_000;
const COURSES_CACHE_TTL_MS = 10 * 60_000;
const NOTES_CACHE_TTL_MS = 10 * 60_000;
const SHEETS_CACHE_TTL_MS = 10 * 60_000;
const DISCIPLINES_CACHE_TTL_MS = 15 * 60_000;
const COURSE_SCOPED_CACHE_TTL_MS = 5 * 60_000;
const PROPOSALS_CACHE_TTL_MS = 120_000;
const READ_AUDIT_DEBOUNCE_MS = 3 * 60_000;
const TOKEN_TOUCH_DEBOUNCE_MS = 10 * 60_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const tokenAuthCache = new Map<
  string,
  { ctx: McpSessionContext; tokenExpiresAtMs: number; cacheExpiresAt: number }
>();

export function invalidateMcpTokenAuthCache(tokenIdOrHash?: string): void {
  if (!tokenIdOrHash) {
    tokenAuthCache.clear();
    return;
  }
  tokenAuthCache.delete(tokenIdOrHash);
  for (const [hash, entry] of tokenAuthCache.entries()) {
    if (entry.ctx.tokenId === tokenIdOrHash || hash === tokenIdOrHash) {
      tokenAuthCache.delete(hash);
    }
  }
}

/**
 * Authenticates an incoming MCP bearer token against mcp_token_verifiers/{sha256(token)}
 * and re-validates the issuing admin's live Level 4/5 profile and campus scope.
 * Uses Admin Read Proxy's live watcher + 5m RAM cache (with instant warm revocation checks)
 * so multi-call MCP sessions consume 0 repeated Firestore reads.
 */
export async function authenticateMcpBearerToken(rawToken: string): Promise<McpSessionContext> {
  const cleaned = String(rawToken || '').trim();
  if (!cleaned.startsWith('clmcp_') || cleaned.length < 24) {
    throw new Error('Malformed MCP access token.');
  }

  const tokenHash = sha256Hex(cleaned);
  const now = Date.now();
  const cached = tokenAuthCache.get(tokenHash);
  if (cached && cached.cacheExpiresAt > now) {
    if (cached.tokenExpiresAtMs > 0 && cached.tokenExpiresAtMs <= now) {
      tokenAuthCache.delete(tokenHash);
      throw new Error('This MCP access token has expired.');
    }
    const warmVerifier = adminReadProxy.getServerSingleDocIfWarm('mcp_token_verifiers', tokenHash);
    if (warmVerifier && warmVerifier.isRevoked) {
      tokenAuthCache.delete(tokenHash);
      throw new Error('This MCP access token has been revoked by an administrator.');
    }
    const warmUser = adminReadProxy.getServerSingleDocIfWarm('users', cached.ctx.adminUid);
    if (warmUser) {
      const check = isAdminProfileEligible(warmUser as UserProfile);
      if (!check.eligible || !check.level) {
        tokenAuthCache.delete(tokenHash);
        throw new Error('Token owner is no longer an active Level 4 or Level 5 administrator.');
      }
      if (!check.isOverseer && check.campus !== cached.ctx.scopedCampus) {
        tokenAuthCache.delete(tokenHash);
        throw new Error('Token campus scope no longer matches administrator campus.');
      }
    }
    mcpStore.recordCacheHit(2);
    return cached.ctx;
  }

  const verifierDoc = await adminReadProxy.getServerSingleDoc('mcp_token_verifiers', tokenHash, {
    startWatcher: true,
    ttlMs: TOKEN_AUTH_CACHE_TTL_MS,
    fallbackLoader: async () => {
      await ensureServerFirestoreAuth();
      const verifierSnap = await getDoc(doc(serverDb, 'mcp_token_verifiers', tokenHash));
      mcpStore.recordLiveReads(1);
      return verifierSnap.exists()
        ? { id: verifierSnap.id, ...(verifierSnap.data() as Record<string, any>) }
        : null;
    },
  });

  if (!verifierDoc) {
    throw new Error('Invalid MCP access token.');
  }

  const v = verifierDoc as any;
  if (v.isRevoked) {
    throw new Error('This MCP access token has been revoked by an administrator.');
  }
  const tokenExpiresAtMs = v.expiresAt ? new Date(v.expiresAt).getTime() : 0;
  if (tokenExpiresAtMs > 0 && tokenExpiresAtMs <= now) {
    throw new Error('This MCP access token has expired.');
  }

  // Re-verify admin record via shared 5m single-doc cache so demoted/banned admins lose access cleanly
  const userProfile = (await adminReadProxy.getServerUserById(
    String(v.adminUid || '')
  )) as UserProfile | null;
  if (!userProfile) {
    throw new Error('Token owner profile no longer exists.');
  }
  const check = isAdminProfileEligible(userProfile);
  if (!check.eligible || !check.level) {
    throw new Error('Token owner is no longer an active Level 4 or Level 5 administrator.');
  }

  // Enforce Level 4 campus lock dynamically too
  const tokenAt = normalizeCampus(v.At);
  if (!check.isOverseer && check.campus !== tokenAt) {
    throw new Error('Token campus scope no longer matches administrator campus.');
  }

  let campusFeedMap: Record<string, string> | undefined;
  if (check.isOverseer && v.campusFeedMap && typeof v.campusFeedMap === 'object') {
    const cleanMap: Record<string, string> = {};
    for (const [k, val] of Object.entries(v.campusFeedMap)) {
      if (isValidSha256Hex(val)) {
        cleanMap[normalizeCampus(k)] = val;
      }
    }
    if (Object.keys(cleanMap).length > 0) {
      campusFeedMap = cleanMap;
    }
  }
  const campusFeedHash = isValidSha256Hex(v.campusFeedHash) ? v.campusFeedHash : undefined;

  const ctx: McpSessionContext = {
    tokenId: String(v.tokenId),
    tokenHash,
    tokenLabel: String(v.label || 'Admin MCP Agent'),
    adminUid: String(v.adminUid),
    adminUsername: userProfile.username || userProfile.email || String(v.adminUid),
    adminEmail: userProfile.email || '',
    adminLevel: check.level,
    scopedCampus: check.isOverseer ? tokenAt : check.campus,
    isOverseer: check.isOverseer,
    ...(campusFeedHash ? { campusFeedHash } : {}),
    ...(campusFeedMap ? { campusFeedMap } : {}),
  };

  // Shorter auth cache TTL when campusFeedHash isn't stamped yet so newly synced feeds take effect quickly
  const authTtl = campusFeedHash ? TOKEN_AUTH_CACHE_TTL_MS : 10_000;
  tokenAuthCache.set(tokenHash, {
    ctx,
    tokenExpiresAtMs,
    cacheExpiresAt: now + authTtl,
  });

  return ctx;
}

export class McpFirestoreStore {
  private liveReads = 0;
  private cacheHits = 0;
  private estimatedReadsSaved = 0;

  private coursesCache: CacheEntry<Course[]> | null = null;
  private notesCache: CacheEntry<Note[]> | null = null;
  private sheetsCache: CacheEntry<QuestionSheet[]> | null = null;
  private disciplinesCache: CacheEntry<Discipline[]> | null = null;
  private courseByIdCache = new Map<string, CacheEntry<Course | null>>();
  private notesByCourseCache = new Map<string, CacheEntry<Note[]>>();
  private sheetsByCourseCache = new Map<string, CacheEntry<QuestionSheet[]>>();
  private proposalsCache = new Map<string, CacheEntry<McpProposal[]>>();
  private recentReadAuditAt = new Map<string, number>();
  private recentTokenTouchAt = new Map<string, number>();

  private inFlight = new Map<string, Promise<any>>();

  recordLiveReads(docCount: number): void {
    this.liveReads += Math.max(1, docCount);
  }

  recordCacheHit(estimatedDocsSaved: number): void {
    this.cacheHits += 1;
    this.estimatedReadsSaved += Math.max(1, estimatedDocsSaved);
  }

  getReadStats() {
    return {
      liveReads: this.liveReads,
      cacheHits: this.cacheHits,
      estimatedReadsSaved: this.estimatedReadsSaved,
      warmCollections: {
        courses: Boolean(this.coursesCache && this.coursesCache.expiresAt > Date.now()),
        notes: Boolean(this.notesCache && this.notesCache.expiresAt > Date.now()),
        questionSheets: Boolean(this.sheetsCache && this.sheetsCache.expiresAt > Date.now()),
        disciplines: Boolean(this.disciplinesCache && this.disciplinesCache.expiresAt > Date.now()),
      },
    };
  }

  invalidateProposalsCache(scopeHint?: string): void {
    if (!scopeHint) {
      this.proposalsCache.clear();
      return;
    }
    for (const key of Array.from(this.proposalsCache.keys())) {
      if (key.includes(scopeHint) || key.startsWith('overseer:')) {
        this.proposalsCache.delete(key);
      }
    }
  }

  invalidateCatalogCache(courseId?: string): void {
    if (courseId) {
      this.courseByIdCache.delete(courseId);
      this.notesByCourseCache.delete(courseId);
      this.sheetsByCourseCache.delete(courseId);
    } else {
      this.courseByIdCache.clear();
      this.notesByCourseCache.clear();
      this.sheetsByCourseCache.clear();
    }
    this.coursesCache = null;
    this.notesCache = null;
    this.sheetsCache = null;
    this.disciplinesCache = null;
    this.proposalsCache.clear();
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

  async listAllCourses(): Promise<Course[]> {
    const proxyCol = await adminReadProxy.getServerCollection('courses').catch(() => null);
    if (proxyCol) {
      this.recordCacheHit(Math.max(1, proxyCol.length));
      return proxyCol as Course[];
    }
    const now = Date.now();
    if (this.coursesCache && this.coursesCache.expiresAt > now) {
      this.recordCacheHit(Math.max(1, this.coursesCache.value.length));
      return this.coursesCache.value;
    }
    return this.coalesce('allCourses', async () => {
      await ensureServerFirestoreAuth();
      const snap = await getDocs(collection(serverDb, 'courses'));
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Course));
      this.recordLiveReads(list.length || 1);
      const exp = Date.now() + COURSES_CACHE_TTL_MS;
      this.coursesCache = { value: list, expiresAt: exp };
      for (const c of list) {
        this.courseByIdCache.set(c.id, { value: c, expiresAt: exp });
      }
      adminReadProxy.seedFallbackCollection('courses', 'ALL', list);
      return list;
    });
  }

  async listScopedCourses(ctx: McpSessionContext, requestedUniversity?: string): Promise<Course[]> {
    const all = await this.listAllCourses();
    const targetCampus = ctx.isOverseer
      ? requestedUniversity
        ? normalizeCampus(requestedUniversity)
        : null
      : ctx.scopedCampus;

    if (!targetCampus) return all;
    return all.filter((c) => normalizeCampus(c.At) === targetCampus);
  }

  private async getCourseByIdCached(courseId: string): Promise<Course | null> {
    const proxyCol = await adminReadProxy.getServerCollection('courses').catch(() => null);
    if (proxyCol) {
      const hit = (proxyCol as Course[]).find((c) => c.id === courseId) || null;
      this.recordCacheHit(1);
      return hit;
    }
    const now = Date.now();
    if (this.coursesCache && this.coursesCache.expiresAt > now) {
      const hit = this.coursesCache.value.find((c) => c.id === courseId) || null;
      this.recordCacheHit(1);
      return hit;
    }
    const perCourse = this.courseByIdCache.get(courseId);
    if (perCourse && perCourse.expiresAt > now) {
      this.recordCacheHit(1);
      return perCourse.value;
    }
    return this.coalesce(`course:${courseId}`, async () => {
      await ensureServerFirestoreAuth();
      const snap = await getDoc(doc(serverDb, 'courses', courseId));
      this.recordLiveReads(1);
      const course = snap.exists() ? ({ id: snap.id, ...snap.data() } as Course) : null;
      this.courseByIdCache.set(courseId, {
        value: course,
        expiresAt: Date.now() + COURSE_SCOPED_CACHE_TTL_MS,
      });
      return course;
    });
  }

  async getScopedCourseOrThrow(ctx: McpSessionContext, courseId: string): Promise<Course> {
    const course = await this.getCourseByIdCached(courseId);
    if (!course) {
      throw new Error(`Course "${courseId}" not found.`);
    }
    if (!ctx.isOverseer && normalizeCampus(course.At) !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: Course "${course.code}" belongs to "${normalizeCampus(course.At).toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }
    return course;
  }

  async listDisciplines(): Promise<Discipline[]> {
    const proxyCol = await adminReadProxy.getServerCollection('disciplines').catch(() => null);
    if (proxyCol) {
      this.recordCacheHit(Math.max(1, proxyCol.length));
      return proxyCol as Discipline[];
    }
    const now = Date.now();
    if (this.disciplinesCache && this.disciplinesCache.expiresAt > now) {
      this.recordCacheHit(Math.max(1, this.disciplinesCache.value.length));
      return this.disciplinesCache.value;
    }
    return this.coalesce('disciplines', async () => {
      await ensureServerFirestoreAuth();
      const snap = await getDocs(collection(serverDb, 'disciplines'));
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Discipline));
      this.recordLiveReads(list.length || 1);
      this.disciplinesCache = {
        value: list,
        expiresAt: Date.now() + DISCIPLINES_CACHE_TTL_MS,
      };
      adminReadProxy.seedFallbackCollection('disciplines', 'ALL', list);
      return list;
    });
  }

  async listAllNotes(): Promise<Note[]> {
    const proxyCol = await adminReadProxy.getServerCollection('notes').catch(() => null);
    if (proxyCol) {
      this.recordCacheHit(Math.max(1, proxyCol.length));
      return proxyCol as Note[];
    }
    const now = Date.now();
    if (this.notesCache && this.notesCache.expiresAt > now) {
      this.recordCacheHit(Math.max(1, this.notesCache.value.length));
      return this.notesCache.value;
    }
    return this.coalesce('allNotes', async () => {
      await ensureServerFirestoreAuth();
      const snap = await getDocs(collection(serverDb, 'notes'));
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Note));
      this.recordLiveReads(list.length || 1);
      this.notesCache = { value: list, expiresAt: Date.now() + NOTES_CACHE_TTL_MS };
      adminReadProxy.seedFallbackCollection('notes', 'ALL', list);
      return list;
    });
  }

  async listNotesForCourse(courseId: string): Promise<Note[]> {
    const proxyCol = await adminReadProxy.getServerCollection('notes').catch(() => null);
    if (proxyCol) {
      const filtered = (proxyCol as Note[]).filter((n) => n.courseId === courseId);
      this.recordCacheHit(Math.max(1, filtered.length));
      return filtered;
    }
    const now = Date.now();
    if (this.notesCache && this.notesCache.expiresAt > now) {
      const filtered = this.notesCache.value.filter((n) => n.courseId === courseId);
      this.recordCacheHit(Math.max(1, filtered.length));
      return filtered;
    }
    const perCourse = this.notesByCourseCache.get(courseId);
    if (perCourse && perCourse.expiresAt > now) {
      this.recordCacheHit(Math.max(1, perCourse.value.length));
      return perCourse.value;
    }
    return this.coalesce(`notesForCourse:${courseId}`, async () => {
      await ensureServerFirestoreAuth();
      const q = query(collection(serverDb, 'notes'), where('courseId', '==', courseId));
      const snap = await getDocs(q);
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Note));
      this.recordLiveReads(list.length || 1);
      this.notesByCourseCache.set(courseId, {
        value: list,
        expiresAt: Date.now() + COURSE_SCOPED_CACHE_TTL_MS,
      });
      return list;
    });
  }

  async getScopedNoteOrThrow(
    ctx: McpSessionContext,
    noteId: string
  ): Promise<{ note: Note; course: Course | null; effectiveCampus: string }> {
    let note: Note | null = null;
    const proxyCol = await adminReadProxy.getServerCollection('notes').catch(() => null);
    if (proxyCol) {
      note = (proxyCol as Note[]).find((n) => n.id === noteId) || null;
      if (note) this.recordCacheHit(1);
    }
    if (!note) {
      await ensureServerFirestoreAuth();
      const snap = await getDoc(doc(serverDb, 'notes', noteId));
      this.recordLiveReads(1);
      if (!snap.exists()) {
        throw new Error(`Note "${noteId}" not found.`);
      }
      note = { id: snap.id, ...snap.data() } as Note;
    }
    const course = note.courseId ? await this.getCourseByIdCached(note.courseId) : null;
    const effectiveCampus = normalizeCampus(note.At || course?.At);
    if (!ctx.isOverseer && effectiveCampus !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: Note "${note.title}" belongs to "${effectiveCampus.toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }
    return { note, course, effectiveCampus };
  }

  async listVideoQuestions(noteId: string): Promise<VideoQuestion[]> {
    const items = await adminReadProxy.getServerVideoQuestions(noteId);
    return items as VideoQuestion[];
  }

  async listAllQuestionSheets(): Promise<QuestionSheet[]> {
    const proxyCol = await adminReadProxy.getServerCollection('questionSheets').catch(() => null);
    if (proxyCol) {
      this.recordCacheHit(Math.max(1, proxyCol.length));
      return proxyCol as QuestionSheet[];
    }
    const now = Date.now();
    if (this.sheetsCache && this.sheetsCache.expiresAt > now) {
      this.recordCacheHit(Math.max(1, this.sheetsCache.value.length));
      return this.sheetsCache.value;
    }
    return this.coalesce('allSheets', async () => {
      await ensureServerFirestoreAuth();
      const snap = await getDocs(collection(serverDb, 'questionSheets'));
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as QuestionSheet));
      this.recordLiveReads(list.length || 1);
      this.sheetsCache = { value: list, expiresAt: Date.now() + SHEETS_CACHE_TTL_MS };
      adminReadProxy.seedFallbackCollection('questionSheets', 'ALL', list);
      return list;
    });
  }

  async listSheetsForCourse(courseId: string): Promise<QuestionSheet[]> {
    const proxyCol = await adminReadProxy.getServerCollection('questionSheets').catch(() => null);
    if (proxyCol) {
      const filtered = (proxyCol as QuestionSheet[]).filter((s) => s.courseId === courseId);
      this.recordCacheHit(Math.max(1, filtered.length));
      return filtered;
    }
    const now = Date.now();
    if (this.sheetsCache && this.sheetsCache.expiresAt > now) {
      const filtered = this.sheetsCache.value.filter((s) => s.courseId === courseId);
      this.recordCacheHit(Math.max(1, filtered.length));
      return filtered;
    }
    const perCourse = this.sheetsByCourseCache.get(courseId);
    if (perCourse && perCourse.expiresAt > now) {
      this.recordCacheHit(Math.max(1, perCourse.value.length));
      return perCourse.value;
    }
    return this.coalesce(`sheetsForCourse:${courseId}`, async () => {
      await ensureServerFirestoreAuth();
      const q = query(collection(serverDb, 'questionSheets'), where('courseId', '==', courseId));
      const snap = await getDocs(q);
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() } as QuestionSheet));
      this.recordLiveReads(list.length || 1);
      this.sheetsByCourseCache.set(courseId, {
        value: list,
        expiresAt: Date.now() + COURSE_SCOPED_CACHE_TTL_MS,
      });
      return list;
    });
  }

  async getScopedSheetOrThrow(
    ctx: McpSessionContext,
    sheetId: string
  ): Promise<{ sheet: QuestionSheet; questions: Question[]; course: Course | null; effectiveCampus: string }> {
    let sheet: QuestionSheet | null = null;
    const proxyCol = await adminReadProxy.getServerCollection('questionSheets').catch(() => null);
    if (proxyCol) {
      sheet = (proxyCol as QuestionSheet[]).find((s) => s.id === sheetId) || null;
      if (sheet) this.recordCacheHit(1);
    }
    if (!sheet) {
      await ensureServerFirestoreAuth();
      const snap = await getDoc(doc(serverDb, 'questionSheets', sheetId));
      this.recordLiveReads(1);
      if (!snap.exists()) {
        throw new Error(`QuestionSheet "${sheetId}" not found.`);
      }
      sheet = { id: snap.id, ...snap.data() } as QuestionSheet;
    }
    const course = sheet.courseId ? await this.getCourseByIdCached(sheet.courseId) : null;
    const effectiveCampus = normalizeCampus(sheet.At || course?.At);
    if (!ctx.isOverseer && effectiveCampus !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: QuestionSheet "${sheetId}" belongs to "${effectiveCampus.toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }

    const questions = await this.resolveSheetQuestions(sheet);
    return { sheet, questions, course, effectiveCampus };
  }

  async resolveSheetQuestions(sheet: QuestionSheet): Promise<Question[]> {
    if (Array.isArray(sheet.questions) && sheet.questions.length > 0) {
      return [...sheet.questions].sort((a, b) => (a.order || 0) - (b.order || 0));
    }
    const items = await adminReadProxy.getServerQuestionsForSheet(sheet.id, async () => {
      await ensureServerFirestoreAuth();
      const q = query(collection(serverDb, 'questions'), where('sheetId', '==', sheet.id));
      const snap = await getDocs(q);
      const list = snap.docs
        .map((d) => ({ id: d.id, ...d.data() } as Question))
        .sort((a, b) => (a.order || 0) - (b.order || 0));
      this.recordLiveReads(list.length || 1);
      return list;
    });
    return (items as Question[]).sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  private sanitizeProposalForOutput(p: McpProposal): McpProposal {
    const copy: any = { ...p };
    delete copy.lastEditedByTokenHash;
    return copy as McpProposal;
  }

  private resolveTargetCampusFeedHash(ctx: McpSessionContext, targetCampus: string): string | undefined {
    const cleanCampus = normalizeCampus(targetCampus);
    if (ctx.isOverseer && ctx.campusFeedMap?.[cleanCampus]) {
      return ctx.campusFeedMap[cleanCampus];
    }
    if (cleanCampus === ctx.scopedCampus && isValidSha256Hex(ctx.campusFeedHash)) {
      return ctx.campusFeedHash;
    }
    return undefined;
  }

  private resolveReadableFeedHashes(
    ctx: McpSessionContext,
    requestedUniversity?: string
  ): { hashes: string[]; targetCampusFilter: string | null } {
    if (!ctx.isOverseer) {
      if (requestedUniversity && normalizeCampus(requestedUniversity) !== ctx.scopedCampus) {
        throw new Error(
          `Campus scope violation: Your Level 4 token is restricted to "${ctx.scopedCampus.toUpperCase()}".`
        );
      }
      const hashes = Array.from(
        new Set([ctx.campusFeedHash, ctx.tokenHash].filter((h): h is string => isValidSha256Hex(h)))
      );
      return { hashes, targetCampusFilter: ctx.scopedCampus };
    }

    if (requestedUniversity) {
      const targetUni = normalizeCampus(requestedUniversity);
      const specificFeed =
        ctx.campusFeedMap?.[targetUni] ||
        (targetUni === ctx.scopedCampus ? ctx.campusFeedHash : undefined);
      const hashes = Array.from(
        new Set([specificFeed, ctx.tokenHash].filter((h): h is string => isValidSha256Hex(h)))
      );
      return { hashes, targetCampusFilter: targetUni };
    }

    const mapValues = ctx.campusFeedMap ? Object.values(ctx.campusFeedMap) : [];
    const hashes = Array.from(
      new Set(
        [...mapValues, ctx.campusFeedHash, ctx.tokenHash].filter((h): h is string =>
          isValidSha256Hex(h)
        )
      )
    );
    return { hashes, targetCampusFilter: null };
  }

  private pickNewerProposal(a: McpProposal, b: McpProposal): McpProposal {
    const revA = Number(a.revisionCount || 0);
    const revB = Number(b.revisionCount || 0);
    if (revB !== revA) return revB > revA ? b : a;
    const timeA = String(a.updatedAt || a.reviewedAt || a.createdAt || '');
    const timeB = String(b.updatedAt || b.reviewedAt || b.createdAt || '');
    return timeB > timeA ? b : a;
  }

  async createStagingProposal(
    ctx: McpSessionContext,
    proposal: Omit<McpProposal, 'id'>
  ): Promise<string> {
    await ensureServerFirestoreAuth();
    const cleanPayload = JSON.parse(JSON.stringify(proposal));
    const approxSize = Buffer.byteLength(JSON.stringify(cleanPayload), 'utf8');
    if (approxSize > 450_000) {
      throw new Error(
        `Proposal payload too large (${Math.round(approxSize / 1024)}KB). Max allowed per proposal is 450KB.`
      );
    }
    const proposalRef = doc(collection(serverDb, 'mcp_proposals'));
    try {
      await setDoc(proposalRef, cleanPayload);
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (msg.toLowerCase().includes('permission') || err?.code === 'permission-denied') {
        console.error('[MCPStore] createStagingProposal permission-denied:', {
          actionType: cleanPayload.actionType,
          targetCollection: cleanPayload.targetCollection,
          courseId: cleanPayload.courseId,
          At: cleanPayload.At,
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          adminLevel: ctx.adminLevel,
        });
        throw new Error(
          `Firestore denied staging proposal creation for ${cleanPayload.actionType} (${cleanPayload.courseId}, campus=${cleanPayload.At}, tokenId=${ctx.tokenId}, level=${ctx.adminLevel}): ${msg}`
        );
      }
      throw err;
    }

    const targetCampus = normalizeCampus(cleanPayload.At || ctx.scopedCampus);
    const mirrorPayload = { ...cleanPayload, id: proposalRef.id };
    delete mirrorPayload.lastEditedByTokenHash;
    const mirrorHashes = Array.from(
      new Set(
        [ctx.tokenHash, this.resolveTargetCampusFeedHash(ctx, targetCampus)].filter(
          (h): h is string => isValidSha256Hex(h)
        )
      )
    );
    await Promise.all(
      mirrorHashes.map((feedHash) =>
        setDoc(doc(serverDb, 'mcp_token_verifiers', feedHash, 'staged', proposalRef.id), mirrorPayload).catch(
          (mirrorErr: any) => {
            console.warn(
              '[MCPStore] Staged mirror write warning:',
              mirrorErr?.message || mirrorErr
            );
          }
        )
      )
    );

    this.invalidateProposalsCache(targetCampus);
    void adminReadProxy.notifyMutation({
      key: 'mcp_proposals',
      op: 'upsert',
      docId: proposalRef.id,
      docData: mirrorPayload,
    });
    return proposalRef.id;
  }

  async getScopedProposalOrThrow(
    ctx: McpSessionContext,
    proposalId: string
  ): Promise<McpProposal> {
    const cleanId = String(proposalId || '').trim();
    if (!cleanId) {
      throw new Error('proposalId is required.');
    }

    let found: McpProposal | null = null;

    // 0. Check/start shared Admin Read-Proxy watcher first (0 reads once warm)
    const serverProposals = await adminReadProxy.getServerCollection('mcp_proposals').catch(() => null);
    if (serverProposals) {
      const hit = (serverProposals as McpProposal[]).find((p) => p.id === cleanId);
      if (hit) {
        found = hit;
        this.recordCacheHit(1);
      }
    }

    // 1. Check warm local/proxy proposal caches if shared watcher wasn't available
    if (!found) {
      const proxyProposals = adminReadProxy.getWarmScopedProposals(
        ctx.isOverseer ? null : ctx.scopedCampus
      );
      if (proxyProposals) {
        const hit = proxyProposals.find((p) => p.id === cleanId) as McpProposal | undefined;
        if (hit && (ctx.isOverseer || normalizeCampus(hit.At) === ctx.scopedCampus)) {
          found = hit;
          this.recordCacheHit(1);
        }
      }
    }

    const now = Date.now();
    if (!found) {
      for (const entry of this.proposalsCache.values()) {
        if (entry.expiresAt <= now) continue;
        const hit = entry.value.find((p) => p.id === cleanId);
        if (hit) {
          if (ctx.isOverseer || normalizeCampus(hit.At) === ctx.scopedCampus) {
            found = hit;
            this.recordCacheHit(1);
            break;
          }
        }
      }
    }

    // 2. Check shared scope feeds + token staged mirror (only needed when Admin SDK watcher isn't warm)
    if (!found && !serverProposals) {
      await ensureServerFirestoreAuth();
      const { hashes } = this.resolveReadableFeedHashes(ctx);
      for (const feedHash of hashes) {
        try {
          const stagedSnap = await getDoc(
            doc(serverDb, 'mcp_token_verifiers', feedHash, 'staged', cleanId)
          );
          this.recordLiveReads(1);
          if (stagedSnap.exists()) {
            const candidate = { id: stagedSnap.id, ...stagedSnap.data() } as McpProposal;
            found = found ? this.pickNewerProposal(found, candidate) : candidate;
          }
        } catch {}
      }
    }

    // 3. Direct mcp_proposals fallback
    if (!found) {
      try {
        await ensureServerFirestoreAuth();
        const directSnap = await getDoc(doc(serverDb, 'mcp_proposals', cleanId));
        this.recordLiveReads(1);
        if (directSnap.exists()) {
          found = { id: directSnap.id, ...directSnap.data() } as McpProposal;
        }
      } catch {}
    }

    if (!found) {
      throw new Error(
        `Staged proposal "${cleanId}" was not found for this MCP token or campus scope.`
      );
    }

    if (!ctx.isOverseer && normalizeCampus(found.At) !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: Proposal "${cleanId}" belongs to "${normalizeCampus(found.At).toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }

    return this.sanitizeProposalForOutput(found);
  }

  private async loadAllScopedProposals(
    ctx: McpSessionContext,
    requestedUniversity?: string
  ): Promise<McpProposal[]> {
    const { hashes, targetCampusFilter } = this.resolveReadableFeedHashes(ctx, requestedUniversity);

    // 0. Prefer shared Admin SDK live watcher on mcp_proposals (0 extra reads across all scopes/tools)
    const serverProposals = await adminReadProxy.getServerCollection('mcp_proposals').catch(() => null);
    if (serverProposals) {
      let items = serverProposals as McpProposal[];
      if (targetCampusFilter) {
        items = items.filter((p) => normalizeCampus(p.At) === targetCampusFilter);
      }
      items = [...items].sort((a, b) =>
        (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
      );
      this.recordCacheHit(Math.max(1, items.length));
      return items;
    }

    const proxyWarm = adminReadProxy.getWarmScopedProposals(targetCampusFilter);
    if (proxyWarm && proxyWarm.length > 0) {
      this.recordCacheHit(Math.max(1, proxyWarm.length));
      return proxyWarm as McpProposal[];
    }

    const scopePrefix = ctx.isOverseer
      ? targetCampusFilter
        ? `overseer:${targetCampusFilter}`
        : 'overseer:all'
      : `campus:${ctx.scopedCampus}`;
    const cacheKey = `${scopePrefix}:${hashes.join(',')}`;

    const cached = this.proposalsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.recordCacheHit(Math.max(1, cached.value.length));
      return cached.value;
    }

    return this.coalesce(`proposals:${cacheKey}`, async () => {
      await ensureServerFirestoreAuth();
      const mergedById = new Map<string, McpProposal>();

      await Promise.all(
        hashes.map(async (feedHash) => {
          try {
            const snap = await getDocs(
              collection(serverDb, 'mcp_token_verifiers', feedHash, 'staged')
            );
            this.recordLiveReads(snap.docs.length || 1);
            for (const d of snap.docs) {
              const docData = { id: d.id, ...d.data() } as McpProposal;
              const existing = mergedById.get(docData.id);
              mergedById.set(
                docData.id,
                existing ? this.pickNewerProposal(existing, docData) : docData
              );
            }
          } catch {
            // Skip unreadable mirror/feed cleanly
          }
        })
      );

      // Direct mcp_proposals fallback only when shared feeds yielded nothing
      if (mergedById.size === 0) {
        try {
          const directQuery = targetCampusFilter
            ? query(collection(serverDb, 'mcp_proposals'), where('At', '==', targetCampusFilter))
            : collection(serverDb, 'mcp_proposals');
          const snap = await getDocs(directQuery);
          this.recordLiveReads(snap.docs.length || 1);
          for (const d of snap.docs) {
            mergedById.set(d.id, { id: d.id, ...d.data() } as McpProposal);
          }
        } catch {
          // Expected under strict rules when using anonymous server session
        }
      }

      let items = Array.from(mergedById.values());
      if (targetCampusFilter) {
        items = items.filter((p) => normalizeCampus(p.At) === targetCampusFilter);
      }

      items.sort((a, b) =>
        (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
      );

      this.proposalsCache.set(cacheKey, {
        value: items,
        expiresAt: Date.now() + PROPOSALS_CACHE_TTL_MS,
      });
      adminReadProxy.seedFallbackCollection(
        'mcp_proposals',
        targetCampusFilter ? `campus:${targetCampusFilter}` : 'ALL',
        items
      );

      return items;
    });
  }

  async listScopedProposalsPaginated(
    ctx: McpSessionContext,
    filters?: {
      status?: 'pending' | 'approved' | 'rejected';
      courseId?: string;
      actionType?: string;
      targetDocId?: string;
      university?: string;
      limit?: number;
      offset?: number;
    }
  ): Promise<{
    scope: {
      adminLevel: '4' | '5';
      isOverseer: boolean;
      effectiveCampus: string;
    };
    totalMatching: number;
    returnedCount: number;
    offset: number;
    limit: number;
    hasMore: boolean;
    nextOffset: number | null;
    statusBreakdown: {
      pending: number;
      approved: number;
      rejected: number;
    };
    proposals: McpProposal[];
  }> {
    const allScoped = await this.loadAllScopedProposals(ctx, filters?.university);

    // Filter by courseId/actionType/targetDocId first so statusBreakdown matches the filtered target
    let preStatus = allScoped;
    if (filters?.courseId) {
      preStatus = preStatus.filter((p) => p.courseId === filters.courseId);
    }
    if (filters?.actionType) {
      preStatus = preStatus.filter((p) => p.actionType === filters.actionType);
    }
    if (filters?.targetDocId) {
      preStatus = preStatus.filter((p) => p.targetDocId === filters.targetDocId);
    }

    const statusBreakdown = {
      pending: preStatus.filter((p) => p.status === 'pending').length,
      approved: preStatus.filter((p) => p.status === 'approved').length,
      rejected: preStatus.filter((p) => p.status === 'rejected').length,
    };

    const matched = filters?.status
      ? preStatus.filter((p) => p.status === filters.status)
      : preStatus;

    const totalMatching = matched.length;
    const offset = Math.max(Math.floor(Number(filters?.offset) || 0), 0);
    const limit = Math.min(Math.max(Math.floor(Number(filters?.limit) || 25), 1), 100);
    const slice = matched.slice(offset, offset + limit).map((p) => this.sanitizeProposalForOutput(p));
    const hasMore = offset + slice.length < totalMatching;

    return {
      scope: {
        adminLevel: ctx.adminLevel,
        isOverseer: ctx.isOverseer,
        effectiveCampus: ctx.isOverseer
          ? filters?.university
            ? normalizeCampus(filters.university)
            : 'ALL'
          : ctx.scopedCampus,
      },
      totalMatching,
      returnedCount: slice.length,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + slice.length : null,
      statusBreakdown,
      proposals: slice,
    };
  }

  async listScopedProposals(
    ctx: McpSessionContext,
    filters?: {
      status?: 'pending' | 'approved' | 'rejected';
      courseId?: string;
      actionType?: string;
      targetDocId?: string;
      university?: string;
      limit?: number;
      offset?: number;
    }
  ): Promise<McpProposal[]> {
    const res = await this.listScopedProposalsPaginated(ctx, filters);
    return res.proposals;
  }

  async findPendingProposalForTarget(
    ctx: McpSessionContext,
    criteria: {
      actionType: McpProposal['actionType'];
      courseId?: string;
      targetDocId?: string | null;
      title?: string;
      year?: string;
      semester?: string;
      academicLevel?: string;
    }
  ): Promise<McpProposal | null> {
    const allScoped = await this.loadAllScopedProposals(ctx);
    const pending = allScoped.filter(
      (p) =>
        p.status === 'pending' &&
        (!criteria.courseId || p.courseId === criteria.courseId) &&
        p.actionType === criteria.actionType
    );

    if (criteria.actionType === 'update_note') {
      return pending.find((p) => p.targetDocId === criteria.targetDocId) || null;
    }
    if (criteria.actionType === 'create_note') {
      const targetTitle = String(criteria.title || '').trim().toLowerCase();
      return (
        pending.find(
          (p) =>
            p.courseId === criteria.courseId &&
            String(p.proposedPayload?.title || '').trim().toLowerCase() === targetTitle
        ) || null
      );
    }
    if (criteria.actionType === 'create_question_sheet') {
      return (
        pending.find(
          (p) =>
            p.courseId === criteria.courseId &&
            String(p.proposedPayload?.year || '').trim() === String(criteria.year || '').trim() &&
            String(p.proposedPayload?.semester || '') === String(criteria.semester || '') &&
            String(p.proposedPayload?.academicLevel || '').trim() ===
              String(criteria.academicLevel || '').trim()
        ) || null
      );
    }
    if (criteria.actionType === 'add_questions' || criteria.actionType === 'update_questions') {
      return pending.find((p) => p.targetDocId === criteria.targetDocId) || null;
    }
    return null;
  }

  async updatePendingStagingProposal(
    ctx: McpSessionContext,
    proposalId: string,
    updates: {
      rationale: string;
      baseHash: string;
      proposedPayload: Record<string, any>;
      beforeSnapshot?: Record<string, any> | null;
      diffSummary: McpProposal['diffSummary'];
      verificationReport: McpProposal['verificationReport'];
      serverIntegrity: string;
      updatedAt: string;
      revisionCount: number;
    },
    existingForMirror?: McpProposal
  ): Promise<void> {
    await ensureServerFirestoreAuth();
    const cleanPatch = JSON.parse(
      JSON.stringify({
        rationale: updates.rationale,
        baseHash: updates.baseHash,
        proposedPayload: updates.proposedPayload,
        ...(updates.beforeSnapshot !== undefined ? { beforeSnapshot: updates.beforeSnapshot } : {}),
        diffSummary: updates.diffSummary,
        verificationReport: updates.verificationReport,
        serverIntegrity: updates.serverIntegrity,
        updatedAt: updates.updatedAt,
        revisionCount: updates.revisionCount,
        lastEditedByTokenId: ctx.tokenId,
        lastEditedByTokenLabel: ctx.tokenLabel,
        lastEditedByAdminUid: ctx.adminUid,
        lastEditedByAdminName: ctx.adminUsername,
        lastEditedByTokenHash: ctx.tokenHash,
      })
    );

    const approxSize = Buffer.byteLength(JSON.stringify(cleanPatch), 'utf8');
    if (approxSize > 450_000) {
      throw new Error(
        `Revised proposal payload too large (${Math.round(approxSize / 1024)}KB). Max allowed per proposal is 450KB.`
      );
    }

    try {
      await updateDoc(doc(serverDb, 'mcp_proposals', proposalId), cleanPatch);
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (msg.toLowerCase().includes('permission') || err?.code === 'permission-denied') {
        console.error('[MCPStore] updatePendingStagingProposal permission-denied:', {
          proposalId,
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          adminLevel: ctx.adminLevel,
          scopedCampus: ctx.scopedCampus,
        });
        throw new Error(
          `Firestore denied updating pending proposal "${proposalId}" (tokenId=${ctx.tokenId}, level=${ctx.adminLevel}): it may already be approved/rejected or outside your campus scope. (${msg})`
        );
      }
      throw err;
    }

    let baseMirror = existingForMirror;
    if (!baseMirror) {
      try {
        baseMirror = await this.getScopedProposalOrThrow(ctx, proposalId);
      } catch {}
    }
    const targetCampus = normalizeCampus(baseMirror?.At || ctx.scopedCampus);
    const mirrorHashes = Array.from(
      new Set(
        [ctx.tokenHash, this.resolveTargetCampusFeedHash(ctx, targetCampus)].filter(
          (h): h is string => isValidSha256Hex(h)
        )
      )
    );

    const mirrorDocPayload = baseMirror
      ? JSON.parse(
          JSON.stringify({
            ...baseMirror,
            ...cleanPatch,
            id: proposalId,
            courseId: baseMirror.courseId,
            At: targetCampus,
            status: 'pending',
          })
        )
      : JSON.parse(
          JSON.stringify({
            ...cleanPatch,
            At: targetCampus,
            status: 'pending',
            ...(cleanPatch?.proposedPayload?.courseId
              ? { courseId: cleanPatch.proposedPayload.courseId }
              : {}),
          })
        );
    delete mirrorDocPayload.lastEditedByTokenHash;

    await Promise.all(
      mirrorHashes.map((feedHash) =>
        setDoc(
          doc(serverDb, 'mcp_token_verifiers', feedHash, 'staged', proposalId),
          mirrorDocPayload,
          { merge: true }
        ).catch((mirrorErr: any) => {
          console.warn(
            '[MCPStore] Staged mirror update warning:',
            mirrorErr?.message || mirrorErr
          );
        })
      )
    );
    this.invalidateProposalsCache(targetCampus);
    void adminReadProxy.notifyMutation({
      key: 'mcp_proposals',
      op: 'upsert',
      docId: proposalId,
      docData: mirrorDocPayload,
    });
  }

  async deletePendingStagingProposal(
    ctx: McpSessionContext,
    proposalId: string
  ): Promise<void> {
    await ensureServerFirestoreAuth();
    const cleanId = String(proposalId || '').trim();
    if (!cleanId) {
      throw new Error('proposalId is required.');
    }
    if (!isValidSha256Hex(ctx.tokenHash)) {
      throw new Error('Invalid MCP token verifier context.');
    }

    // Resolve target campus before deletion so we also remove from shared campus feed mirror
    let targetCampus = ctx.scopedCampus;
    try {
      const existing = await this.getScopedProposalOrThrow(ctx, cleanId);
      if (existing?.At) targetCampus = normalizeCampus(existing.At);
    } catch {}

    const proposalRef = doc(serverDb, 'mcp_proposals', cleanId);
    // Step 1: Stamp short-lived delete intent verified against mcp_token_verifiers & campus scope.
    await updateDoc(proposalRef, {
      deleteRequestedByTokenHash: ctx.tokenHash,
      deleteRequestedAt: serverTimestamp(),
    });

    // Step 2: Delete the pending proposal document from mcp_proposals.
    await deleteDoc(proposalRef);

    // Step 3: Best-effort cleanup of token-scoped & shared campus feed staged mirrors.
    const mirrorHashes = Array.from(
      new Set(
        [
          ctx.tokenHash,
          this.resolveTargetCampusFeedHash(ctx, targetCampus),
          ...(ctx.isOverseer && ctx.campusFeedMap ? Object.values(ctx.campusFeedMap) : []),
        ].filter((h): h is string => isValidSha256Hex(h))
      )
    );
    await Promise.all(
      mirrorHashes.map((feedHash) =>
        deleteDoc(doc(serverDb, 'mcp_token_verifiers', feedHash, 'staged', cleanId)).catch(() => {})
      )
    );
    this.invalidateProposalsCache(targetCampus);
    void adminReadProxy.notifyMutation({
      key: 'mcp_proposals',
      op: 'remove',
      docId: cleanId,
    });
  }

  async appendAuditLog(entry: Omit<McpAuditLog, 'id'>): Promise<void> {
    try {
      const toolName = String((entry as any).toolName || '').trim();
      const isMutatingTool =
        toolName.startsWith('propose_') ||
        toolName === 'update_pending_proposal' ||
        toolName === 'delete_staged_proposal';
      const isReadOnlyToolCall =
        entry.eventType === 'tool_call' && entry.status === 'ok' && !isMutatingTool;

      if (isReadOnlyToolCall) {
        const now = Date.now();
        const debounceKey = `${entry.tokenId || 'anon'}::${toolName || entry.targetSummary || ''}`;
        const lastLoggedAt = this.recentReadAuditAt.get(debounceKey) || 0;
        if (now - lastLoggedAt < READ_AUDIT_DEBOUNCE_MS) {
          return;
        }
        this.recentReadAuditAt.set(debounceKey, now);
        if (this.recentReadAuditAt.size > 500) {
          for (const [k, ts] of this.recentReadAuditAt.entries()) {
            if (now - ts >= READ_AUDIT_DEBOUNCE_MS) {
              this.recentReadAuditAt.delete(k);
            }
          }
        }
      }

      await ensureServerFirestoreAuth();
      const added = await addDoc(collection(serverDb, 'mcp_audit_logs'), entry);
      void adminReadProxy.notifyMutation({
        key: 'mcp_audit_logs',
        op: 'upsert',
        docId: added.id,
        docData: { id: added.id, ...entry },
      });
    } catch (err: any) {
      console.warn('[MCPAuditLog] Could not persist audit log:', err?.message || err);
    }
  }

  async touchTokenLastUsed(tokenHash: string): Promise<void> {
    try {
      const now = Date.now();
      const lastTouched = this.recentTokenTouchAt.get(tokenHash) || 0;
      if (now - lastTouched < TOKEN_TOUCH_DEBOUNCE_MS) {
        return;
      }
      this.recentTokenTouchAt.set(tokenHash, now);
      await ensureServerFirestoreAuth();
      await updateDoc(doc(serverDb, 'mcp_token_verifiers', tokenHash), {
        lastUsedAt: new Date(now).toISOString(),
      });
    } catch {
      // Non-fatal: verifier update may be restricted to admins under Firestore rules
    }
  }
}

export const mcpStore = new McpFirestoreStore();
