import fs from 'fs';
import path from 'path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  blocksToPlx,
  compileNoteInputToBlocks,
  computeContentHash,
  parseStoredNoteContent,
  validateQuestionFields,
} from '../src/lib/plxSerializer';
import type { McpVerificationSummary, Question } from '../src/types/index.js';
import {
  buildCourseBundle,
  buildScopedCoursesList,
  runBulkPlxAndLatexAudit,
  runCurriculumCoverageCrosscheck,
  runQuestionVsNoteCrosscheck,
} from './mcpAuditEngine.js';
import {
  McpFirestoreStore,
  McpSessionContext,
  normalizeCampus,
  signProposalIntegrity,
} from './mcpStore.js';

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message,
      },
    ],
  };
}

function readPlxStandardText(): string {
  const candidates = [
    path.resolve(process.cwd(), 'skills/plx-authoring/SKILL.md'),
    path.resolve(process.cwd(), 'public/assets/aistudio/COLEARN_STANDARD__1__7270888c.txt'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf-8');
      }
    } catch {}
  }
  return [
    'CoLearn PLX v4.0 Standard:',
    '- Root wrapper: <PLX>...</PLX>',
    '- Block tags: H1, H2, TEXT, B, I, U, MATH, LIST, ORDERED, TABLE, VIDEO, DIAGRAM, QUES',
    '- Math: Inline $...$ on single line; block math inside <MATH>...</MATH> without $ delimiters; KaTeX only (no \\ce{}).',
    '- Questions: <QUES ="1">Stem\\n<COR ="...">\\n<INC ="...">\\n<EXP ="..."></QUES>',
  ].join('\n');
}

function buildQuestionVerificationReport(
  questions: Array<{ text: string; correctAnswer: string; incorrectAnswers: string[]; explanation?: string }>
): McpVerificationSummary {
  const issues: McpVerificationSummary['issues'] = [];
  let errorCount = 0;
  let warningCount = 0;
  let mathErrors = 0;

  questions.forEach((q, idx) => {
    const qIssues = validateQuestionFields(q);
    for (const iss of qIssues) {
      if (iss.severity === 'error') {
        errorCount++;
        if (iss.code.startsWith('LATEX_')) mathErrors++;
      } else {
        warningCount++;
      }
      issues.push({
        severity: iss.severity,
        category: iss.code.startsWith('LATEX_') ? 'latex' : 'question',
        code: iss.code,
        line: idx + 1,
        tag: `Q${idx + 1}.${iss.field}`,
        message: `Question ${idx + 1} (${iss.field}): ${iss.message}`,
        snippet: iss.snippet,
      });
    }
  });

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    totalBlocks: questions.length,
    mathExpressionsChecked: questions.length,
    mathErrors,
    questionsCount: questions.length,
    issues: issues.slice(0, 50),
  };
}

export function createCoLearnMcpServer(
  ctx: McpSessionContext,
  store: McpFirestoreStore
): McpServer {
  const server = new McpServer({
    name: 'colearn-admin-mcp',
    version: '1.0.0',
  });

  const auditAndRun = async <T>(
    toolName: string,
    targetSummary: string,
    fn: () => Promise<T>
  ) => {
    try {
      const result = await fn();
      await store.appendAuditLog({
        eventType: 'tool_call',
        tokenId: ctx.tokenId,
        adminUid: ctx.adminUid,
        At: ctx.scopedCampus,
        toolName,
        targetSummary,
        status: 'ok',
        createdAt: new Date().toISOString(),
      });
      return jsonResult(result);
    } catch (err: any) {
      const msg = err?.message || String(err);
      await store.appendAuditLog({
        eventType: 'tool_call',
        tokenId: ctx.tokenId,
        adminUid: ctx.adminUid,
        At: ctx.scopedCampus,
        toolName,
        targetSummary,
        status: msg.toLowerCase().includes('scope violation') ? 'denied' : 'error',
        createdAt: new Date().toISOString(),
      });
      return errorResult(msg);
    }
  };

  // =========================================================================
  // 1. READ & CROSSCHECK TOOLS
  // =========================================================================

  server.registerTool(
    'list_scoped_courses',
    {
      title: 'List Scoped Courses',
      description:
        'List courses accessible to the authenticated admin token (strictly pinned to the admin university for Level 4; global or filterable for Level 5), including note and question sheet counts.',
      inputSchema: {
        university: z.string().optional().describe('Level 5 only: filter by university code (e.g. futo, unilag).'),
        level: z.string().optional().describe('Academic level filter (e.g. 100, 200, 300).'),
        semester: z.enum(['1st', '2nd']).optional().describe('Semester filter.'),
        department: z.string().optional().describe('Department substring filter.'),
        search: z.string().optional().describe('Course code or title search.'),
        onlyMissingNotes: z.boolean().optional().describe('Only return courses with 0 notes.'),
        onlyMissingSheets: z.boolean().optional().describe('Only return courses with 0 question sheets.'),
        includeDisabled: z.boolean().optional().describe('Include disabled courses (default false).'),
      },
    },
    async (args) => {
      if (!ctx.isOverseer && args.university && normalizeCampus(args.university) !== ctx.scopedCampus) {
        return errorResult(
          `Campus scope violation: Your Level 4 token is restricted to "${ctx.scopedCampus.toUpperCase()}".`
        );
      }
      return auditAndRun(
        'list_scoped_courses',
        `campus=${args.university || ctx.scopedCampus} search=${args.search || ''}`,
        () => buildScopedCoursesList(store, ctx, args)
      );
    }
  );

  server.registerTool(
    'get_course_bundle',
    {
      title: 'Get Course Bundle',
      description:
        'Fetch full context for an existing course inside your campus scope: course metadata, referencing disciplines, lecture/study notes (serialized as PLX v4.0 and/or blocks with optimistic baseHash), video questions, and past question sheets.',
      inputSchema: {
        courseId: z.string().min(1).describe('Firestore course document ID.'),
        format: z.enum(['plx', 'blocks', 'both']).optional().describe('Note output format (default: plx).'),
        includeQuestions: z.boolean().optional().describe('Include question sheets and video questions (default true).'),
      },
    },
    async (args) =>
      auditAndRun('get_course_bundle', `courseId=${args.courseId}`, () =>
        buildCourseBundle(store, ctx, args.courseId, {
          format: args.format,
          includeQuestions: args.includeQuestions,
        })
      )
  );

  server.registerTool(
    'audit_plx_and_latex',
    {
      title: 'Bulk PLX & LaTeX Audit',
      description:
        'Run CoLearn PLX v4.0 structural, table CSV, <A> accent, MCQ structural, and real KaTeX math validation across a single note, course, semester, level, or entire scoped campus.',
      inputSchema: {
        noteId: z.string().optional().describe('Audit a single note ID.'),
        courseId: z.string().optional().describe('Audit all notes & sheets inside a course ID.'),
        semester: z.enum(['1st', '2nd']).optional().describe('Filter by course semester.'),
        academicLevel: z.string().optional().describe('Filter by academic level (e.g. 100, 200).'),
        university: z.string().optional().describe('Level 5 only: filter by university code.'),
        includeNotes: z.boolean().optional().describe('Audit notes (default true).'),
        includeQuestions: z.boolean().optional().describe('Audit question sheets (default true).'),
        includeAutoHealPreview: z
          .boolean()
          .optional()
          .describe('Run CoLearn auto-corrector preview to check if issues are auto-healable.'),
        onlyWithIssues: z
          .boolean()
          .optional()
          .describe('Only return items with errors or warnings (default true).'),
        limit: z.number().int().min(1).max(150).optional().describe('Page size (default 40, max 150).'),
        offset: z.number().int().min(0).optional().describe('Pagination offset (default 0).'),
      },
    },
    async (args) =>
      auditAndRun(
        'audit_plx_and_latex',
        `noteId=${args.noteId || ''} courseId=${args.courseId || ''} campus=${args.university || ctx.scopedCampus}`,
        () => runBulkPlxAndLatexAudit(store, ctx, args)
      )
  );

  server.registerTool(
    'crosscheck_curriculum_coverage',
    {
      title: 'Crosscheck Curriculum Coverage',
      description:
        'Cross-reference disciplines, courses, notes, and question sheets within your authorized campus scope to identify missing lecture notes, missing past questions, thin notes, duplicate titles, orphaned records, and campus metadata mismatches.',
      inputSchema: {
        university: z.string().optional().describe('Level 5 only: target university code.'),
        academicLevel: z.string().optional().describe('Filter by academic level (e.g. 100, 200).'),
        semester: z.enum(['1st', '2nd']).optional().describe('Filter by semester.'),
        department: z.string().optional().describe('Filter by department.'),
      },
    },
    async (args) =>
      auditAndRun(
        'crosscheck_curriculum_coverage',
        `campus=${args.university || ctx.scopedCampus} level=${args.academicLevel || 'all'}`,
        () => runCurriculumCoverageCrosscheck(store, ctx, args)
      )
  );

  server.registerTool(
    'crosscheck_questions_against_notes',
    {
      title: 'Crosscheck Questions Against Notes',
      description:
        'Compare all past question sheets inside a course against its lecture notes to surface malformed MCQs, duplicate stems across years, KaTeX errors, lecture headings lacking practice questions, and questions whose concepts are missing from notes.',
      inputSchema: {
        courseId: z.string().min(1).describe('Course ID to crosscheck.'),
        includeFullText: z.boolean().optional().describe('Include full PLX text of lecture notes (default false).'),
      },
    },
    async (args) =>
      auditAndRun('crosscheck_questions_against_notes', `courseId=${args.courseId}`, () =>
        runQuestionVsNoteCrosscheck(store, ctx, args.courseId, {
          includeFullText: args.includeFullText,
        })
      )
  );

  server.registerTool(
    'list_mcp_proposals',
    {
      title: 'List MCP Staging Proposals',
      description:
        'View pending, approved, or rejected MCP staging proposals inside your campus scope (including admin rejection notes so you can revise rejected drafts).',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'rejected']).optional(),
        courseId: z.string().optional(),
        actionType: z
          .enum([
            'create_note',
            'update_note',
            'create_question_sheet',
            'add_questions',
            'update_questions',
          ])
          .optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args) =>
      auditAndRun('list_mcp_proposals', `status=${args.status || 'all'}`, () =>
        store.listScopedProposals(ctx, args)
      )
  );

  // =========================================================================
  // 2. STAGED PROPOSAL TOOLS (NO DIRECT LIVE WRITES, NO COURSE CREATION)
  // =========================================================================

  server.registerTool(
    'propose_note_create',
    {
      title: 'Propose New Note (Staged)',
      description:
        'Stage a new note for an EXISTING course inside your campus scope. Validates PLX v4.0 and KaTeX before staging. Writes strictly to the Admin Panel approval queue (never publishes live and never creates courses).',
      inputSchema: {
        courseId: z.string().min(1).describe('Existing Firestore course ID.'),
        title: z.string().min(2).max(200).describe('Note title.'),
        type: z.enum(['lecture', 'past_question', 'cbt']).describe('Note category.'),
        content: z
          .string()
          .min(10)
          .describe('Full PLX v4.0 markup (<PLX>...</PLX>) or NoteBlock[] JSON string.'),
        videoUrl: z.string().optional().describe('Optional associated video URL.'),
        rationale: z.string().min(5).max(1000).describe('Summary explaining why this note is proposed.'),
      },
    },
    async (args) =>
      auditAndRun('propose_note_create', `courseId=${args.courseId} title=${args.title}`, async () => {
        const course = await store.getScopedCourseOrThrow(ctx, args.courseId);
        const compiled = compileNoteInputToBlocks(args.content, args.type);
        if (!compiled.verification.valid) {
          throw new Error(
            `PLX/KaTeX verification failed with ${compiled.verification.errors.length} error(s). Fix before staging:\n` +
              compiled.verification.errors
                .slice(0, 10)
                .map((e) => `[Line ${e.line}] ${e.code}: ${e.message}`)
                .join('\n')
          );
        }

        const effectiveAt = normalizeCampus(course.At);
        const createdAt = new Date().toISOString();
        const baseHash = computeContentHash(`new:${course.id}:${args.title}`);
        const serverIntegrity = signProposalIntegrity({
          actionType: 'create_note',
          targetCollection: 'notes',
          courseId: course.id,
          At: effectiveAt,
          baseHash,
          createdByTokenId: ctx.tokenId,
          createdAt,
        });

        const proposalId = await store.createStagingProposal({
          actionType: 'create_note',
          targetCollection: 'notes',
          targetDocId: null,
          courseId: course.id,
          courseCode: course.code,
          courseTitle: course.title,
          At: effectiveAt,
          status: 'pending',
          baseHash,
          rationale: args.rationale.trim(),
          proposedPayload: {
            courseId: course.id,
            title: args.title.trim(),
            type: args.type,
            content: compiled.blocksJson,
            ...(args.videoUrl ? { videoUrl: args.videoUrl.trim() } : {}),
            At: effectiveAt,
          },
          beforeSnapshot: null,
          diffSummary: {
            summaryText: `New ${args.type} note "${args.title.trim()}" (${compiled.blocks.length} blocks) for ${course.code}.`,
            blocksAdded: compiled.blocks.length,
            blocksRemoved: 0,
            blocksModified: 0,
            plxPreview: compiled.plxMarkup,
          },
          verificationReport: {
            valid: compiled.verification.valid,
            errorCount: compiled.verification.errors.length,
            warningCount: compiled.verification.warnings.length,
            totalBlocks: compiled.verification.summary.totalBlocks,
            mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
            mathErrors: compiled.verification.summary.mathErrors,
            questionsCount: compiled.verification.summary.questionsCount,
            issues: compiled.verification.issues.slice(0, 40),
          },
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt,
          serverIntegrity,
        });

        await store.appendAuditLog({
          eventType: 'proposal_created',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: effectiveAt,
          toolName: 'propose_note_create',
          targetSummary: `${proposalId} -> new note "${args.title.trim()}" (${course.code})`,
          status: 'ok',
          createdAt,
        });

        return {
          staged: true,
          status: 'pending',
          proposalId,
          courseCode: course.code,
          At: effectiveAt,
          blockCount: compiled.blocks.length,
          warningsCount: compiled.verification.warnings.length,
          message:
            'Note proposal staged in mcp_proposals. An admin must manually review and approve it in Admin Panel -> MCP Crosscheck before it is published.',
        };
      })
  );

  server.registerTool(
    'propose_note_fix',
    {
      title: 'Propose Note Fix / Update (Staged)',
      description:
        'Stage a fix or update to an existing note inside your campus scope. Validates PLX v4.0 + KaTeX, verifies campus isolation and optimistic baseHash, and stages a diff in the Admin Panel approval queue.',
      inputSchema: {
        noteId: z.string().min(1).describe('Existing note ID to fix/update.'),
        title: z.string().min(2).max(200).optional().describe('Updated note title (defaults to existing title).'),
        type: z.enum(['lecture', 'past_question', 'cbt']).optional().describe('Updated note type (defaults to existing).'),
        content: z
          .string()
          .min(10)
          .describe('Complete corrected PLX v4.0 markup (<PLX>...</PLX>) or NoteBlock[] JSON string.'),
        videoUrl: z.string().optional().describe('Optional updated video URL.'),
        expectedBaseHash: z
          .string()
          .optional()
          .describe('Optional optimistic concurrency hash from audit/get_course_bundle.'),
        rationale: z.string().min(5).max(1000).describe('Summary of issues fixed or improvements made.'),
      },
    },
    async (args) =>
      auditAndRun('propose_note_fix', `noteId=${args.noteId}`, async () => {
        const { note, course, effectiveCampus } = await store.getScopedNoteOrThrow(ctx, args.noteId);
        const currentHash = computeContentHash(note.content);
        if (args.expectedBaseHash && args.expectedBaseHash !== currentHash) {
          throw new Error(
            `Stale baseHash: note "${note.title}" was modified since you read it (expected ${args.expectedBaseHash}, current ${currentHash}). Re-fetch the note before proposing a fix.`
          );
        }

        const nextType = args.type || note.type;
        const nextTitle = (args.title || note.title).trim();
        const compiled = compileNoteInputToBlocks(args.content, nextType);
        if (!compiled.verification.valid) {
          throw new Error(
            `Proposed note fix failed PLX/KaTeX verification with ${compiled.verification.errors.length} error(s):\n` +
              compiled.verification.errors
                .slice(0, 10)
                .map((e) => `[Line ${e.line}] ${e.code}: ${e.message}`)
                .join('\n')
          );
        }

        const beforeParsed = parseStoredNoteContent(note.content);
        const deltaBlocks = compiled.blocks.length - beforeParsed.blocks.length;
        const createdAt = new Date().toISOString();
        const serverIntegrity = signProposalIntegrity({
          actionType: 'update_note',
          targetCollection: 'notes',
          courseId: note.courseId,
          At: effectiveCampus,
          baseHash: currentHash,
          createdByTokenId: ctx.tokenId,
          createdAt,
        });

        const proposalId = await store.createStagingProposal({
          actionType: 'update_note',
          targetCollection: 'notes',
          targetDocId: note.id,
          courseId: note.courseId,
          courseCode: course?.code || 'UNKNOWN',
          courseTitle: course?.title || 'Unknown Course',
          At: effectiveCampus,
          status: 'pending',
          baseHash: currentHash,
          rationale: args.rationale.trim(),
          proposedPayload: {
            courseId: note.courseId,
            title: nextTitle,
            type: nextType,
            content: compiled.blocksJson,
            ...(args.videoUrl !== undefined
              ? { videoUrl: args.videoUrl.trim() }
              : note.videoUrl
                ? { videoUrl: note.videoUrl }
                : {}),
            At: effectiveCampus,
          },
          beforeSnapshot: {
            title: note.title,
            type: note.type,
            blockCount: beforeParsed.blocks.length,
            plx: beforeParsed.plxMarkup,
          },
          diffSummary: {
            summaryText: `Update note "${note.title}" (${beforeParsed.blocks.length} -> ${compiled.blocks.length} blocks).`,
            blocksAdded: Math.max(deltaBlocks, 0),
            blocksRemoved: Math.max(-deltaBlocks, 0),
            blocksModified: compiled.blocks.length,
            plxPreview: compiled.plxMarkup,
            beforePlxPreview: beforeParsed.plxMarkup,
          },
          verificationReport: {
            valid: compiled.verification.valid,
            errorCount: compiled.verification.errors.length,
            warningCount: compiled.verification.warnings.length,
            totalBlocks: compiled.verification.summary.totalBlocks,
            mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
            mathErrors: compiled.verification.summary.mathErrors,
            questionsCount: compiled.verification.summary.questionsCount,
            issues: compiled.verification.issues.slice(0, 40),
          },
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt,
          serverIntegrity,
        });

        await store.appendAuditLog({
          eventType: 'proposal_created',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: effectiveCampus,
          toolName: 'propose_note_fix',
          targetSummary: `${proposalId} -> update note ${note.id} ("${note.title}")`,
          status: 'ok',
          createdAt,
        });

        return {
          staged: true,
          status: 'pending',
          proposalId,
          noteId: note.id,
          courseCode: course?.code || 'UNKNOWN',
          At: effectiveCampus,
          baseHash: currentHash,
          warningsCount: compiled.verification.warnings.length,
          message:
            'Note fix staged in mcp_proposals. An admin must manually inspect and approve it in the Admin Panel before it updates the live note.',
        };
      })
  );

  const QuestionInputSchema = z.object({
    text: z.string().min(3),
    correctAnswer: z.string().min(1),
    incorrectAnswers: z.array(z.string().min(1)).min(1).max(5),
    explanation: z.string().optional().default(''),
  });

  server.registerTool(
    'propose_question_sheet_create',
    {
      title: 'Propose New Past Question Sheet (Staged)',
      description:
        'Stage a new past-question sheet with verified questions for an EXISTING course inside your campus scope. Validates MCQ structure and KaTeX expressions before staging for manual Admin Panel approval.',
      inputSchema: {
        courseId: z.string().min(1).describe('Existing Firestore course ID.'),
        semester: z.enum(['1st', '2nd']).describe('Semester for this question sheet.'),
        academicLevel: z.string().min(2).max(16).describe('Academic level (e.g. 100, 200).'),
        year: z.string().min(4).max(24).describe('Exam session/year label (e.g. 2023/2024).'),
        isAvailable: z.boolean().optional().describe('Whether sheet should be active upon approval (default true).'),
        questions: z.array(QuestionInputSchema).min(1).max(150),
        rationale: z.string().min(5).max(1000).describe('Reason/source summary for this sheet.'),
      },
    },
    async (args) =>
      auditAndRun('propose_question_sheet_create', `courseId=${args.courseId} year=${args.year}`, async () => {
        const course = await store.getScopedCourseOrThrow(ctx, args.courseId);
        const verification = buildQuestionVerificationReport(args.questions);
        if (!verification.valid) {
          throw new Error(
            `Question validation failed with ${verification.errorCount} error(s):\n` +
              verification.issues
                .filter((i) => i.severity === 'error')
                .slice(0, 10)
                .map((i) => i.message)
                .join('\n')
          );
        }

        const effectiveAt = normalizeCampus(course.At);
        const createdAt = new Date().toISOString();
        const baseHash = computeContentHash(`new_sheet:${course.id}:${args.year}:${args.semester}`);
        const normalizedQuestions = args.questions.map((q, idx) => ({
          id: `q_mcp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          courseId: course.id,
          text: q.text.trim(),
          correctAnswer: q.correctAnswer.trim(),
          incorrectAnswers: q.incorrectAnswers.map((a) => a.trim()),
          explanation: (q.explanation || '').trim(),
          order: idx + 1,
          createdAt,
        }));

        const serverIntegrity = signProposalIntegrity({
          actionType: 'create_question_sheet',
          targetCollection: 'questionSheets',
          courseId: course.id,
          At: effectiveAt,
          baseHash,
          createdByTokenId: ctx.tokenId,
          createdAt,
        });

        const proposalId = await store.createStagingProposal({
          actionType: 'create_question_sheet',
          targetCollection: 'questionSheets',
          targetDocId: null,
          courseId: course.id,
          courseCode: course.code,
          courseTitle: course.title,
          At: effectiveAt,
          status: 'pending',
          baseHash,
          rationale: args.rationale.trim(),
          proposedPayload: {
            courseId: course.id,
            semester: args.semester,
            academicLevel: args.academicLevel.trim(),
            year: args.year.trim(),
            isAvailable: args.isAvailable ?? true,
            At: effectiveAt,
            questions: normalizedQuestions,
          },
          beforeSnapshot: null,
          diffSummary: {
            summaryText: `New ${args.year.trim()} (${args.semester} sem) past question sheet with ${normalizedQuestions.length} question(s) for ${course.code}.`,
            questionsAffected: normalizedQuestions.length,
          },
          verificationReport: verification,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt,
          serverIntegrity,
        });

        await store.appendAuditLog({
          eventType: 'proposal_created',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: effectiveAt,
          toolName: 'propose_question_sheet_create',
          targetSummary: `${proposalId} -> new sheet ${course.code} (${args.year})`,
          status: 'ok',
          createdAt,
        });

        return {
          staged: true,
          status: 'pending',
          proposalId,
          courseCode: course.code,
          At: effectiveAt,
          questionsCount: normalizedQuestions.length,
          warningsCount: verification.warningCount,
          message:
            'Past question sheet staged in mcp_proposals. An admin must manually approve it in Admin Panel -> MCP Crosscheck before it goes live.',
        };
      })
  );

  server.registerTool(
    'propose_questions_update_or_add',
    {
      title: 'Propose Past Question Fixes or Additions (Staged)',
      description:
        'Stage targeted fixes to existing questions or append new questions to an existing question sheet inside your campus scope. Validates KaTeX & options and stages in Admin Panel approval queue.',
      inputSchema: {
        sheetId: z.string().min(1).describe('Existing QuestionSheet document ID.'),
        mode: z.enum(['add_questions', 'update_questions']).describe('Operation type on the sheet.'),
        questions: z
          .array(
            z.object({
              questionId: z
                .string()
                .optional()
                .describe('Required when mode=update_questions to identify the target question.'),
              text: z.string().optional(),
              correctAnswer: z.string().optional(),
              incorrectAnswers: z.array(z.string()).optional(),
              explanation: z.string().optional(),
            })
          )
          .min(1)
          .max(150),
        expectedBaseHash: z.string().optional().describe('Optional optimistic baseHash of current sheet questions.'),
        rationale: z.string().min(5).max(1000).describe('Summary of fixes or new questions.'),
      },
    },
    async (args) =>
      auditAndRun('propose_questions_update_or_add', `sheetId=${args.sheetId} mode=${args.mode}`, async () => {
        const { sheet, questions: existingQuestions, course, effectiveCampus } =
          await store.getScopedSheetOrThrow(ctx, args.sheetId);

        const currentHash = computeContentHash(existingQuestions);
        if (args.expectedBaseHash && args.expectedBaseHash !== currentHash) {
          throw new Error(
            `Stale baseHash: sheet "${sheet.id}" changed since last read (expected ${args.expectedBaseHash}, current ${currentHash}).`
          );
        }

        const createdAt = new Date().toISOString();
        let nextQuestions: Question[] = [];
        let changedItems: Question[] = [];
        const beforeItems: Question[] = [];

        if (args.mode === 'add_questions') {
          let nextOrder = existingQuestions.length + 1;
          const added: Question[] = args.questions.map((q, idx) => {
            if (!q.text || !q.correctAnswer || !Array.isArray(q.incorrectAnswers) || q.incorrectAnswers.length === 0) {
              throw new Error(
                `Added question at index ${idx} must include text, correctAnswer, and at least 1 incorrectAnswer.`
              );
            }
            return {
              id: `q_mcp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
              sheetId: sheet.id,
              courseId: sheet.courseId,
              text: q.text.trim(),
              correctAnswer: q.correctAnswer.trim(),
              incorrectAnswers: q.incorrectAnswers.map((a) => a.trim()),
              explanation: (q.explanation || '').trim(),
              order: nextOrder++,
              authorId: ctx.adminUid,
              createdAt,
            };
          });
          changedItems = added;
          nextQuestions = [...existingQuestions, ...added];
        } else {
          const patchById = new Map<string, (typeof args.questions)[number]>();
          for (const item of args.questions) {
            if (!item.questionId) {
              throw new Error('Every item in update_questions mode requires questionId.');
            }
            patchById.set(item.questionId, item);
          }

          const foundIds = new Set<string>();
          nextQuestions = existingQuestions.map((existingQ) => {
            const patch = patchById.get(existingQ.id);
            if (!patch) return existingQ;
            foundIds.add(existingQ.id);
            beforeItems.push(existingQ);
            const updatedQ: Question = {
              ...existingQ,
              text: patch.text !== undefined ? patch.text.trim() : existingQ.text,
              correctAnswer:
                patch.correctAnswer !== undefined ? patch.correctAnswer.trim() : existingQ.correctAnswer,
              incorrectAnswers:
                patch.incorrectAnswers !== undefined
                  ? patch.incorrectAnswers.map((a) => a.trim())
                  : existingQ.incorrectAnswers,
              explanation:
                patch.explanation !== undefined ? patch.explanation.trim() : existingQ.explanation || '',
            };
            changedItems.push(updatedQ);
            return updatedQ;
          });

          for (const reqId of patchById.keys()) {
            if (!foundIds.has(reqId)) {
              throw new Error(`Question ID "${reqId}" was not found in sheet "${sheet.id}".`);
            }
          }
        }

        const verification = buildQuestionVerificationReport(changedItems);
        if (!verification.valid) {
          throw new Error(
            `Question verification failed with ${verification.errorCount} error(s):\n` +
              verification.issues
                .filter((i) => i.severity === 'error')
                .slice(0, 10)
                .map((i) => i.message)
                .join('\n')
          );
        }

        const actionType = args.mode === 'add_questions' ? 'add_questions' : 'update_questions';
        const serverIntegrity = signProposalIntegrity({
          actionType,
          targetCollection: 'questionSheets',
          courseId: sheet.courseId,
          At: effectiveCampus,
          baseHash: currentHash,
          createdByTokenId: ctx.tokenId,
          createdAt,
        });

        const proposalId = await store.createStagingProposal({
          actionType,
          targetCollection: 'questionSheets',
          targetDocId: sheet.id,
          courseId: sheet.courseId,
          courseCode: course?.code || 'UNKNOWN',
          courseTitle: course?.title || 'Unknown Course',
          At: effectiveCampus,
          status: 'pending',
          baseHash: currentHash,
          rationale: args.rationale.trim(),
          proposedPayload: {
            sheetId: sheet.id,
            courseId: sheet.courseId,
            year: sheet.year,
            semester: sheet.semester,
            mode: args.mode,
            changedQuestions: changedItems,
            fullQuestionsList: nextQuestions,
          },
          beforeSnapshot: {
            questionsCount: existingQuestions.length,
            beforeQuestions: beforeItems,
          },
          diffSummary: {
            summaryText:
              args.mode === 'add_questions'
                ? `Add ${changedItems.length} question(s) to ${course?.code || sheet.courseId} (${sheet.year}).`
                : `Update ${changedItems.length} question(s) in ${course?.code || sheet.courseId} (${sheet.year}).`,
            questionsAffected: changedItems.length,
          },
          verificationReport: verification,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt,
          serverIntegrity,
        });

        await store.appendAuditLog({
          eventType: 'proposal_created',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: effectiveCampus,
          toolName: 'propose_questions_update_or_add',
          targetSummary: `${proposalId} -> ${actionType} on sheet ${sheet.id} (${changedItems.length} items)`,
          status: 'ok',
          createdAt,
        });

        return {
          staged: true,
          status: 'pending',
          proposalId,
          sheetId: sheet.id,
          courseCode: course?.code || 'UNKNOWN',
          At: effectiveCampus,
          questionsAffected: changedItems.length,
          warningsCount: verification.warningCount,
          message:
            'Question proposal staged in mcp_proposals. An admin must manually approve it in Admin Panel -> MCP Crosscheck before updating live questions.',
        };
      })
  );

  // =========================================================================
  // 3. RESOURCES
  // =========================================================================

  server.registerResource(
    'colearn-scope',
    'colearn://scope',
    {
      title: 'Current Admin MCP Scope',
      description: 'Displays the active token identity, role level, allowed campus scope, and staging rules.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              tokenId: ctx.tokenId,
              tokenLabel: ctx.tokenLabel,
              adminUid: ctx.adminUid,
              adminUsername: ctx.adminUsername,
              adminLevel: ctx.adminLevel,
              isOverseer: ctx.isOverseer,
              scopedCampus: ctx.isOverseer ? 'ALL_CAMPUSES' : ctx.scopedCampus,
              permissions: {
                canReadCoursesAndNotes: true,
                canCreateCourses: false,
                canModifyCourses: false,
                writeMode: 'staging_only_requires_admin_panel_approval',
              },
            },
            null,
            2
          ),
        },
      ],
    })
  );

  server.registerResource(
    'plx-standard',
    'colearn://plx-standard',
    {
      title: 'CoLearn PLX v4.0 Authoring Standard',
      description: 'Official CoLearn PLX tag rules, KaTeX constraints, and <A> accent shortcut specifications.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: readPlxStandardText(),
        },
      ],
    })
  );

  server.registerResource(
    'course-notes-plx',
    new ResourceTemplate('colearn://course/{courseId}/notes', {
      list: async () => {
        const courses = await store.listScopedCourses(ctx);
        return {
          resources: courses.slice(0, 100).map((c) => ({
            uri: `colearn://course/${c.id}/notes`,
            name: `${c.code} Notes (${normalizeCampus(c.At).toUpperCase()})`,
            description: c.title,
            mimeType: 'text/plain',
          })),
        };
      },
    }),
    {
      title: 'Course Lecture Notes (PLX)',
      description: 'Returns all lecture and study notes for a scoped course serialized in canonical PLX v4.0.',
      mimeType: 'text/plain',
    },
    async (uri, variables) => {
      const courseId = String(variables.courseId || '');
      const course = await store.getScopedCourseOrThrow(ctx, courseId);
      const notes = await store.listNotesForCourse(course.id);
      const rendered = notes
        .map((n) => {
          const parsed = parseStoredNoteContent(n.content);
          return `<!-- NOTE id="${n.id}" title="${n.title}" type="${n.type}" baseHash="${computeContentHash(n.content)}" -->\n${parsed.plxMarkup || blocksToPlx(parsed.blocks)}`;
        })
        .join('\n\n');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text: rendered || `<!-- No notes yet for ${course.code} -->`,
          },
        ],
      };
    }
  );

  server.registerResource(
    'course-questions',
    new ResourceTemplate('colearn://course/{courseId}/questions', {
      list: async () => {
        const courses = await store.listScopedCourses(ctx);
        return {
          resources: courses.slice(0, 100).map((c) => ({
            uri: `colearn://course/${c.id}/questions`,
            name: `${c.code} Past Questions (${normalizeCampus(c.At).toUpperCase()})`,
            description: c.title,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    {
      title: 'Course Past Question Sheets',
      description: 'Returns all past question sheets and questions for a scoped course.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const courseId = String(variables.courseId || '');
      const bundle = await buildCourseBundle(store, ctx, courseId, {
        format: 'plx',
        includeQuestions: true,
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(bundle.questionSheets, null, 2),
          },
        ],
      };
    }
  );

  // =========================================================================
  // 4. PROMPTS
  // =========================================================================

  server.registerPrompt(
    'crosscheck-course-notes',
    {
      title: 'Crosscheck Course Notes & PLX Quality',
      description:
        'Guided workflow to audit PLX/KaTeX syntax, check syllabus alignment, and stage clean fixes for admin review.',
      argsSchema: {
        courseId: z.string().describe('Target Firestore course ID.'),
      },
    },
    async ({ courseId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Audit and crosscheck all notes and past questions for CoLearn course "${courseId}".`,
              'Follow this workflow:',
              '1. Read `colearn://scope` and `colearn://plx-standard` to respect campus scope and PLX v4.0 / KaTeX rules (no \\ce{}, single-line $...$, CSV <TABLE>).',
              '2. Run `audit_plx_and_latex` with `courseId`, `includeAutoHealPreview: true`, and `onlyWithIssues: false`.',
              '3. Run `crosscheck_questions_against_notes` for the same `courseId`.',
              '4. Inspect affected notes via `get_course_bundle` so you preserve `baseHash`.',
              '5. For every note needing LaTeX, formatting, or accuracy repairs, submit a minimal `propose_note_fix` (passing `expectedBaseHash` and clear `rationale`). Do NOT attempt to create courses.',
              '6. Summarize all staged proposal IDs so the admin can approve them in the Admin Panel.',
            ].join('\n'),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'crosscheck-and-fill-past-questions',
    {
      title: 'Crosscheck & Draft Past Questions from Notes',
      description:
        'Inspect lecture notes and existing question sheets for a course, fix malformed questions, and stage missing practice questions.',
      argsSchema: {
        courseId: z.string().describe('Target Firestore course ID.'),
      },
    },
    async ({ courseId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Crosscheck past questions against lecture notes for course "${courseId}":`,
              '1. Call `crosscheck_questions_against_notes` for this courseId.',
              '2. If any existing questions have LaTeX errors, missing explanations, or duplicate/missing distractors, stage fixes with `propose_questions_update_or_add` (`mode: "update_questions"`).',
              '3. For major lecture note sections with zero question coverage, stage well-explained MCQs (`correctAnswer` + 3 plausible `incorrectAnswers` + KaTeX-valid `explanation`) via `propose_questions_update_or_add` (`mode: "add_questions"`) or `propose_question_sheet_create`.',
              '4. Provide a concise report of findings and pending proposal IDs for Admin Panel verification.',
            ].join('\n'),
          },
        },
      ],
    })
  );

  return server;
}
