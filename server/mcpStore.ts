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
  await ensureServerFirestoreAuth();
  const userSnap = await getDoc(doc(serverDb, 'users', verified.uid));
  if (!userSnap.exists()) {
    throw new Error('User profile was not found.');
  }
  const profile = userSnap.data() as UserProfile;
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
  await ensureServerFirestoreAuth();
  const userSnap = await getDoc(doc(serverDb, 'users', verified.uid));
  if (!userSnap.exists()) {
    throw new Error('Admin user profile was not found in Firestore.');
  }
  const profile = userSnap.data() as UserProfile;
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

/**
 * Authenticates an incoming MCP bearer token against mcp_token_verifiers/{sha256(token)}
 * and re-validates the issuing admin's live Level 4/5 profile and campus scope.
 */
export async function authenticateMcpBearerToken(rawToken: string): Promise<McpSessionContext> {
  const cleaned = String(rawToken || '').trim();
  if (!cleaned.startsWith('clmcp_') || cleaned.length < 24) {
    throw new Error('Malformed MCP access token.');
  }

  await ensureServerFirestoreAuth();
  const tokenHash = sha256Hex(cleaned);
  const verifierSnap = await getDoc(doc(serverDb, 'mcp_token_verifiers', tokenHash));
  if (!verifierSnap.exists()) {
    throw new Error('Invalid MCP access token.');
  }

  const v = verifierSnap.data() as any;
  if (v.isRevoked) {
    throw new Error('This MCP access token has been revoked by an administrator.');
  }
  if (v.expiresAt && new Date(v.expiresAt).getTime() <= Date.now()) {
    throw new Error('This MCP access token has expired.');
  }

  // Re-verify live admin record so demoted/banned admins lose MCP access immediately
  const userSnap = await getDoc(doc(serverDb, 'users', String(v.adminUid || '')));
  if (!userSnap.exists()) {
    throw new Error('Token owner profile no longer exists.');
  }
  const userProfile = userSnap.data() as UserProfile;
  const check = isAdminProfileEligible(userProfile);
  if (!check.eligible || !check.level) {
    throw new Error('Token owner is no longer an active Level 4 or Level 5 administrator.');
  }

  // Enforce Level 4 campus lock dynamically too
  const tokenAt = normalizeCampus(v.At);
  if (!check.isOverseer && check.campus !== tokenAt) {
    throw new Error('Token campus scope no longer matches administrator campus.');
  }

  return {
    tokenId: String(v.tokenId),
    tokenHash,
    tokenLabel: String(v.label || 'Admin MCP Agent'),
    adminUid: String(v.adminUid),
    adminUsername: userProfile.username || userProfile.email || String(v.adminUid),
    adminEmail: userProfile.email || '',
    adminLevel: check.level,
    scopedCampus: check.isOverseer ? tokenAt : check.campus,
    isOverseer: check.isOverseer,
  };
}

export class McpFirestoreStore {
  async listAllCourses(): Promise<Course[]> {
    await ensureServerFirestoreAuth();
    const snap = await getDocs(collection(serverDb, 'courses'));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Course));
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

  async getScopedCourseOrThrow(ctx: McpSessionContext, courseId: string): Promise<Course> {
    await ensureServerFirestoreAuth();
    const snap = await getDoc(doc(serverDb, 'courses', courseId));
    if (!snap.exists()) {
      throw new Error(`Course "${courseId}" not found.`);
    }
    const course = { id: snap.id, ...snap.data() } as Course;
    if (!ctx.isOverseer && normalizeCampus(course.At) !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: Course "${course.code}" belongs to "${normalizeCampus(course.At).toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }
    return course;
  }

  async listDisciplines(): Promise<Discipline[]> {
    await ensureServerFirestoreAuth();
    const snap = await getDocs(collection(serverDb, 'disciplines'));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Discipline));
  }

  async listAllNotes(): Promise<Note[]> {
    await ensureServerFirestoreAuth();
    const snap = await getDocs(collection(serverDb, 'notes'));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Note));
  }

  async listNotesForCourse(courseId: string): Promise<Note[]> {
    await ensureServerFirestoreAuth();
    const q = query(collection(serverDb, 'notes'), where('courseId', '==', courseId));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Note));
  }

  async getScopedNoteOrThrow(
    ctx: McpSessionContext,
    noteId: string
  ): Promise<{ note: Note; course: Course | null; effectiveCampus: string }> {
    await ensureServerFirestoreAuth();
    const snap = await getDoc(doc(serverDb, 'notes', noteId));
    if (!snap.exists()) {
      throw new Error(`Note "${noteId}" not found.`);
    }
    const note = { id: snap.id, ...snap.data() } as Note;
    let course: Course | null = null;
    if (note.courseId) {
      const cSnap = await getDoc(doc(serverDb, 'courses', note.courseId));
      if (cSnap.exists()) {
        course = { id: cSnap.id, ...cSnap.data() } as Course;
      }
    }
    const effectiveCampus = normalizeCampus(note.At || course?.At);
    if (!ctx.isOverseer && effectiveCampus !== ctx.scopedCampus) {
      throw new Error(
        `Campus scope violation: Note "${note.title}" belongs to "${effectiveCampus.toUpperCase()}", outside your "${ctx.scopedCampus.toUpperCase()}" scope.`
      );
    }
    return { note, course, effectiveCampus };
  }

  async listVideoQuestions(noteId: string): Promise<VideoQuestion[]> {
    await ensureServerFirestoreAuth();
    const snap = await getDocs(collection(serverDb, `notes/${noteId}/videoQuestions`));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as VideoQuestion));
  }

  async listAllQuestionSheets(): Promise<QuestionSheet[]> {
    await ensureServerFirestoreAuth();
    const snap = await getDocs(collection(serverDb, 'questionSheets'));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as QuestionSheet));
  }

  async listSheetsForCourse(courseId: string): Promise<QuestionSheet[]> {
    await ensureServerFirestoreAuth();
    const q = query(collection(serverDb, 'questionSheets'), where('courseId', '==', courseId));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as QuestionSheet));
  }

  async getScopedSheetOrThrow(
    ctx: McpSessionContext,
    sheetId: string
  ): Promise<{ sheet: QuestionSheet; questions: Question[]; course: Course | null; effectiveCampus: string }> {
    await ensureServerFirestoreAuth();
    const snap = await getDoc(doc(serverDb, 'questionSheets', sheetId));
    if (!snap.exists()) {
      throw new Error(`QuestionSheet "${sheetId}" not found.`);
    }
    const sheet = { id: snap.id, ...snap.data() } as QuestionSheet;
    let course: Course | null = null;
    if (sheet.courseId) {
      const cSnap = await getDoc(doc(serverDb, 'courses', sheet.courseId));
      if (cSnap.exists()) {
        course = { id: cSnap.id, ...cSnap.data() } as Course;
      }
    }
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
    await ensureServerFirestoreAuth();
    const q = query(collection(serverDb, 'questions'), where('sheetId', '==', sheet.id));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() } as Question))
      .sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  private sanitizeProposalForOutput(p: McpProposal): McpProposal {
    const copy: any = { ...p };
    delete copy.lastEditedByTokenHash;
    return copy as McpProposal;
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
    await setDoc(proposalRef, cleanPayload);

    try {
      await setDoc(
        doc(serverDb, 'mcp_token_verifiers', ctx.tokenHash, 'staged', proposalRef.id),
        { ...cleanPayload, id: proposalRef.id }
      );
    } catch (mirrorErr: any) {
      console.warn('[MCPStore] Staged mirror write warning:', mirrorErr?.message || mirrorErr);
    }

    return proposalRef.id;
  }

  async getScopedProposalOrThrow(
    ctx: McpSessionContext,
    proposalId: string
  ): Promise<McpProposal> {
    await ensureServerFirestoreAuth();
    const cleanId = String(proposalId || '').trim();
    if (!cleanId) {
      throw new Error('proposalId is required.');
    }

    let found: McpProposal | null = null;
    try {
      const stagedSnap = await getDoc(
        doc(serverDb, 'mcp_token_verifiers', ctx.tokenHash, 'staged', cleanId)
      );
      if (stagedSnap.exists()) {
        found = { id: stagedSnap.id, ...stagedSnap.data() } as McpProposal;
      }
    } catch {}

    if (!found) {
      try {
        const directSnap = await getDoc(doc(serverDb, 'mcp_proposals', cleanId));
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

  async listScopedProposals(
    ctx: McpSessionContext,
    filters?: {
      status?: 'pending' | 'approved' | 'rejected';
      courseId?: string;
      actionType?: string;
      targetDocId?: string;
      limit?: number;
    }
  ): Promise<McpProposal[]> {
    await ensureServerFirestoreAuth();
    let items: McpProposal[] = [];

    try {
      const stagedCol = collection(serverDb, 'mcp_token_verifiers', ctx.tokenHash, 'staged');
      const stagedQuery = filters?.status
        ? query(stagedCol, where('status', '==', filters.status))
        : stagedCol;
      const stagedSnap = await getDocs(stagedQuery);
      items = stagedSnap.docs.map((d) => ({ id: d.id, ...d.data() } as McpProposal));
    } catch {
      // Fallback to direct mcp_proposals query if server auth ever has elevated privileges
      const constraints: any[] = [];
      if (!ctx.isOverseer) {
        constraints.push(where('At', '==', ctx.scopedCampus));
      }
      if (filters?.status) {
        constraints.push(where('status', '==', filters.status));
      }
      const q = constraints.length
        ? query(collection(serverDb, 'mcp_proposals'), ...constraints)
        : collection(serverDb, 'mcp_proposals');
      const snap = await getDocs(q);
      items = snap.docs.map((d) => ({ id: d.id, ...d.data() } as McpProposal));
    }

    if (!ctx.isOverseer) {
      items = items.filter((p) => normalizeCampus(p.At) === ctx.scopedCampus);
    }
    if (filters?.courseId) {
      items = items.filter((p) => p.courseId === filters.courseId);
    }
    if (filters?.actionType) {
      items = items.filter((p) => p.actionType === filters.actionType);
    }
    if (filters?.targetDocId) {
      items = items.filter((p) => p.targetDocId === filters.targetDocId);
    }

    items.sort((a, b) =>
      (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
    );
    const max = Math.min(Math.max(filters?.limit ?? 25, 1), 100);
    return items.slice(0, max).map((p) => this.sanitizeProposalForOutput(p));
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
    const pending = await this.listScopedProposals(ctx, {
      status: 'pending',
      courseId: criteria.courseId,
      actionType: criteria.actionType,
      limit: 100,
    });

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

    await updateDoc(doc(serverDb, 'mcp_proposals', proposalId), cleanPatch);

    try {
      const stagedRef = doc(serverDb, 'mcp_token_verifiers', ctx.tokenHash, 'staged', proposalId);
      let baseMirror = existingForMirror;
      if (!baseMirror) {
        try {
          baseMirror = await this.getScopedProposalOrThrow(ctx, proposalId);
        } catch {}
      }
      if (baseMirror) {
        const mergedMirror = JSON.parse(
          JSON.stringify({
            ...baseMirror,
            ...cleanPatch,
            id: proposalId,
            courseId: baseMirror.courseId,
            At: normalizeCampus(baseMirror.At),
            status: 'pending',
          })
        );
        delete mergedMirror.lastEditedByTokenHash;
        await setDoc(stagedRef, mergedMirror, { merge: true });
      } else {
        const mirrorPatch: Record<string, any> = {
          ...cleanPatch,
          At: ctx.scopedCampus,
          status: 'pending',
        };
        if (cleanPatch?.proposedPayload?.courseId) {
          mirrorPatch.courseId = cleanPatch.proposedPayload.courseId;
        }
        delete mirrorPatch.lastEditedByTokenHash;
        await setDoc(stagedRef, mirrorPatch, { merge: true });
      }
    } catch (mirrorErr: any) {
      console.warn('[MCPStore] Staged mirror update warning:', mirrorErr?.message || mirrorErr);
    }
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
    if (!/^[a-f0-9]{64}$/.test(ctx.tokenHash)) {
      throw new Error('Invalid MCP token verifier context.');
    }

    const proposalRef = doc(serverDb, 'mcp_proposals', cleanId);
    // Step 1: Stamp short-lived delete intent verified against mcp_token_verifiers & campus scope.
    await updateDoc(proposalRef, {
      deleteRequestedByTokenHash: ctx.tokenHash,
      deleteRequestedAt: serverTimestamp(),
    });

    // Step 2: Delete the pending proposal document from mcp_proposals.
    await deleteDoc(proposalRef);

    // Step 3: Best-effort cleanup of the token-scoped staged mirror document.
    try {
      await deleteDoc(doc(serverDb, 'mcp_token_verifiers', ctx.tokenHash, 'staged', cleanId));
    } catch (mirrorErr: any) {
      console.warn('[MCPStore] Staged mirror delete warning:', mirrorErr?.message || mirrorErr);
    }
  }

  async appendAuditLog(entry: Omit<McpAuditLog, 'id'>): Promise<void> {
    try {
      await ensureServerFirestoreAuth();
      await addDoc(collection(serverDb, 'mcp_audit_logs'), entry);
    } catch (err: any) {
      console.warn('[MCPAuditLog] Could not persist audit log:', err?.message || err);
    }
  }

  async touchTokenLastUsed(tokenHash: string): Promise<void> {
    try {
      await ensureServerFirestoreAuth();
      await updateDoc(doc(serverDb, 'mcp_token_verifiers', tokenHash), {
        lastUsedAt: new Date().toISOString(),
      });
    } catch {
      // Non-fatal: verifier update may be restricted to admins under Firestore rules
    }
  }
}

export const mcpStore = new McpFirestoreStore();
