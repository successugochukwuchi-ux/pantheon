import { autoCorrectNoteContent, autoCorrectQuestionData } from '../src/lib/latexAutoCorrect';
import { verifyPlxDocument } from '../src/lib/plxVerifier';
import {
  computeContentHash,
  parseStoredNoteContent,
  validateQuestionFields,
} from '../src/lib/plxSerializer';
import type { Course, Note, Question, QuestionSheet } from '../src/types/index.js';
import { McpFirestoreStore, McpSessionContext, normalizeCampus } from './mcpStore.js';

function resolveEffectiveCampus(
  docAt: string | undefined,
  courseId: string | undefined,
  courseMap: Map<string, Course>
): string {
  if (docAt && docAt.trim()) return normalizeCampus(docAt);
  if (courseId && courseMap.has(courseId)) return normalizeCampus(courseMap.get(courseId)?.At);
  return 'futo';
}

function extractNoteOutline(blocks: Array<{ type: string; content: string }>): {
  headings: string[];
  textPreview: string;
  keywordTokens: Set<string>;
} {
  const headings: string[] = [];
  const textChunks: string[] = [];
  for (const b of blocks) {
    if (b.type === 'h1' || b.type === 'h2') {
      headings.push(b.content.trim());
      textChunks.push(b.content);
    } else if (
      b.type === 'text' ||
      b.type === 'bullet-list' ||
      b.type === 'numbered-list'
    ) {
      textChunks.push(b.content);
    }
  }
  const combined = textChunks.join(' ');
  const keywordTokens = new Set(
    combined
      .toLowerCase()
      .replace(/\$[^$]*\$/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
  );
  return {
    headings,
    textPreview: combined.slice(0, 320),
    keywordTokens,
  };
}

const STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'they', 'which', 'what', 'when', 'where',
  'will', 'would', 'there', 'their', 'about', 'into', 'following', 'above', 'below',
  'none', 'correct', 'option', 'question', 'answer', 'between', 'during', 'using',
  'used', 'also', 'such', 'than', 'then', 'only', 'some', 'more', 'most', 'very',
  'each', 'other', 'both', 'because', 'called', 'known', 'given', 'example',
]);

export async function buildScopedCoursesList(
  store: McpFirestoreStore,
  ctx: McpSessionContext,
  filters: {
    university?: string;
    level?: string;
    semester?: '1st' | '2nd';
    department?: string;
    search?: string;
    onlyMissingNotes?: boolean;
    onlyMissingSheets?: boolean;
    includeDisabled?: boolean;
  }
) {
  const [courses, notes, sheets] = await Promise.all([
    store.listScopedCourses(ctx, filters.university),
    store.listAllNotes(),
    store.listAllQuestionSheets(),
  ]);

  const notesByCourse = new Map<string, number>();
  for (const n of notes) {
    if (n.courseId) notesByCourse.set(n.courseId, (notesByCourse.get(n.courseId) || 0) + 1);
  }
  const sheetsByCourse = new Map<string, number>();
  for (const s of sheets) {
    if (s.courseId) sheetsByCourse.set(s.courseId, (sheetsByCourse.get(s.courseId) || 0) + 1);
  }

  let filtered = courses.filter((c) => {
    if (!filters.includeDisabled && c.disabled) return false;
    if (filters.level && String(c.level) !== String(filters.level)) return false;
    if (filters.semester && c.semester !== filters.semester) return false;
    if (filters.department) {
      const dept = (c.department || 'general').toLowerCase();
      if (!dept.includes(filters.department.toLowerCase())) return false;
    }
    if (filters.search) {
      const needle = filters.search.toLowerCase();
      if (
        !c.code.toLowerCase().includes(needle) &&
        !c.title.toLowerCase().includes(needle)
      ) {
        return false;
      }
    }
    const nCount = notesByCourse.get(c.id) || 0;
    const sCount = sheetsByCourse.get(c.id) || 0;
    if (filters.onlyMissingNotes && nCount > 0) return false;
    if (filters.onlyMissingSheets && sCount > 0) return false;
    return true;
  });

  filtered.sort((a, b) => a.code.localeCompare(b.code));

  return {
    scope: {
      adminLevel: ctx.adminLevel,
      isOverseer: ctx.isOverseer,
      effectiveCampus: ctx.isOverseer
        ? filters.university
          ? normalizeCampus(filters.university)
          : 'ALL'
        : ctx.scopedCampus,
    },
    totalMatched: filtered.length,
    courses: filtered.map((c) => ({
      id: c.id,
      code: c.code,
      title: c.title,
      At: normalizeCampus(c.At),
      level: c.level,
      semester: c.semester,
      department: c.department || 'general',
      units: c.units ?? null,
      disabled: Boolean(c.disabled),
      notesCount: notesByCourse.get(c.id) || 0,
      questionSheetsCount: sheetsByCourse.get(c.id) || 0,
    })),
  };
}

export async function buildCourseBundle(
  store: McpFirestoreStore,
  ctx: McpSessionContext,
  courseId: string,
  options: { format?: 'plx' | 'blocks' | 'both'; includeQuestions?: boolean }
) {
  const course = await store.getScopedCourseOrThrow(ctx, courseId);
  const [notes, sheets, disciplines] = await Promise.all([
    store.listNotesForCourse(course.id),
    options.includeQuestions !== false ? store.listSheetsForCourse(course.id) : Promise.resolve([]),
    store.listDisciplines(),
  ]);

  const format = options.format || 'plx';
  const formattedNotes = await Promise.all(
    notes.map(async (note) => {
      const parsed = parseStoredNoteContent(note.content);
      const videoQuestions = note.videoUrl ? await store.listVideoQuestions(note.id) : [];
      return {
        id: note.id,
        title: note.title,
        type: note.type,
        At: normalizeCampus(note.At || course.At),
        baseHash: computeContentHash(note.content),
        storageFormat: parsed.format,
        blockCount: parsed.blocks.length,
        videoUrl: note.videoUrl || null,
        videoQuestionsCount: videoQuestions.length,
        videoQuestions: options.includeQuestions !== false ? videoQuestions : undefined,
        updatedAt: note.updatedAt || note.createdAt,
        ...(format === 'plx' || format === 'both' ? { plx: parsed.plxMarkup } : {}),
        ...(format === 'blocks' || format === 'both' ? { blocks: parsed.blocks } : {}),
      };
    })
  );

  const formattedSheets = await Promise.all(
    sheets.map(async (s) => {
      const qs = await store.resolveSheetQuestions(s);
      return {
        id: s.id,
        courseId: s.courseId,
        semester: s.semester,
        academicLevel: s.academicLevel,
        year: s.year,
        isAvailable: s.isAvailable,
        At: normalizeCampus(s.At || course.At),
        baseHash: computeContentHash(qs),
        questionsCount: qs.length,
        questions: qs.map((q) => ({
          id: q.id,
          order: q.order,
          text: q.text,
          correctAnswer: q.correctAnswer,
          incorrectAnswers: q.incorrectAnswers,
          explanation: q.explanation || '',
        })),
      };
    })
  );

  const referencingDisciplines = disciplines
    .filter((d) => d.courses && Object.prototype.hasOwnProperty.call(d.courses, course.id))
    .map((d) => ({
      disciplineId: d.id,
      name: d.name,
      rule: d.courses?.[course.id],
      departments: d.departments,
    }));

  return {
    course: {
      id: course.id,
      code: course.code,
      title: course.title,
      At: normalizeCampus(course.At),
      level: course.level,
      semester: course.semester,
      department: course.department || 'general',
      units: course.units ?? null,
      disabled: Boolean(course.disabled),
    },
    referencingDisciplines,
    notes: formattedNotes,
    questionSheets: formattedSheets,
  };
}

export async function runBulkPlxAndLatexAudit(
  store: McpFirestoreStore,
  ctx: McpSessionContext,
  filters: {
    noteId?: string;
    courseId?: string;
    semester?: '1st' | '2nd';
    academicLevel?: string;
    university?: string;
    includeNotes?: boolean;
    includeQuestions?: boolean;
    includeAutoHealPreview?: boolean;
    onlyWithIssues?: boolean;
    limit?: number;
    offset?: number;
  }
) {
  const includeNotes = filters.includeNotes !== false;
  const includeQuestions = filters.includeQuestions !== false;
  const onlyWithIssues = filters.onlyWithIssues !== false;
  const includeAutoHeal = Boolean(filters.includeAutoHealPreview);
  const limit = Math.min(Math.max(filters.limit ?? 40, 1), 150);
  const offset = Math.max(filters.offset ?? 0, 0);

  // Determine target campus
  const targetCampus = ctx.isOverseer
    ? filters.university
      ? normalizeCampus(filters.university)
      : null
    : ctx.scopedCampus;

  if (!ctx.isOverseer && filters.university && normalizeCampus(filters.university) !== ctx.scopedCampus) {
    throw new Error(
      `Campus scope violation: Cannot audit "${filters.university.toUpperCase()}" using a "${ctx.scopedCampus.toUpperCase()}" Level 4 token.`
    );
  }

  let targetCourseIds: Set<string> | null = null;
  let singleScopedNote: Note | null = null;
  const courseMap = new Map<string, Course>();

  if (filters.noteId) {
    const { note, course } = await store.getScopedNoteOrThrow(ctx, filters.noteId);
    singleScopedNote = note;
    if (course) {
      courseMap.set(course.id, course);
    }
    if (filters.courseId && note.courseId !== filters.courseId) {
      throw new Error(`Note "${filters.noteId}" does not belong to course "${filters.courseId}".`);
    }
  } else if (filters.courseId) {
    const course = await store.getScopedCourseOrThrow(ctx, filters.courseId);
    courseMap.set(course.id, course);
    targetCourseIds = new Set([course.id]);
  } else {
    const allCourses = await store.listAllCourses();
    for (const c of allCourses) {
      courseMap.set(c.id, c);
    }
  }

  const matchesCourseFilters = (courseId: string | undefined, docAt?: string): boolean => {
    if (targetCourseIds && (!courseId || !targetCourseIds.has(courseId))) return false;
    const campus = resolveEffectiveCampus(docAt, courseId, courseMap);
    if (targetCampus && campus !== targetCampus) return false;
    const c = courseId ? courseMap.get(courseId) : undefined;
    if (filters.semester && c && c.semester !== filters.semester) return false;
    if (filters.academicLevel && c && String(c.level) !== String(filters.academicLevel)) return false;
    return true;
  };

  const noteAuditItems: any[] = [];
  let totalNotesScanned = 0;
  let notesWithErrors = 0;
  let notesWithWarnings = 0;

  if (includeNotes) {
    let notesToScan: Note[] = [];
    if (singleScopedNote) {
      notesToScan = [singleScopedNote];
    } else if (filters.courseId) {
      notesToScan = await store.listNotesForCourse(filters.courseId);
    } else {
      notesToScan = await store.listAllNotes();
    }

    const scopedNotes = notesToScan.filter((n) => matchesCourseFilters(n.courseId, n.At));
    totalNotesScanned = scopedNotes.length;

    for (const note of scopedNotes) {
      const parsed = parseStoredNoteContent(note.content);
      const mode = note.type === 'lecture' ? 'study-material' : 'note';
      const verification = verifyPlxDocument(parsed.plxMarkup, {
        mode,
        checkIndentation: false,
      });

      const extraWarnings: typeof verification.warnings = [];
      if (parsed.format === 'legacy') {
        extraWarnings.push({
          severity: 'warning',
          category: 'compatibility',
          code: 'LEGACY_PLAIN_NOTE_FORMAT',
          line: 1,
          message: 'Note is stored as legacy plain text/markdown rather than structured NoteBlock[] or PLX v4.0.',
          suggestion: 'Convert to clean PLX v4.0 blocks using propose_note_fix.',
        });
      }

      const allErrors = verification.errors;
      const allWarnings = [...verification.warnings, ...extraWarnings];

      if (allErrors.length > 0) notesWithErrors++;
      if (allWarnings.length > 0) notesWithWarnings++;

      if (onlyWithIssues && allErrors.length === 0 && allWarnings.length === 0) {
        continue;
      }

      let autoHealPreview: { changed: boolean; remainingErrors: number } | undefined;
      if (includeAutoHeal && (allErrors.length > 0 || allWarnings.length > 0)) {
        const healed = autoCorrectNoteContent(note.content);
        const healedParsed = parseStoredNoteContent(healed.content);
        const healedCheck = verifyPlxDocument(healedParsed.plxMarkup, {
          mode,
          checkIndentation: false,
        });
        autoHealPreview = {
          changed: healed.changed,
          remainingErrors: healedCheck.errors.length,
        };
      }

      const c = note.courseId ? courseMap.get(note.courseId) : undefined;
      noteAuditItems.push({
        noteId: note.id,
        title: note.title,
        type: note.type,
        courseId: note.courseId,
        courseCode: c?.code || 'UNKNOWN',
        At: resolveEffectiveCampus(note.At, note.courseId, courseMap),
        storageFormat: parsed.format,
        baseHash: computeContentHash(note.content),
        errorCount: allErrors.length,
        warningCount: allWarnings.length,
        mathErrors: verification.summary.mathErrors,
        errors: allErrors.slice(0, 15),
        warnings: allWarnings.slice(0, 10),
        ...(autoHealPreview ? { autoHealPreview } : {}),
      });
    }
  }

  const sheetAuditItems: any[] = [];
  let totalSheetsScanned = 0;
  let totalQuestionsScanned = 0;
  let sheetsWithIssues = 0;

  if (includeQuestions && !filters.noteId) {
    const sheets = filters.courseId
      ? await store.listSheetsForCourse(filters.courseId)
      : await store.listAllQuestionSheets();
    const scopedSheets = sheets.filter((s) => matchesCourseFilters(s.courseId, s.At));
    totalSheetsScanned = scopedSheets.length;

    for (const sheet of scopedSheets) {
      const qs = await store.resolveSheetQuestions(sheet);
      totalQuestionsScanned += qs.length;

      const flaggedQuestions: any[] = [];
      for (const q of qs) {
        const qIssues = validateQuestionFields(q);
        if (qIssues.length > 0) {
          let autoHealable = false;
          if (includeAutoHeal) {
            const healed = autoCorrectQuestionData(q);
            if (healed.changed) {
              const afterIssues = validateQuestionFields(healed.data);
              autoHealable = afterIssues.filter((i) => i.severity === 'error').length <
                qIssues.filter((i) => i.severity === 'error').length;
            }
          }
          flaggedQuestions.push({
            questionId: q.id,
            order: q.order,
            textSnippet: q.text.slice(0, 100),
            issues: qIssues,
            ...(includeAutoHeal ? { autoHealable } : {}),
          });
        }
      }

      if (flaggedQuestions.length > 0 || qs.length === 0) {
        sheetsWithIssues++;
      }

      if (onlyWithIssues && flaggedQuestions.length === 0 && qs.length > 0) {
        continue;
      }

      const c = sheet.courseId ? courseMap.get(sheet.courseId) : undefined;
      sheetAuditItems.push({
        sheetId: sheet.id,
        courseId: sheet.courseId,
        courseCode: c?.code || 'UNKNOWN',
        year: sheet.year,
        semester: sheet.semester,
        academicLevel: sheet.academicLevel,
        At: resolveEffectiveCampus(sheet.At, sheet.courseId, courseMap),
        baseHash: computeContentHash(qs),
        questionsCount: qs.length,
        flaggedQuestionsCount: flaggedQuestions.length,
        emptySheet: qs.length === 0,
        flaggedQuestions: flaggedQuestions.slice(0, 20),
      });
    }
  }

  const pagedNotes = noteAuditItems.slice(offset, offset + limit);
  const pagedSheets = sheetAuditItems.slice(offset, offset + limit);

  return {
    scope: {
      campus: targetCampus || 'ALL',
      adminLevel: ctx.adminLevel,
    },
    summary: {
      totalNotesScanned,
      notesWithErrors,
      notesWithWarnings,
      notesFlaggedReturned: pagedNotes.length,
      totalFlaggedNotes: noteAuditItems.length,
      totalSheetsScanned,
      totalQuestionsScanned,
      sheetsWithIssues,
      sheetsFlaggedReturned: pagedSheets.length,
      totalFlaggedSheets: sheetAuditItems.length,
      pagination: { offset, limit },
    },
    notes: pagedNotes,
    questionSheets: pagedSheets,
  };
}

export async function runCurriculumCoverageCrosscheck(
  store: McpFirestoreStore,
  ctx: McpSessionContext,
  filters: {
    university?: string;
    academicLevel?: string;
    semester?: '1st' | '2nd';
    department?: string;
  }
) {
  if (!ctx.isOverseer && filters.university && normalizeCampus(filters.university) !== ctx.scopedCampus) {
    throw new Error(
      `Campus scope violation: Cannot crosscheck "${filters.university.toUpperCase()}" using a "${ctx.scopedCampus.toUpperCase()}" Level 4 token.`
    );
  }

  const targetCampus = ctx.isOverseer
    ? filters.university
      ? normalizeCampus(filters.university)
      : null
    : ctx.scopedCampus;

  const [allCourses, allNotes, allSheets, disciplines] = await Promise.all([
    store.listAllCourses(),
    store.listAllNotes(),
    store.listAllQuestionSheets(),
    store.listDisciplines(),
  ]);

  const courseMap = new Map<string, Course>(allCourses.map((c) => [c.id, c]));

  const scopedCourses = allCourses.filter((c) => {
    if (targetCampus && normalizeCampus(c.At) !== targetCampus) return false;
    if (filters.academicLevel && String(c.level) !== String(filters.academicLevel)) return false;
    if (filters.semester && c.semester !== filters.semester) return false;
    if (filters.department) {
      const dept = (c.department || 'general').toLowerCase();
      if (!dept.includes(filters.department.toLowerCase())) return false;
    }
    return true;
  });

  const scopedCourseIds = new Set(scopedCourses.map((c) => c.id));

  const notesByCourse = new Map<string, Note[]>();
  const orphanedNotes: Array<{ noteId: string; title: string; courseId: string; At: string }> = [];
  const campusMismatchNotes: Array<{
    noteId: string;
    title: string;
    noteAt: string;
    courseId: string;
    courseAt: string;
  }> = [];

  for (const n of allNotes) {
    const parent = n.courseId ? courseMap.get(n.courseId) : undefined;
    const effCampus = resolveEffectiveCampus(n.At, n.courseId, courseMap);
    if (targetCampus && effCampus !== targetCampus) continue;

    if (!parent) {
      orphanedNotes.push({
        noteId: n.id,
        title: n.title,
        courseId: n.courseId,
        At: effCampus,
      });
      continue;
    }

    if (n.At && normalizeCampus(n.At) !== normalizeCampus(parent.At)) {
      campusMismatchNotes.push({
        noteId: n.id,
        title: n.title,
        noteAt: normalizeCampus(n.At),
        courseId: parent.id,
        courseAt: normalizeCampus(parent.At),
      });
    }

    if (scopedCourseIds.has(parent.id)) {
      const list = notesByCourse.get(parent.id) || [];
      list.push(n);
      notesByCourse.set(parent.id, list);
    }
  }

  const sheetsByCourse = new Map<string, QuestionSheet[]>();
  const orphanedSheets: Array<{ sheetId: string; courseId: string; year: string; At: string }> = [];
  const campusMismatchSheets: Array<{
    sheetId: string;
    sheetAt: string;
    courseId: string;
    courseAt: string;
  }> = [];

  for (const s of allSheets) {
    const parent = s.courseId ? courseMap.get(s.courseId) : undefined;
    const effCampus = resolveEffectiveCampus(s.At, s.courseId, courseMap);
    if (targetCampus && effCampus !== targetCampus) continue;

    if (!parent) {
      orphanedSheets.push({
        sheetId: s.id,
        courseId: s.courseId,
        year: s.year,
        At: effCampus,
      });
      continue;
    }

    if (s.At && normalizeCampus(s.At) !== normalizeCampus(parent.At)) {
      campusMismatchSheets.push({
        sheetId: s.id,
        sheetAt: normalizeCampus(s.At),
        courseId: parent.id,
        courseAt: normalizeCampus(parent.At),
      });
    }

    if (scopedCourseIds.has(parent.id)) {
      const list = sheetsByCourse.get(parent.id) || [];
      list.push(s);
      sheetsByCourse.set(parent.id, list);
    }
  }

  const missingLectureNotes: any[] = [];
  const missingPastQuestions: any[] = [];
  const thinNotes: any[] = [];
  const duplicateTitleCollisions: any[] = [];

  for (const c of scopedCourses) {
    if (c.disabled) continue;
    const cNotes = notesByCourse.get(c.id) || [];
    const cSheets = sheetsByCourse.get(c.id) || [];
    const lectureNotes = cNotes.filter((n) => n.type === 'lecture');
    const pqNotes = cNotes.filter((n) => n.type === 'past_question' || n.type === 'cbt');

    if (lectureNotes.length === 0) {
      missingLectureNotes.push({
        courseId: c.id,
        code: c.code,
        title: c.title,
        level: c.level,
        semester: c.semester,
        department: c.department || 'general',
        At: normalizeCampus(c.At),
      });
    }

    if (cSheets.length === 0 && pqNotes.length === 0) {
      missingPastQuestions.push({
        courseId: c.id,
        code: c.code,
        title: c.title,
        level: c.level,
        semester: c.semester,
        At: normalizeCampus(c.At),
      });
    }

    const titleMap = new Map<string, string[]>();
    for (const n of cNotes) {
      const normTitle = n.title.toLowerCase().trim().replace(/\s+/g, ' ');
      const arr = titleMap.get(normTitle) || [];
      arr.push(n.id);
      titleMap.set(normTitle, arr);

      const parsed = parseStoredNoteContent(n.content);
      if (parsed.blocks.length < 3) {
        thinNotes.push({
          noteId: n.id,
          title: n.title,
          courseId: c.id,
          courseCode: c.code,
          blockCount: parsed.blocks.length,
        });
      }
    }
    for (const [normTitle, ids] of titleMap.entries()) {
      if (ids.length > 1) {
        duplicateTitleCollisions.push({
          courseId: c.id,
          courseCode: c.code,
          normalizedTitle: normTitle,
          noteIds: ids,
        });
      }
    }
  }

  // Discipline integrity checks
  const allDisciplineDepts = new Set<string>();
  const staleDisciplineCourseRefs: Array<{ disciplineId: string; disciplineName: string; missingCourseId: string }> = [];
  for (const d of disciplines) {
    (d.departments || []).forEach((dept) => allDisciplineDepts.add(dept.toLowerCase().trim()));
    if (d.courses) {
      for (const cid of Object.keys(d.courses)) {
        if (!courseMap.has(cid)) {
          staleDisciplineCourseRefs.push({
            disciplineId: d.id,
            disciplineName: d.name,
            missingCourseId: cid,
          });
        }
      }
    }
  }

  const unmappedDepartmentCourses = scopedCourses
    .filter((c) => c.department && c.department !== 'general' && !allDisciplineDepts.has(c.department.toLowerCase().trim()))
    .map((c) => ({
      courseId: c.id,
      code: c.code,
      department: c.department,
      At: normalizeCampus(c.At),
    }));

  return {
    scope: { campus: targetCampus || 'ALL', adminLevel: ctx.adminLevel },
    summary: {
      scopedActiveCourses: scopedCourses.filter((c) => !c.disabled).length,
      coursesMissingLectureNotes: missingLectureNotes.length,
      coursesMissingPastQuestions: missingPastQuestions.length,
      thinNotesCount: thinNotes.length,
      duplicateTitleCollisionsCount: duplicateTitleCollisions.length,
      orphanedNotesCount: orphanedNotes.length,
      orphanedSheetsCount: orphanedSheets.length,
      campusMismatchCount: campusMismatchNotes.length + campusMismatchSheets.length,
      unmappedDepartmentCoursesCount: unmappedDepartmentCourses.length,
    },
    missingLectureNotes: missingLectureNotes.slice(0, 60),
    missingPastQuestions: missingPastQuestions.slice(0, 60),
    thinNotes: thinNotes.slice(0, 40),
    duplicateTitleCollisions,
    orphanedNotes: orphanedNotes.slice(0, 30),
    orphanedSheets: orphanedSheets.slice(0, 30),
    campusMismatches: {
      notes: campusMismatchNotes,
      sheets: campusMismatchSheets,
    },
    unmappedDepartmentCourses: unmappedDepartmentCourses.slice(0, 30),
    staleDisciplineCourseRefs: staleDisciplineCourseRefs.slice(0, 30),
  };
}

export async function runQuestionVsNoteCrosscheck(
  store: McpFirestoreStore,
  ctx: McpSessionContext,
  courseId: string,
  options: { includeFullText?: boolean }
) {
  const course = await store.getScopedCourseOrThrow(ctx, courseId);
  const [notes, sheets] = await Promise.all([
    store.listNotesForCourse(course.id),
    store.listSheetsForCourse(course.id),
  ]);

  const lectureNotes = notes.filter((n) => n.type === 'lecture');
  const noteKeywords = new Set<string>();
  const noteSummaries = lectureNotes.map((n) => {
    const parsed = parseStoredNoteContent(n.content);
    const outline = extractNoteOutline(parsed.blocks);
    outline.keywordTokens.forEach((t) => noteKeywords.add(t));
    return {
      noteId: n.id,
      title: n.title,
      headings: outline.headings,
      blockCount: parsed.blocks.length,
      ...(options.includeFullText ? { plx: parsed.plxMarkup } : {}),
    };
  });

  const allQuestions: Array<{
    sheetId: string;
    year: string;
    semester: string;
    question: Question;
  }> = [];

  for (const s of sheets) {
    const qs = await store.resolveSheetQuestions(s);
    for (const q of qs) {
      allQuestions.push({ sheetId: s.id, year: s.year, semester: s.semester, question: q });
    }
  }

  const stemMap = new Map<string, Array<{ sheetId: string; year: string; questionId: string }>>();
  const defectiveQuestions: any[] = [];
  const uncoveredTopicQuestions: any[] = [];

  for (const item of allQuestions) {
    const q = item.question;
    const issues = validateQuestionFields(q);
    if (issues.length > 0) {
      defectiveQuestions.push({
        sheetId: item.sheetId,
        year: item.year,
        questionId: q.id,
        order: q.order,
        textSnippet: q.text.slice(0, 120),
        issues,
      });
    }

    const normStem = q.text
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[^a-z0-9$\s]/g, '')
      .trim();
    if (normStem.length >= 12) {
      const list = stemMap.get(normStem) || [];
      list.push({ sheetId: item.sheetId, year: item.year, questionId: q.id });
      stemMap.set(normStem, list);
    }

    if (noteKeywords.size > 0) {
      const qTokens = `${q.text} ${q.correctAnswer} ${q.explanation || ''}`
        .toLowerCase()
        .replace(/\$[^$]*\$/g, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 5 && !STOP_WORDS.has(w));
      const matchedCount = qTokens.filter((t) => noteKeywords.has(t)).length;
      if (qTokens.length >= 3 && matchedCount === 0) {
        uncoveredTopicQuestions.push({
          sheetId: item.sheetId,
          year: item.year,
          questionId: q.id,
          textSnippet: q.text.slice(0, 140),
          note: 'No non-trivial concept terms from this question matched the course lecture notes.',
        });
      }
    }
  }

  const duplicateStems = Array.from(stemMap.entries())
    .filter(([, arr]) => arr.length > 1)
    .map(([stem, occurrences]) => ({
      stemPreview: stem.slice(0, 120),
      occurrences,
    }));

  // Also check which lecture notes have headings whose words never appear in any past question
  const allQuestionWords = new Set<string>(
    allQuestions
      .map((i) => `${i.question.text} ${i.question.correctAnswer} ${i.question.explanation || ''}`)
      .join(' ')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
  );

  const headingsWithoutQuestions = noteSummaries
    .flatMap((n) =>
      n.headings.map((h) => ({
        noteId: n.noteId,
        noteTitle: n.title,
        heading: h,
        tokens: h
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !STOP_WORDS.has(w)),
      }))
    )
    .filter((h) => h.tokens.length > 0 && h.tokens.every((t) => !allQuestionWords.has(t)))
    .map(({ noteId, noteTitle, heading }) => ({ noteId, noteTitle, heading }));

  return {
    course: {
      id: course.id,
      code: course.code,
      title: course.title,
      At: normalizeCampus(course.At),
    },
    summary: {
      lectureNotesCount: lectureNotes.length,
      questionSheetsCount: sheets.length,
      totalQuestionsCount: allQuestions.length,
      defectiveQuestionsCount: defectiveQuestions.length,
      duplicateQuestionGroupsCount: duplicateStems.length,
      questionsWithoutNoteTopicMatchCount: uncoveredTopicQuestions.length,
      noteHeadingsWithoutQuestionCoverageCount: headingsWithoutQuestions.length,
    },
    lectureNotesOutline: noteSummaries,
    defectiveQuestions: defectiveQuestions.slice(0, 40),
    duplicateStems: duplicateStems.slice(0, 25),
    questionsWithoutNoteTopicMatch: uncoveredTopicQuestions.slice(0, 30),
    noteHeadingsWithoutQuestionCoverage: headingsWithoutQuestions.slice(0, 40),
  };
}
