/**
 * Academic Update synchronization service.
 * Primary path: calls Render /api/mobile/academic-sync (near-0 Firestore reads & compressed delta payload).
 * Fallback path: reconciles directly via Firestore if Render is temporarily unavailable.
 *
 * Strictly enforces current student scope (department, academicLevel, campus At, activeSemester):
 * any locally downloaded courses outside the student's current scope are pruned automatically.
 */
import { collection, query, where, getDocs } from 'firebase/firestore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { auth, db } from './firebase';
import { getFilteredCoursesForStudent, setDisciplinesCache, ensureDisciplinesCached } from './courseFilter';
import { getBackendUrls } from './backendConfig';
import {
  saveCompleteCourseLocal,
  deleteCourseLocal,
  getLocalNotes,
  getLocalQuestions,
  getLocalQuestionSheets,
  getAllDownloadedCourseIdsLocal,
  parseFirestoreQuestion,
} from './db';
import {
  clearCourseNotesCache,
  clearNoteCache,
  clearAllCourseCachesAsync,
} from './noteCache';
import { processAndCompressNoteDiagrams, processAndCompressQuestionDiagrams } from './diagramManager';
import { emitAcademicDataUpdated } from './academicEvents';

export interface AcademicUpdateResult {
  hasUpdates: boolean;
  totalCoursesChecked: number;
  coursesWithUpdates: number;
  coursesRemoved: number;
  notesUpdated: number;
  notesDeleted: number;
  questionsUpdated: number;
  questionsDeleted: number;
  sheetsUpdated: number;
  sheetsDeleted: number;
  summaryMessage: string;
}

interface MobileSyncPayload {
  success: boolean;
  upToDate: boolean;
  version: number;
  courses?: any[];
  disciplines?: any[];
  deltaNotes?: any[];
  deltaSheets?: any[];
  legacyQuestionsBySheet?: Record<string, any[]>;
  activeNoteIdsByCourse?: Record<string, string[]>;
  activeSheetIdsByCourse?: Record<string, string[]>;
}

export function buildAcademicScopeSignature(profile: any, activeSemester: string): string {
  const uid = String(profile?.uid || '').trim();
  const at = String(profile?.At || 'futo').toLowerCase().trim();
  const dept = String(profile?.department || '').toLowerCase().trim();
  const lvl = String(profile?.academicLevel || profile?.level || '100').toLowerCase().trim();
  const sem = String(activeSemester || '1st').toLowerCase().trim();
  return `${uid}|${at}|${dept}|${lvl}|${sem}`;
}

async function fetchMobileDeltaFromRender(params: {
  sinceMs: number;
  at: string;
  semester: string;
  courseIds?: string[];
}): Promise<MobileSyncPayload | null> {
  const idToken = await auth.currentUser?.getIdToken().catch(() => null);
  if (!idToken) return null;

  const qs = new URLSearchParams();
  qs.set('since', String(Math.max(0, Math.floor(params.sinceMs || 0))));
  if (params.at) qs.set('at', params.at);
  if (params.semester) qs.set('semester', params.semester);
  if (params.courseIds && params.courseIds.length > 0) {
    qs.set('courseIds', params.courseIds.join(','));
  }

  for (const baseUrl of getBackendUrls()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const resp = await fetch(`${baseUrl}/api/mobile/academic-sync?${qs.toString()}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${idToken}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!resp.ok) continue;
      const json = (await resp.json()) as MobileSyncPayload;
      if (json && json.success) {
        return json;
      }
    } catch {
      // Try next backend URL candidate or fall back to Firestore
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function hasNoteDiff(localNote: any | undefined, fsNote: any): boolean {
  if (!localNote) return true;
  if ((localNote.title || '').trim() !== (fsNote.title || '').trim()) return true;
  if ((localNote.content || '') !== (fsNote.content || '')) return true;
  if ((localNote.order || 0) !== (fsNote.order || 0)) return true;
  if ((localNote.tag || 'CORE') !== (fsNote.tag || 'CORE')) return true;
  if ((localNote.duration || '') !== (fsNote.duration || '')) return true;
  return false;
}

function hasSheetDiff(localSheet: any | undefined, fsSheet: any): boolean {
  if (!localSheet) return true;
  if ((localSheet.year || '') !== (fsSheet.year || '')) return true;
  if ((localSheet.semester || '') !== (fsSheet.semester || '')) return true;
  if ((localSheet.academicLevel || '') !== (fsSheet.academicLevel || '')) return true;
  return false;
}

function hasQuestionDiff(localQ: any | undefined, parsedQ: any): boolean {
  if (!localQ) return true;
  if ((localQ.q || '').trim() !== (parsedQ.q || '').trim()) return true;
  if (localQ.answer !== parsedQ.answer) return true;
  if (JSON.stringify(localQ.opts || []) !== JSON.stringify(parsedQ.opts || [])) return true;
  if ((localQ.explanation || '').trim() !== (parsedQ.explanation || '').trim()) return true;
  if ((localQ.sheetId || '') !== (parsedQ.sheetId || '')) return true;
  return false;
}

async function compressQuestionFields(fq: any): Promise<any> {
  const copy = { ...fq, opts: Array.isArray(fq.opts) ? [...fq.opts] : [] };
  if (
    copy.q &&
    (copy.q.includes('<DIAGRAM>') ||
      copy.q.includes('<diagram>') ||
      copy.q.includes('http') ||
      copy.q.includes('cloudinary'))
  ) {
    try {
      copy.q = await processAndCompressQuestionDiagrams(copy.q);
    } catch {}
  }
  if (
    copy.explanation &&
    (copy.explanation.includes('<DIAGRAM>') ||
      copy.explanation.includes('<diagram>') ||
      copy.explanation.includes('http') ||
      copy.explanation.includes('cloudinary'))
  ) {
    try {
      copy.explanation = await processAndCompressQuestionDiagrams(copy.explanation);
    } catch {}
  }
  for (let i = 0; i < copy.opts.length; i++) {
    const optVal = copy.opts[i];
    if (
      typeof optVal === 'string' &&
      (optVal.includes('http') || optVal.includes('cloudinary') || optVal.includes('<DIAGRAM>'))
    ) {
      try {
        copy.opts[i] = await processAndCompressQuestionDiagrams(optVal);
      } catch {}
    }
  }
  return copy;
}

function formatSyncResult(stats: {
  totalCoursesChecked: number;
  coursesWithUpdates: number;
  coursesRemoved: number;
  notesUpdated: number;
  notesDeleted: number;
  questionsUpdated: number;
  questionsDeleted: number;
  sheetsUpdated: number;
  sheetsDeleted: number;
}): AcademicUpdateResult {
  const hasUpdates =
    stats.coursesWithUpdates > 0 ||
    stats.coursesRemoved > 0 ||
    stats.notesUpdated > 0 ||
    stats.notesDeleted > 0 ||
    stats.questionsUpdated > 0 ||
    stats.questionsDeleted > 0 ||
    stats.sheetsUpdated > 0 ||
    stats.sheetsDeleted > 0;

  const summaryParts: string[] = [];
  if (stats.coursesWithUpdates > 0) summaryParts.push(`${stats.coursesWithUpdates} course(s) updated`);
  if (stats.coursesRemoved > 0) summaryParts.push(`${stats.coursesRemoved} obsolete course(s) removed`);
  if (stats.notesUpdated > 0) summaryParts.push(`${stats.notesUpdated} note(s) added/updated`);
  if (stats.notesDeleted > 0) summaryParts.push(`${stats.notesDeleted} note(s) deleted`);
  if (stats.questionsUpdated > 0) summaryParts.push(`${stats.questionsUpdated} question(s) corrected/added`);
  if (stats.questionsDeleted > 0) summaryParts.push(`${stats.questionsDeleted} question(s) deleted`);
  if (stats.sheetsUpdated > 0) summaryParts.push(`${stats.sheetsUpdated} question sheet(s) updated`);
  if (stats.sheetsDeleted > 0) summaryParts.push(`${stats.sheetsDeleted} question sheet(s) deleted`);

  return {
    hasUpdates,
    ...stats,
    summaryMessage: hasUpdates
      ? `Academic updates synced:\n• ${summaryParts.join('\n• ')}`
      : 'Your academic notes and past questions are already up to date!',
  };
}

export async function checkAndApplyAcademicUpdates(
  profile: any,
  systemConfig: any,
  onProgress?: (msg: string) => void,
  options?: { forceFull?: boolean }
): Promise<AcademicUpdateResult> {
  const isPrivileged =
    ['3', '4', '5'].includes(String(profile?.level || '')) ||
    String(profile?.permissionLevel || '') === '5';
  if (!profile || (!profile.isActivated && !isPrivileged)) {
    throw new Error('Account must be active to check for academic updates.');
  }

  const activeSemester =
    !systemConfig?.currentSemester || systemConfig.currentSemester === 'none'
      ? '1st'
      : systemConfig.currentSemester;
  const userUni = String(profile?.At || 'futo').toLowerCase().trim();
  const scopeSig = buildAcademicScopeSignature(profile, activeSemester);
  const localDownloadedIds = getAllDownloadedCourseIdsLocal();

  const [savedScopeSig, savedStampRaw] = await Promise.all([
    AsyncStorage.getItem('colearn_academic_scope_sig').catch(() => null),
    AsyncStorage.getItem('colearn_last_academic_update_stamp').catch(() => null),
  ]);

  const scopeChanged = savedScopeSig !== null && savedScopeSig !== scopeSig;
  const savedStamp = savedStampRaw ? Number(savedStampRaw) : 0;
  const effectiveSinceMs =
    options?.forceFull || scopeChanged || localDownloadedIds.length === 0 || !Number.isFinite(savedStamp)
      ? 0
      : savedStamp;

  if (scopeChanged) {
    await clearAllCourseCachesAsync();
  }

  if (onProgress) onProgress('Checking academic update status...');

  // ── PRIMARY PATH: Render proxy endpoint (0 Firestore reads on client, compressed delta) ──
  const renderPayload = await fetchMobileDeltaFromRender({
    sinceMs: effectiveSinceMs,
    at: userUni,
    semester: activeSemester,
  });

  if (renderPayload) {
    if (renderPayload.upToDate) {
      const nextStamp = Math.max(
        effectiveSinceMs,
        Number(renderPayload.version || systemConfig?.lastAcademicUpdate || 0)
      );
      if (nextStamp > 0) {
        await AsyncStorage.setItem('colearn_last_academic_update_stamp', String(nextStamp)).catch(() => {});
      }
      await AsyncStorage.setItem('colearn_academic_scope_sig', scopeSig).catch(() => {});
      await AsyncStorage.setItem('colearn_last_academic_sync_timestamp', String(Date.now())).catch(() => {});
      return formatSyncResult({
        totalCoursesChecked: localDownloadedIds.length,
        coursesWithUpdates: 0,
        coursesRemoved: 0,
        notesUpdated: 0,
        notesDeleted: 0,
        questionsUpdated: 0,
        questionsDeleted: 0,
        sheetsUpdated: 0,
        sheetsDeleted: 0,
      });
    }

    if (Array.isArray(renderPayload.disciplines) && renderPayload.disciplines.length > 0) {
      setDisciplinesCache(renderPayload.disciplines);
    } else {
      const ensured = await ensureDisciplinesCached();
      if (ensured.length === 0) {
        throw new Error('Could not load curriculum disciplines. Will retry shortly.');
      }
    }

    const fsCourses = Array.isArray(renderPayload.courses) ? renderPayload.courses : [];
    const studentCourses = await getFilteredCoursesForStudent(fsCourses, profile, true, activeSemester);
    const activeCourseIdSet = new Set(studentCourses.map((c) => c.id));

    // Strictly prune any local downloaded courses outside student's current department/level/semester/campus
    let coursesRemoved = 0;
    for (const localId of localDownloadedIds) {
      if (!activeCourseIdSet.has(localId)) {
        deleteCourseLocal(localId);
        clearCourseNotesCache(localId);
        coursesRemoved++;
      }
    }

    const deltaNotesByCourse = new Map<string, any[]>();
    for (const n of renderPayload.deltaNotes || []) {
      const cid = String(n.courseId || '');
      if (!cid) continue;
      const arr = deltaNotesByCourse.get(cid) || [];
      arr.push(n);
      deltaNotesByCourse.set(cid, arr);
    }

    const deltaSheetsByCourse = new Map<string, any[]>();
    for (const s of renderPayload.deltaSheets || []) {
      const cid = String(s.courseId || '');
      if (!cid) continue;
      const arr = deltaSheetsByCourse.get(cid) || [];
      arr.push(s);
      deltaSheetsByCourse.set(cid, arr);
    }

    const legacyBySheet: Record<string, any[]> = {
      ...(renderPayload.legacyQuestionsBySheet || {}),
    };
    const activeNoteIdsByCourse = renderPayload.activeNoteIdsByCourse || {};
    const activeSheetIdsByCourse = renderPayload.activeSheetIdsByCourse || {};

    // If a course was newly added/linked to this department (missing locally or missing note/sheet content
    // that wasn't part of delta because the note/sheet timestamp predates sinceMs), fetch those specific courseIds once.
    const missingHydrateCourseIds: string[] = [];
    for (const course of studentCourses) {
      const localDownloaded = localDownloadedIds.includes(course.id);
      const expectedNoteIds = activeNoteIdsByCourse[course.id] || [];
      const expectedSheetIds = activeSheetIdsByCourse[course.id] || [];
      const localNotesMap = new Map(getLocalNotes(course.id).map((n) => [n.id, n]));
      const localSheetsMap = new Map(getLocalQuestionSheets(course.id).map((s) => [s.id, s]));
      const deltaNoteIds = new Set((deltaNotesByCourse.get(course.id) || []).map((n) => n.id));
      const deltaSheetIds = new Set((deltaSheetsByCourse.get(course.id) || []).map((s) => s.id));

      const needsNoteHydration =
        !localDownloaded ||
        expectedNoteIds.some((nid) => !localNotesMap.has(nid) && !deltaNoteIds.has(nid));
      const needsSheetHydration =
        expectedSheetIds.some((sid) => !localSheetsMap.has(sid) && !deltaSheetIds.has(sid));

      if (needsNoteHydration || needsSheetHydration) {
        missingHydrateCourseIds.push(course.id);
      }
    }

    if (missingHydrateCourseIds.length > 0 && effectiveSinceMs > 0) {
      const hydratePayload = await fetchMobileDeltaFromRender({
        sinceMs: 0,
        at: userUni,
        semester: activeSemester,
        courseIds: missingHydrateCourseIds,
      });
      if (hydratePayload && !hydratePayload.upToDate) {
        for (const n of hydratePayload.deltaNotes || []) {
          const cid = String(n.courseId || '');
          if (!cid) continue;
          const arr = deltaNotesByCourse.get(cid) || [];
          if (!arr.some((existing) => existing.id === n.id)) arr.push(n);
          deltaNotesByCourse.set(cid, arr);
        }
        for (const s of hydratePayload.deltaSheets || []) {
          const cid = String(s.courseId || '');
          if (!cid) continue;
          const arr = deltaSheetsByCourse.get(cid) || [];
          if (!arr.some((existing) => existing.id === s.id)) arr.push(s);
          deltaSheetsByCourse.set(cid, arr);
        }
        Object.assign(legacyBySheet, hydratePayload.legacyQuestionsBySheet || {});
      }
    }

    let coursesWithUpdates = 0;
    let notesUpdated = 0;
    let notesDeleted = 0;
    let questionsUpdated = 0;
    let questionsDeleted = 0;
    let sheetsUpdated = 0;
    let sheetsDeleted = 0;

    for (let i = 0; i < studentCourses.length; i++) {
      const course = studentCourses[i];
      if (onProgress) onProgress(`Syncing ${course.code || 'Course'} (${i + 1}/${studentCourses.length})...`);

      const isCourseMissingLocally = !localDownloadedIds.includes(course.id);
      const localNotes = getLocalNotes(course.id) || [];
      const localSheets = getLocalQuestionSheets(course.id) || [];
      const localQuestions = getLocalQuestions(course.id) || [];

      const localNotesMap = new Map<string, any>(localNotes.map((n) => [n.id, n]));
      const localSheetsMap = new Map<string, any>(localSheets.map((s) => [s.id, s]));
      const localQuestionsMap = new Map<string, any>(localQuestions.map((q) => [q.id, q]));

      const activeNoteIds = new Set<string>(activeNoteIdsByCourse[course.id] || []);
      const activeSheetIds = new Set<string>(activeSheetIdsByCourse[course.id] || []);

      const courseDeltaNotes = deltaNotesByCourse.get(course.id) || [];
      const courseDeltaSheets = deltaSheetsByCourse.get(course.id) || [];

      // Notes diff (only compress diagrams for notes that actually changed or were added)
      const courseNotesDeleted = localNotes.filter((ln) => !activeNoteIds.has(ln.id));
      const changedNotes: any[] = [];
      for (const dn of courseDeltaNotes) {
        const ln = localNotesMap.get(dn.id);
        if (hasNoteDiff(ln, dn)) {
          changedNotes.push(dn);
        }
      }

      // Sheets & questions diff
      const courseSheetsDeleted = localSheets.filter((ls) => !activeSheetIds.has(ls.id));
      const changedSheets = courseDeltaSheets.filter((ds) => hasSheetDiff(localSheetsMap.get(ds.id), ds));
      const deltaSheetIdSet = new Set(courseDeltaSheets.map((s) => s.id));

      // Extract parsed questions for all delta sheets
      const deltaParsedQuestions: any[] = [];
      for (const ds of courseDeltaSheets) {
        if (Array.isArray(ds.questions) && ds.questions.length > 0) {
          ds.questions.forEach((q: any, idx: number) => {
            const qId = q.id || `${ds.id}_q_${idx}`;
            deltaParsedQuestions.push(
              parseFirestoreQuestion(qId, { ...q, sheetId: ds.id, courseId: course.id })
            );
          });
        } else if (Array.isArray(legacyBySheet[ds.id])) {
          for (const qDoc of legacyBySheet[ds.id]) {
            deltaParsedQuestions.push(
              parseFirestoreQuestion(qDoc.id, { ...qDoc, sheetId: ds.id, courseId: course.id })
            );
          }
        }
      }

      // Questions belonging to active sheets that were NOT part of deltaSheets stay preserved from local SQLite
      const preservedQuestions = localQuestions.filter(
        (lq) => activeSheetIds.has(lq.sheetId) && !deltaSheetIdSet.has(lq.sheetId)
      );
      const changedQuestions: any[] = [];
      const unchangedDeltaQuestions: any[] = [];
      for (const dq of deltaParsedQuestions) {
        const lq = localQuestionsMap.get(dq.id);
        if (hasQuestionDiff(lq, dq)) {
          changedQuestions.push(dq);
        } else if (lq) {
          unchangedDeltaQuestions.push(lq);
        }
      }

      // Count deleted questions: local questions whose sheet was deleted OR whose sheet updated and removed the question
      const nextDeltaQuestionIds = new Set(deltaParsedQuestions.map((q) => q.id));
      const courseQuestionsDeletedCount = localQuestions.filter((lq) => {
        if (!activeSheetIds.has(lq.sheetId)) return true;
        if (deltaSheetIdSet.has(lq.sheetId) && !nextDeltaQuestionIds.has(lq.id)) return true;
        return false;
      }).length;

      const hasCourseDiff =
        isCourseMissingLocally ||
        changedNotes.length > 0 ||
        courseNotesDeleted.length > 0 ||
        changedSheets.length > 0 ||
        courseSheetsDeleted.length > 0 ||
        changedQuestions.length > 0 ||
        courseQuestionsDeletedCount > 0;

      if (hasCourseDiff) {
        coursesWithUpdates++;
        notesUpdated += changedNotes.length;
        notesDeleted += courseNotesDeleted.length;
        sheetsUpdated += changedSheets.length;
        sheetsDeleted += courseSheetsDeleted.length;
        questionsUpdated += changedQuestions.length;
        questionsDeleted += courseQuestionsDeletedCount;

        if (changedNotes.length > 0 && onProgress) {
          onProgress(`Updating notes for ${course.code}...`);
        }

        // Compress diagrams ONLY on changed/new notes & questions
        const compressedChangedMap = new Map<string, any>();
        for (const fn of changedNotes) {
          const copy = { ...fn };
          if (copy.content) {
            try {
              copy.content = await processAndCompressNoteDiagrams(copy.content);
            } catch {}
          }
          compressedChangedMap.set(copy.id, copy);
        }

        const mergedNotes: any[] = [];
        for (const nid of activeNoteIds) {
          if (compressedChangedMap.has(nid)) {
            mergedNotes.push(compressedChangedMap.get(nid));
          } else {
            const deltaUnchanged = courseDeltaNotes.find((n) => n.id === nid);
            const existingLocal = localNotesMap.get(nid);
            if (existingLocal) {
              mergedNotes.push(existingLocal);
            } else if (deltaUnchanged) {
              mergedNotes.push(deltaUnchanged);
            }
          }
        }

        const compressedChangedQuestions: any[] = [];
        for (const fq of changedQuestions) {
          compressedChangedQuestions.push(await compressQuestionFields(fq));
        }
        const mergedQuestions = [
          ...preservedQuestions,
          ...unchangedDeltaQuestions,
          ...compressedChangedQuestions,
        ];

        const mergedSheets: any[] = [];
        for (const sid of activeSheetIds) {
          const fromDelta = courseDeltaSheets.find((s) => s.id === sid);
          const fromLocal = localSheetsMap.get(sid);
          if (fromDelta) mergedSheets.push(fromDelta);
          else if (fromLocal) mergedSheets.push(fromLocal);
        }

        saveCompleteCourseLocal(course, mergedNotes, mergedQuestions, mergedSheets);

        clearCourseNotesCache(course.id);
        courseNotesDeleted.forEach((n) => clearNoteCache(n.id));
        changedNotes.forEach((n) => clearNoteCache(n.id));
      }
    }

    const latestStamp = Math.max(
      Number(renderPayload.version || 0),
      Number(systemConfig?.lastAcademicUpdate || 0)
    );
    if (latestStamp > 0) {
      await AsyncStorage.setItem('colearn_last_academic_update_stamp', String(latestStamp)).catch(() => {});
    }
    await AsyncStorage.setItem('colearn_academic_scope_sig', scopeSig).catch(() => {});
    await AsyncStorage.setItem('colearn_last_downloaded_semester', activeSemester).catch(() => {});
    await AsyncStorage.setItem('colearn_last_academic_sync_timestamp', String(Date.now())).catch(() => {});

    const result = formatSyncResult({
      totalCoursesChecked: studentCourses.length,
      coursesWithUpdates,
      coursesRemoved,
      notesUpdated,
      notesDeleted,
      questionsUpdated,
      questionsDeleted,
      sheetsUpdated,
      sheetsDeleted,
    });

    if (result.hasUpdates || scopeChanged) {
      emitAcademicDataUpdated();
    }
    return result;
  }

  // ── FALLBACK PATH: Direct Firestore reconciliation (only when Render cannot be reached) ──
  if (onProgress) onProgress('Fetching academic course catalog...');

  const coursesQuery = query(collection(db, 'courses'), where('semester', '==', activeSemester));
  const [coursesSnapshot, ensuredDisciplines] = await Promise.all([
    getDocs(coursesQuery),
    ensureDisciplinesCached(),
  ]);

  const isPrivilegedRole =
    ['3', '4', '5'].includes(String(profile?.level || '')) ||
    String(profile?.permissionLevel || '') === '5';
  if (!isPrivilegedRole && ensuredDisciplines.length === 0) {
    throw new Error('Could not load curriculum disciplines. Will retry shortly.');
  }

  const fsCourses: any[] = coursesSnapshot.docs.map((d: any) => ({
    id: d.id,
    ...d.data(),
  }));

  const studentCourses = await getFilteredCoursesForStudent(fsCourses, profile, true, activeSemester);
  const activeCourseIdSet = new Set(studentCourses.map((c) => c.id));

  // Strictly remove obsolete or out-of-department downloaded courses from SQLite
  let coursesRemoved = 0;
  for (const localId of localDownloadedIds) {
    if (!activeCourseIdSet.has(localId)) {
      deleteCourseLocal(localId);
      clearCourseNotesCache(localId);
      coursesRemoved++;
    }
  }

  let coursesWithUpdates = 0;
  let notesUpdated = 0;
  let notesDeleted = 0;
  let questionsUpdated = 0;
  let questionsDeleted = 0;
  let sheetsUpdated = 0;
  let sheetsDeleted = 0;

  for (let i = 0; i < studentCourses.length; i++) {
    const course = studentCourses[i];
    if (onProgress) onProgress(`Checking ${course.code || 'Course'} (${i + 1}/${studentCourses.length})...`);

    const notesQ = query(collection(db, 'notes'), where('courseId', '==', course.id));
    const sheetsQ = query(collection(db, 'questionSheets'), where('courseId', '==', course.id));

    const [notesSnap, sheetsSnap] = await Promise.all([
      getDocs(notesQ),
      getDocs(sheetsQ),
    ]);

    const fsNotes = notesSnap.docs.map((d) => ({ id: d.id, ...d.data() } as any));
    const fsSheets = sheetsSnap.docs.map((d) => ({ id: d.id, ...d.data() } as any));

    const localNotes = getLocalNotes(course.id) || [];
    const localSheets = getLocalQuestionSheets(course.id) || [];
    const localQuestions = getLocalQuestions(course.id) || [];

    const isCourseMissingLocally = !localDownloadedIds.includes(course.id);

    const fsNoteIdSet = new Set(fsNotes.map((n) => n.id));
    const localNotesMap = new Map<string, any>(localNotes.map((n) => [n.id, n]));

    const courseNotesDeleted = localNotes.filter((ln) => !fsNoteIdSet.has(ln.id));
    const courseNotesNewOrChanged = fsNotes.filter((fn) => hasNoteDiff(localNotesMap.get(fn.id), fn));

    const fsSheetIdSet = new Set(fsSheets.map((s) => s.id));
    const localSheetsMap = new Map<string, any>(localSheets.map((s) => [s.id, s]));

    const courseSheetsDeleted = localSheets.filter((ls) => !fsSheetIdSet.has(ls.id));
    const courseSheetsNewOrChanged = fsSheets.filter((fs) => hasSheetDiff(localSheetsMap.get(fs.id), fs));

    const fsQuestions: any[] = [];
    for (const s of fsSheets) {
      if (Array.isArray(s.questions) && s.questions.length > 0) {
        s.questions.forEach((q: any, idx: number) => {
          const qId = q.id || `${s.id}_q_${idx}`;
          fsQuestions.push(
            parseFirestoreQuestion(qId, {
              ...q,
              sheetId: s.id,
              courseId: course.id,
            })
          );
        });
      } else {
        try {
          const qQuestions = query(collection(db, 'questions'), where('sheetId', '==', s.id));
          const qSnap = await getDocs(qQuestions);
          for (const qDoc of qSnap.docs) {
            fsQuestions.push(
              parseFirestoreQuestion(qDoc.id, {
                ...qDoc.data(),
                sheetId: s.id,
                courseId: course.id,
              })
            );
          }
        } catch {}
      }
    }

    if (fsQuestions.length === 0) {
      try {
        const directQQuery = query(collection(db, 'questions'), where('courseId', '==', course.id));
        const directQSnap = await getDocs(directQQuery);
        for (const qDoc of directQSnap.docs) {
          fsQuestions.push(
            parseFirestoreQuestion(qDoc.id, {
              ...qDoc.data(),
              courseId: course.id,
            })
          );
        }
      } catch {}
    }

    const fsQuestionIdSet = new Set(fsQuestions.map((q) => q.id));
    const localQuestionsMap = new Map<string, any>(localQuestions.map((q) => [q.id, q]));

    const courseQuestionsDeleted = localQuestions.filter((lq) => !fsQuestionIdSet.has(lq.id));
    const courseQuestionsNewOrChanged = fsQuestions.filter((fq) =>
      hasQuestionDiff(localQuestionsMap.get(fq.id), fq)
    );

    const hasCourseDiff =
      isCourseMissingLocally ||
      courseNotesNewOrChanged.length > 0 ||
      courseNotesDeleted.length > 0 ||
      courseSheetsNewOrChanged.length > 0 ||
      courseSheetsDeleted.length > 0 ||
      courseQuestionsNewOrChanged.length > 0 ||
      courseQuestionsDeleted.length > 0;

    if (hasCourseDiff) {
      coursesWithUpdates++;
      notesUpdated += courseNotesNewOrChanged.length;
      notesDeleted += courseNotesDeleted.length;
      sheetsUpdated += courseSheetsNewOrChanged.length;
      sheetsDeleted += courseSheetsDeleted.length;
      questionsUpdated += courseQuestionsNewOrChanged.length;
      questionsDeleted += courseQuestionsDeleted.length;

      if (onProgress) onProgress(`Compressing diagrams for ${course.code}...`);
      const changedNoteIdSet = new Set(courseNotesNewOrChanged.map((n) => n.id));
      for (const fn of fsNotes) {
        if (changedNoteIdSet.has(fn.id)) {
          if (fn.content) {
            try {
              fn.content = await processAndCompressNoteDiagrams(fn.content);
            } catch {}
          }
        } else {
          const existingLocal = localNotesMap.get(fn.id);
          if (existingLocal && existingLocal.content !== undefined) {
            fn.content = existingLocal.content;
          }
        }
      }

      const changedQuestionIdSet = new Set(courseQuestionsNewOrChanged.map((q) => q.id));
      for (let qIdx = 0; qIdx < fsQuestions.length; qIdx++) {
        const fq = fsQuestions[qIdx];
        if (changedQuestionIdSet.has(fq.id)) {
          fsQuestions[qIdx] = await compressQuestionFields(fq);
        } else {
          const existingLocal = localQuestionsMap.get(fq.id);
          if (existingLocal) {
            fsQuestions[qIdx] = existingLocal;
          }
        }
      }

      saveCompleteCourseLocal(course, fsNotes, fsQuestions, fsSheets);

      clearCourseNotesCache(course.id);
      courseNotesDeleted.forEach((n) => clearNoteCache(n.id));
      courseNotesNewOrChanged.forEach((n) => clearNoteCache(n.id));
    }
  }

  if (systemConfig?.lastAcademicUpdate) {
    await AsyncStorage.setItem('colearn_last_academic_update_stamp', String(systemConfig.lastAcademicUpdate)).catch(() => {});
  }
  await AsyncStorage.setItem('colearn_academic_scope_sig', scopeSig).catch(() => {});
  await AsyncStorage.setItem('colearn_last_downloaded_semester', activeSemester).catch(() => {});
  await AsyncStorage.setItem('colearn_last_academic_sync_timestamp', String(Date.now())).catch(() => {});

  const result = formatSyncResult({
    totalCoursesChecked: studentCourses.length,
    coursesWithUpdates,
    coursesRemoved,
    notesUpdated,
    notesDeleted,
    questionsUpdated,
    questionsDeleted,
    sheetsUpdated,
    sheetsDeleted,
  });

  if (result.hasUpdates || scopeChanged) {
    emitAcademicDataUpdated();
  }
  return result;
}
