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
import type { McpProposal, McpVerificationSummary, Question } from '../src/types/index.js';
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
import { COLEARN_MATH_SPEC_PROMPT_SUMMARY } from '../src/lib/colearnMathCatalog';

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
    '',
    COLEARN_MATH_SPEC_PROMPT_SUMMARY,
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

function summarizeProposalForList(p: McpProposal) {
  return {
    id: p.id,
    actionType: p.actionType,
    targetCollection: p.targetCollection,
    targetDocId: p.targetDocId ?? null,
    courseId: p.courseId,
    courseCode: p.courseCode,
    courseTitle: p.courseTitle,
    At: p.At,
    status: p.status,
    revisionCount: p.revisionCount ?? 0,
    createdAt: p.createdAt,
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    rationale: String(p.rationale || '').slice(0, 300),
    summaryText: p.diffSummary?.summaryText || '',
    diffCounts: {
      blocksAdded: p.diffSummary?.blocksAdded ?? 0,
      blocksRemoved: p.diffSummary?.blocksRemoved ?? 0,
      blocksModified: p.diffSummary?.blocksModified ?? 0,
      questionsAffected: p.diffSummary?.questionsAffected ?? 0,
    },
    ...(p.proposedPayload?.title ? { proposedTitle: p.proposedPayload.title } : {}),
    ...(p.proposedPayload?.type ? { proposedNoteType: p.proposedPayload.type } : {}),
    ...(p.proposedPayload?.year ? { proposedSheetYear: p.proposedPayload.year } : {}),
    ...(p.proposedPayload?.semester ? { proposedSheetSemester: p.proposedPayload.semester } : {}),
    verificationSummary: {
      valid: Boolean(p.verificationReport?.valid),
      errorCount: p.verificationReport?.errorCount ?? 0,
      warningCount: p.verificationReport?.warningCount ?? 0,
      mathErrors: p.verificationReport?.mathErrors ?? 0,
      questionsCount: p.verificationReport?.questionsCount ?? 0,
    },
    createdByTokenId: p.createdByTokenId,
    createdByTokenLabel: p.createdByTokenLabel,
    createdByAdminName: p.createdByAdminName,
    ...(p.reviewedByName ? { reviewedByName: p.reviewedByName } : {}),
    ...(p.reviewedAt ? { reviewedAt: p.reviewedAt } : {}),
    ...(p.reviewReason ? { reviewReason: p.reviewReason } : {}),
    ...(p.appliedTargetId ? { appliedTargetId: p.appliedTargetId } : {}),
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
        'View pending, approved, or rejected MCP staging proposals inside your authorized scope (campus-pinned for Level 4; cross-campus with optional university filter for Level 5 overseers). Returns paginated compact summaries, statusBreakdown counts, totalMatching, and nextOffset; call get_mcp_proposal(proposalId) for full PLX/question payloads.',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'rejected']).optional(),
        university: z
          .string()
          .optional()
          .describe('Level 5 only: filter proposals by university/campus code (e.g. futo, unilag).'),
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
        targetDocId: z.string().optional().describe('Filter by target noteId or sheetId.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size (default 25, max 100).'),
        offset: z.number().int().min(0).optional().describe('Pagination offset (default 0).'),
        includeFullContent: z
          .boolean()
          .optional()
          .describe('Include full PLX/JSON payloads inline (default false; keep false when listing large queues and use get_mcp_proposal per item).'),
      },
    },
    async (args) => {
      if (!ctx.isOverseer && args.university && normalizeCampus(args.university) !== ctx.scopedCampus) {
        return errorResult(
          `Campus scope violation: Your Level 4 token is restricted to "${ctx.scopedCampus.toUpperCase()}".`
        );
      }
      return auditAndRun(
        'list_mcp_proposals',
        `status=${args.status || 'all'} campus=${args.university || (ctx.isOverseer ? 'ALL' : ctx.scopedCampus)} offset=${args.offset || 0}`,
        async () => {
          const result = await store.listScopedProposalsPaginated(ctx, {
            status: args.status,
            university: args.university,
            courseId: args.courseId,
            actionType: args.actionType,
            targetDocId: args.targetDocId,
            limit: args.limit,
            offset: args.offset,
          });
          return {
            scope: result.scope,
            totalMatching: result.totalMatching,
            returnedCount: result.returnedCount,
            offset: result.offset,
            limit: result.limit,
            hasMore: result.hasMore,
            nextOffset: result.nextOffset,
            statusBreakdown: result.statusBreakdown,
            proposals: args.includeFullContent
              ? result.proposals
              : result.proposals.map(summarizeProposalForList),
          };
        }
      );
    }
  );

  server.registerTool(
    'get_mcp_proposal',
    {
      title: 'Get Full MCP Proposal Details',
      description:
        'Fetch the complete staged proposal payload (including canonical PLX markup for notes, staged questions list, verificationReport errors/warnings, diffSummary, and revisionCount) so you can inspect errors and patch it in-place with update_pending_proposal or remove it with delete_staged_proposal.',
      inputSchema: {
        proposalId: z.string().min(1).describe('Staged proposal document ID.'),
      },
    },
    async (args) =>
      auditAndRun('get_mcp_proposal', `proposalId=${args.proposalId}`, async () => {
        const proposal = await store.getScopedProposalOrThrow(ctx, args.proposalId);
        const notePlx =
          proposal.targetCollection === 'notes'
            ? proposal.diffSummary?.plxPreview ||
              (typeof proposal.proposedPayload?.content === 'string'
                ? parseStoredNoteContent(proposal.proposedPayload.content).plxMarkup
                : '')
            : undefined;
        return {
          ...proposal,
          ...(notePlx !== undefined ? { proposedPlx: notePlx } : {}),
        };
      })
  );

  // =========================================================================
  // 2. STAGED PROPOSAL TOOLS (NO DIRECT LIVE WRITES, NO COURSE CREATION)
  // =========================================================================

  server.registerTool(
    'propose_note_create',
    {
      title: 'Propose New Note (Staged)',
      description:
        'Stage a new note for an EXISTING course inside your campus scope. Validates PLX v4.0 and KaTeX before staging (every math expression listed in `colearn://math-expressions`—including functions like $f(x,y)$, points $(x_0,y_0)$, limits, derivatives, and Unicode symbols—must be wrapped in `$...$` or `<MATH>`). If a pending create_note proposal already exists for the same course & title (or proposalId is passed), it updates that pending proposal in-place instead of creating duplicates.',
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
        proposalId: z
          .string()
          .optional()
          .describe('Optional pending proposal ID to update in-place.'),
        createNew: z
          .boolean()
          .optional()
          .describe('Set true only to force a separate new proposal instead of revising a matching pending one.'),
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
        const now = new Date().toISOString();
        const baseHash = computeContentHash(`new:${course.id}:${args.title}`);

        let existingPending: McpProposal | null = null;
        if (args.proposalId) {
          const byId = await store.getScopedProposalOrThrow(ctx, args.proposalId);
          if (byId.status !== 'pending') {
            throw new Error(`Proposal "${byId.id}" is already "${byId.status}" and cannot be edited.`);
          }
          if (byId.actionType !== 'create_note' || byId.courseId !== course.id) {
            throw new Error(`Proposal "${byId.id}" is not a pending create_note for course ${course.code}.`);
          }
          existingPending = byId;
        } else if (!args.createNew) {
          existingPending = await store.findPendingProposalForTarget(ctx, {
            actionType: 'create_note',
            courseId: course.id,
            title: args.title,
          });
        }

        const proposedPayload = {
          courseId: course.id,
          title: args.title.trim(),
          type: args.type,
          content: compiled.blocksJson,
          ...(args.videoUrl ? { videoUrl: args.videoUrl.trim() } : {}),
          At: effectiveAt,
        };
        const diffSummary = {
          summaryText: `New ${args.type} note "${args.title.trim()}" (${compiled.blocks.length} blocks) for ${course.code}.`,
          blocksAdded: compiled.blocks.length,
          blocksRemoved: 0,
          blocksModified: 0,
          plxPreview: compiled.plxMarkup,
        };
        const verificationReport: McpVerificationSummary = {
          valid: compiled.verification.valid,
          errorCount: compiled.verification.errors.length,
          warningCount: compiled.verification.warnings.length,
          totalBlocks: compiled.verification.summary.totalBlocks,
          mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
          mathErrors: compiled.verification.summary.mathErrors,
          questionsCount: compiled.verification.summary.questionsCount,
          issues: compiled.verification.issues.slice(0, 40),
        };

        if (existingPending) {
          const nextRevision = (existingPending.revisionCount || 0) + 1;
          const serverIntegrity = signProposalIntegrity({
            actionType: existingPending.actionType,
            targetCollection: existingPending.targetCollection,
            courseId: existingPending.courseId,
            At: existingPending.At,
            baseHash,
            createdByTokenId: existingPending.createdByTokenId,
            createdAt: existingPending.createdAt,
          });

          await store.updatePendingStagingProposal(
            ctx,
            existingPending.id,
            {
              rationale: args.rationale.trim(),
              baseHash,
              proposedPayload,
              diffSummary,
              verificationReport,
              serverIntegrity,
              updatedAt: now,
              revisionCount: nextRevision,
            },
            existingPending
          );

          await store.appendAuditLog({
            eventType: 'proposal_updated',
            tokenId: ctx.tokenId,
            adminUid: ctx.adminUid,
            At: effectiveAt,
            toolName: 'propose_note_create',
            targetSummary: `${existingPending.id} (rev ${nextRevision}) -> revised new note "${args.title.trim()}" (${course.code})`,
            status: 'ok',
            createdAt: now,
          });

          return {
            staged: true,
            updatedExistingProposal: true,
            status: 'pending',
            proposalId: existingPending.id,
            revisionCount: nextRevision,
            courseCode: course.code,
            At: effectiveAt,
            blockCount: compiled.blocks.length,
            warningsCount: compiled.verification.warnings.length,
            message:
              'Updated existing pending create_note proposal in-place. An admin must manually approve it in Admin Panel -> MCP Crosscheck.',
          };
        }

        const serverIntegrity = signProposalIntegrity({
          actionType: 'create_note',
          targetCollection: 'notes',
          courseId: course.id,
          At: effectiveAt,
          baseHash,
          createdByTokenId: ctx.tokenId,
          createdAt: now,
        });

        const proposalId = await store.createStagingProposal(ctx, {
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
          proposedPayload,
          beforeSnapshot: null,
          diffSummary,
          verificationReport,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt: now,
          revisionCount: 0,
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
          createdAt: now,
        });

        return {
          staged: true,
          updatedExistingProposal: false,
          status: 'pending',
          proposalId,
          revisionCount: 0,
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
        'Stage a fix or update to an existing note inside your campus scope. Validates PLX v4.0 + KaTeX (every expression class in `colearn://math-expressions`—including $f(x,y)$, $(x_0,y_0)$, limits, derivatives, sets, Unicode symbols—must be wrapped in `$...$` or `<MATH>`), verifies campus isolation and optimistic baseHash, and automatically updates any existing pending proposal for this noteId in-place (unless createNew=true).',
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
        proposalId: z
          .string()
          .optional()
          .describe('Optional pending proposal ID to revise in-place.'),
        createNew: z
          .boolean()
          .optional()
          .describe('Set true only to force a separate new pending proposal even if one already exists for this note.'),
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

        let existingPending: McpProposal | null = null;
        if (args.proposalId) {
          const byId = await store.getScopedProposalOrThrow(ctx, args.proposalId);
          if (byId.status !== 'pending') {
            throw new Error(`Proposal "${byId.id}" is already "${byId.status}" and cannot be edited.`);
          }
          if (byId.actionType !== 'update_note' || byId.targetDocId !== note.id) {
            throw new Error(`Proposal "${byId.id}" does not target note "${note.id}".`);
          }
          existingPending = byId;
        } else if (!args.createNew) {
          existingPending = await store.findPendingProposalForTarget(ctx, {
            actionType: 'update_note',
            courseId: note.courseId,
            targetDocId: note.id,
          });
        }

        const beforeParsed = parseStoredNoteContent(note.content);
        const deltaBlocks = compiled.blocks.length - beforeParsed.blocks.length;
        const now = new Date().toISOString();

        const proposedPayload = {
          courseId: note.courseId,
          title: nextTitle,
          type: nextType,
          content: compiled.blocksJson,
          ...(args.videoUrl !== undefined
            ? args.videoUrl.trim()
              ? { videoUrl: args.videoUrl.trim() }
              : {}
            : note.videoUrl
              ? { videoUrl: note.videoUrl }
              : {}),
          At: effectiveCampus,
        };
        const beforeSnapshot = {
          title: note.title,
          type: note.type,
          blockCount: beforeParsed.blocks.length,
          plx: beforeParsed.plxMarkup,
        };
        const diffSummary = {
          summaryText: `Update note "${note.title}" (${beforeParsed.blocks.length} -> ${compiled.blocks.length} blocks).`,
          blocksAdded: Math.max(deltaBlocks, 0),
          blocksRemoved: Math.max(-deltaBlocks, 0),
          blocksModified: compiled.blocks.length,
          plxPreview: compiled.plxMarkup,
          beforePlxPreview: beforeParsed.plxMarkup,
        };
        const verificationReport: McpVerificationSummary = {
          valid: compiled.verification.valid,
          errorCount: compiled.verification.errors.length,
          warningCount: compiled.verification.warnings.length,
          totalBlocks: compiled.verification.summary.totalBlocks,
          mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
          mathErrors: compiled.verification.summary.mathErrors,
          questionsCount: compiled.verification.summary.questionsCount,
          issues: compiled.verification.issues.slice(0, 40),
        };

        if (existingPending) {
          const nextRevision = (existingPending.revisionCount || 0) + 1;
          const serverIntegrity = signProposalIntegrity({
            actionType: existingPending.actionType,
            targetCollection: existingPending.targetCollection,
            courseId: existingPending.courseId,
            At: existingPending.At,
            baseHash: currentHash,
            createdByTokenId: existingPending.createdByTokenId,
            createdAt: existingPending.createdAt,
          });

          await store.updatePendingStagingProposal(
            ctx,
            existingPending.id,
            {
              rationale: args.rationale.trim(),
              baseHash: currentHash,
              proposedPayload,
              beforeSnapshot,
              diffSummary,
              verificationReport,
              serverIntegrity,
              updatedAt: now,
              revisionCount: nextRevision,
            },
            existingPending
          );

          await store.appendAuditLog({
            eventType: 'proposal_updated',
            tokenId: ctx.tokenId,
            adminUid: ctx.adminUid,
            At: effectiveCampus,
            toolName: 'propose_note_fix',
            targetSummary: `${existingPending.id} (rev ${nextRevision}) -> revised note ${note.id} ("${note.title}")`,
            status: 'ok',
            createdAt: now,
          });

          return {
            staged: true,
            updatedExistingProposal: true,
            status: 'pending',
            proposalId: existingPending.id,
            revisionCount: nextRevision,
            noteId: note.id,
            courseCode: course?.code || 'UNKNOWN',
            At: effectiveCampus,
            baseHash: currentHash,
            warningsCount: compiled.verification.warnings.length,
            message:
              'Updated existing pending note fix proposal in-place. An admin must manually inspect and approve it in the Admin Panel.',
          };
        }

        const serverIntegrity = signProposalIntegrity({
          actionType: 'update_note',
          targetCollection: 'notes',
          courseId: note.courseId,
          At: effectiveCampus,
          baseHash: currentHash,
          createdByTokenId: ctx.tokenId,
          createdAt: now,
        });

        const proposalId = await store.createStagingProposal(ctx, {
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
          proposedPayload,
          beforeSnapshot,
          diffSummary,
          verificationReport,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt: now,
          revisionCount: 0,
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
          createdAt: now,
        });

        return {
          staged: true,
          updatedExistingProposal: false,
          status: 'pending',
          proposalId,
          revisionCount: 0,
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
        'Stage a new past-question sheet with verified questions for an EXISTING course inside your campus scope. Automatically updates any matching pending create_question_sheet proposal in-place (unless createNew=true) instead of creating duplicate staged requests.',
      inputSchema: {
        courseId: z.string().min(1).describe('Existing Firestore course ID.'),
        semester: z.enum(['1st', '2nd']).describe('Semester for this question sheet.'),
        academicLevel: z.string().min(2).max(16).describe('Academic level (e.g. 100, 200).'),
        year: z.string().min(4).max(24).describe('Exam session/year label (e.g. 2023/2024).'),
        isAvailable: z.boolean().optional().describe('Whether sheet should be active upon approval (default true).'),
        questions: z.array(QuestionInputSchema).min(1).max(150),
        rationale: z.string().min(5).max(1000).describe('Reason/source summary for this sheet.'),
        proposalId: z.string().optional().describe('Optional pending proposal ID to revise in-place.'),
        createNew: z.boolean().optional().describe('Set true only to force a separate new proposal.'),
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
        const now = new Date().toISOString();
        const baseHash = computeContentHash(`new_sheet:${course.id}:${args.year}:${args.semester}`);

        let existingPending: McpProposal | null = null;
        if (args.proposalId) {
          const byId = await store.getScopedProposalOrThrow(ctx, args.proposalId);
          if (byId.status !== 'pending') {
            throw new Error(`Proposal "${byId.id}" is already "${byId.status}" and cannot be edited.`);
          }
          if (byId.actionType !== 'create_question_sheet' || byId.courseId !== course.id) {
            throw new Error(`Proposal "${byId.id}" is not a pending create_question_sheet for course ${course.code}.`);
          }
          existingPending = byId;
        } else if (!args.createNew) {
          existingPending = await store.findPendingProposalForTarget(ctx, {
            actionType: 'create_question_sheet',
            courseId: course.id,
            year: args.year,
            semester: args.semester,
            academicLevel: args.academicLevel,
          });
        }

        const normalizedQuestions = args.questions.map((q, idx) => ({
          id: `q_mcp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          courseId: course.id,
          text: q.text.trim(),
          correctAnswer: q.correctAnswer.trim(),
          incorrectAnswers: q.incorrectAnswers.map((a) => a.trim()),
          explanation: (q.explanation || '').trim(),
          order: idx + 1,
          createdAt: now,
        }));

        const proposedPayload = {
          courseId: course.id,
          semester: args.semester,
          academicLevel: args.academicLevel.trim(),
          year: args.year.trim(),
          isAvailable: args.isAvailable ?? true,
          At: effectiveAt,
          questions: normalizedQuestions,
        };
        const diffSummary = {
          summaryText: `New ${args.year.trim()} (${args.semester} sem) past question sheet with ${normalizedQuestions.length} question(s) for ${course.code}.`,
          questionsAffected: normalizedQuestions.length,
        };

        if (existingPending) {
          const nextRevision = (existingPending.revisionCount || 0) + 1;
          const serverIntegrity = signProposalIntegrity({
            actionType: existingPending.actionType,
            targetCollection: existingPending.targetCollection,
            courseId: existingPending.courseId,
            At: existingPending.At,
            baseHash,
            createdByTokenId: existingPending.createdByTokenId,
            createdAt: existingPending.createdAt,
          });

          await store.updatePendingStagingProposal(
            ctx,
            existingPending.id,
            {
              rationale: args.rationale.trim(),
              baseHash,
              proposedPayload,
              diffSummary,
              verificationReport: verification,
              serverIntegrity,
              updatedAt: now,
              revisionCount: nextRevision,
            },
            existingPending
          );

          await store.appendAuditLog({
            eventType: 'proposal_updated',
            tokenId: ctx.tokenId,
            adminUid: ctx.adminUid,
            At: effectiveAt,
            toolName: 'propose_question_sheet_create',
            targetSummary: `${existingPending.id} (rev ${nextRevision}) -> revised sheet ${course.code} (${args.year})`,
            status: 'ok',
            createdAt: now,
          });

          return {
            staged: true,
            updatedExistingProposal: true,
            status: 'pending',
            proposalId: existingPending.id,
            revisionCount: nextRevision,
            courseCode: course.code,
            At: effectiveAt,
            questionsCount: normalizedQuestions.length,
            warningsCount: verification.warningCount,
            message:
              'Updated existing pending question sheet proposal in-place. An admin must manually approve it in Admin Panel -> MCP Crosscheck.',
          };
        }

        const serverIntegrity = signProposalIntegrity({
          actionType: 'create_question_sheet',
          targetCollection: 'questionSheets',
          courseId: course.id,
          At: effectiveAt,
          baseHash,
          createdByTokenId: ctx.tokenId,
          createdAt: now,
        });

        const proposalId = await store.createStagingProposal(ctx, {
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
          proposedPayload,
          beforeSnapshot: null,
          diffSummary,
          verificationReport: verification,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt: now,
          revisionCount: 0,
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
          createdAt: now,
        });

        return {
          staged: true,
          updatedExistingProposal: false,
          status: 'pending',
          proposalId,
          revisionCount: 0,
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
        'Stage targeted fixes to existing questions or append new questions to an existing question sheet inside your campus scope. If a matching pending proposal already exists for this sheetId & mode (or proposalId is passed), it updates/merges into that pending proposal in-place instead of creating duplicates.',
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
        proposalId: z.string().optional().describe('Optional pending proposal ID to revise in-place.'),
        replaceExisting: z
          .boolean()
          .optional()
          .describe('When updating an existing pending update_questions proposal, replace its staged question patches instead of merging by questionId (default false).'),
        createNew: z.boolean().optional().describe('Set true only to force a separate new proposal.'),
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

        const actionType = args.mode === 'add_questions' ? 'add_questions' : 'update_questions';
        let existingPending: McpProposal | null = null;
        if (args.proposalId) {
          const byId = await store.getScopedProposalOrThrow(ctx, args.proposalId);
          if (byId.status !== 'pending') {
            throw new Error(`Proposal "${byId.id}" is already "${byId.status}" and cannot be edited.`);
          }
          if (byId.actionType !== actionType || byId.targetDocId !== sheet.id) {
            throw new Error(`Proposal "${byId.id}" is not a pending ${actionType} for sheet "${sheet.id}".`);
          }
          existingPending = byId;
        } else if (!args.createNew) {
          existingPending = await store.findPendingProposalForTarget(ctx, {
            actionType,
            courseId: sheet.courseId,
            targetDocId: sheet.id,
          });
        }

        const now = new Date().toISOString();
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
              createdAt: now,
            };
          });
          changedItems = added;
          nextQuestions = [...existingQuestions, ...added];
        } else {
          const patchById = new Map<string, Partial<Question>>();
          if (existingPending && !args.replaceExisting) {
            const prevChanged: Question[] = Array.isArray(existingPending.proposedPayload?.changedQuestions)
              ? existingPending.proposedPayload.changedQuestions
              : [];
            for (const prevQ of prevChanged) {
              if (prevQ.id) {
                patchById.set(prevQ.id, prevQ);
              }
            }
          }

          for (const item of args.questions) {
            if (!item.questionId) {
              throw new Error('Every item in update_questions mode requires questionId.');
            }
            const prior = patchById.get(item.questionId) || {};
            patchById.set(item.questionId, {
              ...prior,
              ...(item.text !== undefined ? { text: item.text.trim() } : {}),
              ...(item.correctAnswer !== undefined ? { correctAnswer: item.correctAnswer.trim() } : {}),
              ...(item.incorrectAnswers !== undefined
                ? { incorrectAnswers: item.incorrectAnswers.map((a) => a.trim()) }
                : {}),
              ...(item.explanation !== undefined ? { explanation: item.explanation.trim() } : {}),
            });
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

        const proposedPayload = {
          sheetId: sheet.id,
          courseId: sheet.courseId,
          year: sheet.year,
          semester: sheet.semester,
          mode: args.mode,
          changedQuestions: changedItems,
          fullQuestionsList: nextQuestions,
        };
        const beforeSnapshot = {
          questionsCount: existingQuestions.length,
          beforeQuestions: beforeItems,
        };
        const diffSummary = {
          summaryText:
            args.mode === 'add_questions'
              ? `Add ${changedItems.length} question(s) to ${course?.code || sheet.courseId} (${sheet.year}).`
              : `Update ${changedItems.length} question(s) in ${course?.code || sheet.courseId} (${sheet.year}).`,
          questionsAffected: changedItems.length,
        };

        if (existingPending) {
          const nextRevision = (existingPending.revisionCount || 0) + 1;
          const serverIntegrity = signProposalIntegrity({
            actionType: existingPending.actionType,
            targetCollection: existingPending.targetCollection,
            courseId: existingPending.courseId,
            At: existingPending.At,
            baseHash: currentHash,
            createdByTokenId: existingPending.createdByTokenId,
            createdAt: existingPending.createdAt,
          });

          await store.updatePendingStagingProposal(
            ctx,
            existingPending.id,
            {
              rationale: args.rationale.trim(),
              baseHash: currentHash,
              proposedPayload,
              beforeSnapshot,
              diffSummary,
              verificationReport: verification,
              serverIntegrity,
              updatedAt: now,
              revisionCount: nextRevision,
            },
            existingPending
          );

          await store.appendAuditLog({
            eventType: 'proposal_updated',
            tokenId: ctx.tokenId,
            adminUid: ctx.adminUid,
            At: effectiveCampus,
            toolName: 'propose_questions_update_or_add',
            targetSummary: `${existingPending.id} (rev ${nextRevision}) -> ${actionType} on sheet ${sheet.id} (${changedItems.length} items)`,
            status: 'ok',
            createdAt: now,
          });

          return {
            staged: true,
            updatedExistingProposal: true,
            status: 'pending',
            proposalId: existingPending.id,
            revisionCount: nextRevision,
            sheetId: sheet.id,
            courseCode: course?.code || 'UNKNOWN',
            At: effectiveCampus,
            questionsAffected: changedItems.length,
            warningsCount: verification.warningCount,
            message:
              'Updated existing pending question proposal in-place. An admin must manually approve it in Admin Panel -> MCP Crosscheck.',
          };
        }

        const serverIntegrity = signProposalIntegrity({
          actionType,
          targetCollection: 'questionSheets',
          courseId: sheet.courseId,
          At: effectiveCampus,
          baseHash: currentHash,
          createdByTokenId: ctx.tokenId,
          createdAt: now,
        });

        const proposalId = await store.createStagingProposal(ctx, {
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
          proposedPayload,
          beforeSnapshot,
          diffSummary,
          verificationReport: verification,
          createdByTokenId: ctx.tokenId,
          createdByTokenLabel: ctx.tokenLabel,
          createdByAdminUid: ctx.adminUid,
          createdByAdminName: ctx.adminUsername,
          createdByAdminLevel: ctx.adminLevel,
          createdAt: now,
          revisionCount: 0,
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
          createdAt: now,
        });

        return {
          staged: true,
          updatedExistingProposal: false,
          status: 'pending',
          proposalId,
          revisionCount: 0,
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

  server.registerTool(
    'update_pending_proposal',
    {
      title: 'Update Pending Staged Proposal In-Place',
      description:
        'Modify an existing pending staged proposal directly (for either notes or question sheets) instead of creating a duplicate proposal. Use get_mcp_proposal first if you want to inspect the current staged payload/errors.',
      inputSchema: {
        proposalId: z.string().min(1).describe('ID of the pending staged proposal to revise.'),
        rationale: z.string().min(5).max(1000).optional().describe('Updated rationale (defaults to existing).'),
        // Note proposal fields
        title: z.string().min(2).max(200).optional().describe('For note proposals: updated title.'),
        type: z.enum(['lecture', 'past_question', 'cbt']).optional().describe('For note proposals: updated note category.'),
        content: z
          .string()
          .min(10)
          .optional()
          .describe('For note proposals: complete revised PLX v4.0 markup (<PLX>...</PLX>) or NoteBlock[] JSON.'),
        videoUrl: z.string().optional().describe('For note proposals: updated video URL (empty string clears it).'),
        // Question proposal fields
        semester: z.enum(['1st', '2nd']).optional().describe('For create_question_sheet proposals: updated semester.'),
        academicLevel: z.string().min(2).max(16).optional().describe('For create_question_sheet proposals: updated level.'),
        year: z.string().min(4).max(24).optional().describe('For create_question_sheet proposals: updated exam year.'),
        isAvailable: z.boolean().optional().describe('For create_question_sheet proposals: updated availability.'),
        questionMutationMode: z
          .enum(['patch_or_add', 'replace', 'remove'])
          .optional()
          .describe(
            'How to apply `questions`: patch_or_add (default: matches by questionId or 1-based order to patch fields, or appends new questions), replace (replaces staged questions list), or remove (deletes matching questionId/order).'
          ),
        questions: z
          .array(
            z.object({
              questionId: z.string().optional().describe('Question ID to update/remove.'),
              order: z.number().int().min(1).optional().describe('1-based order fallback to match a staged question.'),
              text: z.string().optional(),
              correctAnswer: z.string().optional(),
              incorrectAnswers: z.array(z.string()).optional(),
              explanation: z.string().optional(),
            })
          )
          .max(150)
          .optional()
          .describe('Question revisions, additions, or removals for question sheet proposals.'),
      },
    },
    async (args) =>
      auditAndRun('update_pending_proposal', `proposalId=${args.proposalId}`, async () => {
        const existing = await store.getScopedProposalOrThrow(ctx, args.proposalId);
        if (existing.status !== 'pending') {
          throw new Error(
            `Proposal "${existing.id}" has status "${existing.status}" and can no longer be modified.`
          );
        }

        const now = new Date().toISOString();
        const nextRevision = (existing.revisionCount || 0) + 1;
        const nextRationale = (args.rationale || existing.rationale || 'Revised pending proposal').trim();

        if (existing.targetCollection === 'notes') {
          const prevPayload = existing.proposedPayload || {};
          const nextType = args.type || (prevPayload.type as 'lecture' | 'past_question' | 'cbt') || 'lecture';
          const nextTitle = (args.title || prevPayload.title || '').trim();
          const rawNextContent =
            args.content !== undefined
              ? args.content
              : typeof prevPayload.content === 'string'
                ? prevPayload.content
                : '';

          if (!nextTitle || !rawNextContent) {
            throw new Error('Note proposal cannot have empty title or content.');
          }

          const compiled = compileNoteInputToBlocks(rawNextContent, nextType);
          if (!compiled.verification.valid) {
            throw new Error(
              `Revised note failed PLX/KaTeX verification with ${compiled.verification.errors.length} error(s):\n` +
                compiled.verification.errors
                  .slice(0, 10)
                  .map((e) => `[Line ${e.line}] ${e.code}: ${e.message}`)
                  .join('\n')
            );
          }

          let nextBaseHash = existing.baseHash;
          let nextBeforeSnapshot = existing.beforeSnapshot ?? null;
          let diffSummary: McpProposal['diffSummary'];

          if (existing.actionType === 'update_note' && existing.targetDocId) {
            const { note, effectiveCampus } = await store.getScopedNoteOrThrow(ctx, existing.targetDocId);
            nextBaseHash = computeContentHash(note.content);
            const beforeParsed = parseStoredNoteContent(note.content);
            const deltaBlocks = compiled.blocks.length - beforeParsed.blocks.length;
            nextBeforeSnapshot = {
              title: note.title,
              type: note.type,
              blockCount: beforeParsed.blocks.length,
              plx: beforeParsed.plxMarkup,
            };
            diffSummary = {
              summaryText: `Update note "${note.title}" (${beforeParsed.blocks.length} -> ${compiled.blocks.length} blocks, Rev ${nextRevision}).`,
              blocksAdded: Math.max(deltaBlocks, 0),
              blocksRemoved: Math.max(-deltaBlocks, 0),
              blocksModified: compiled.blocks.length,
              plxPreview: compiled.plxMarkup,
              beforePlxPreview: beforeParsed.plxMarkup,
            };

            const nextVideoUrl =
              args.videoUrl !== undefined ? args.videoUrl.trim() : prevPayload.videoUrl;
            const proposedPayload = {
              courseId: existing.courseId,
              title: nextTitle,
              type: nextType,
              content: compiled.blocksJson,
              ...(nextVideoUrl ? { videoUrl: nextVideoUrl } : {}),
              At: effectiveCampus,
            };
            const verificationReport: McpVerificationSummary = {
              valid: compiled.verification.valid,
              errorCount: compiled.verification.errors.length,
              warningCount: compiled.verification.warnings.length,
              totalBlocks: compiled.verification.summary.totalBlocks,
              mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
              mathErrors: compiled.verification.summary.mathErrors,
              questionsCount: compiled.verification.summary.questionsCount,
              issues: compiled.verification.issues.slice(0, 40),
            };
            const serverIntegrity = signProposalIntegrity({
              actionType: existing.actionType,
              targetCollection: existing.targetCollection,
              courseId: existing.courseId,
              At: existing.At,
              baseHash: nextBaseHash,
              createdByTokenId: existing.createdByTokenId,
              createdAt: existing.createdAt,
            });

            await store.updatePendingStagingProposal(
              ctx,
              existing.id,
              {
                rationale: nextRationale,
                baseHash: nextBaseHash,
                proposedPayload,
                beforeSnapshot: nextBeforeSnapshot,
                diffSummary,
                verificationReport,
                serverIntegrity,
                updatedAt: now,
                revisionCount: nextRevision,
              },
              existing
            );

            await store.appendAuditLog({
              eventType: 'proposal_updated',
              tokenId: ctx.tokenId,
              adminUid: ctx.adminUid,
              At: existing.At,
              toolName: 'update_pending_proposal',
              targetSummary: `${existing.id} (rev ${nextRevision}) -> update_note "${nextTitle}"`,
              status: 'ok',
              createdAt: now,
            });

            return {
              updated: true,
              status: 'pending',
              proposalId: existing.id,
              revisionCount: nextRevision,
              actionType: existing.actionType,
              courseCode: existing.courseCode,
              blockCount: compiled.blocks.length,
              warningsCount: compiled.verification.warnings.length,
              message: `Pending proposal ${existing.id} updated (Rev ${nextRevision}).`,
            };
          } else {
            nextBaseHash = computeContentHash(`new:${existing.courseId}:${nextTitle}`);
            diffSummary = {
              summaryText: `New ${nextType} note "${nextTitle}" (${compiled.blocks.length} blocks, Rev ${nextRevision}) for ${existing.courseCode}.`,
              blocksAdded: compiled.blocks.length,
              blocksRemoved: 0,
              blocksModified: 0,
              plxPreview: compiled.plxMarkup,
            };
            const nextVideoUrl =
              args.videoUrl !== undefined ? args.videoUrl.trim() : prevPayload.videoUrl;
            const proposedPayload = {
              courseId: existing.courseId,
              title: nextTitle,
              type: nextType,
              content: compiled.blocksJson,
              ...(nextVideoUrl ? { videoUrl: nextVideoUrl } : {}),
              At: existing.At,
            };
            const verificationReport: McpVerificationSummary = {
              valid: compiled.verification.valid,
              errorCount: compiled.verification.errors.length,
              warningCount: compiled.verification.warnings.length,
              totalBlocks: compiled.verification.summary.totalBlocks,
              mathExpressionsChecked: compiled.verification.summary.mathExpressionsChecked,
              mathErrors: compiled.verification.summary.mathErrors,
              questionsCount: compiled.verification.summary.questionsCount,
              issues: compiled.verification.issues.slice(0, 40),
            };
            const serverIntegrity = signProposalIntegrity({
              actionType: existing.actionType,
              targetCollection: existing.targetCollection,
              courseId: existing.courseId,
              At: existing.At,
              baseHash: nextBaseHash,
              createdByTokenId: existing.createdByTokenId,
              createdAt: existing.createdAt,
            });

            await store.updatePendingStagingProposal(
              ctx,
              existing.id,
              {
                rationale: nextRationale,
                baseHash: nextBaseHash,
                proposedPayload,
                diffSummary,
                verificationReport,
                serverIntegrity,
                updatedAt: now,
                revisionCount: nextRevision,
              },
              existing
            );

            await store.appendAuditLog({
              eventType: 'proposal_updated',
              tokenId: ctx.tokenId,
              adminUid: ctx.adminUid,
              At: existing.At,
              toolName: 'update_pending_proposal',
              targetSummary: `${existing.id} (rev ${nextRevision}) -> create_note "${nextTitle}"`,
              status: 'ok',
              createdAt: now,
            });

            return {
              updated: true,
              status: 'pending',
              proposalId: existing.id,
              revisionCount: nextRevision,
              actionType: existing.actionType,
              courseCode: existing.courseCode,
              blockCount: compiled.blocks.length,
              warningsCount: compiled.verification.warnings.length,
              message: `Pending proposal ${existing.id} updated (Rev ${nextRevision}).`,
            };
          }
        }

        // QUESTION SHEET PROPOSALS
        const prevPayload = existing.proposedPayload || {};
        const mutationMode = args.questionMutationMode || 'patch_or_add';
        const inputQs = args.questions;

        const mutateQuestionsList = (currentList: Question[], sheetIdForNew: string): Question[] => {
          if (!inputQs) return currentList;
          if (mutationMode === 'replace') {
            if (inputQs.length === 0) {
              throw new Error('Cannot replace staged questions with an empty array.');
            }
            return inputQs.map((q, idx) => {
              if (!q.text || !q.correctAnswer || !Array.isArray(q.incorrectAnswers) || q.incorrectAnswers.length === 0) {
                throw new Error(
                  `Question at index ${idx} in replace mode requires text, correctAnswer, and at least 1 incorrectAnswer.`
                );
              }
              return {
                id: q.questionId || `q_mcp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
                sheetId: sheetIdForNew,
                courseId: existing.courseId,
                text: q.text.trim(),
                correctAnswer: q.correctAnswer.trim(),
                incorrectAnswers: q.incorrectAnswers.map((a) => a.trim()),
                explanation: (q.explanation || '').trim(),
                order: q.order || idx + 1,
                authorId: ctx.adminUid,
                createdAt: now,
              };
            });
          }

          if (mutationMode === 'remove') {
            const removeIds = new Set(inputQs.map((q) => q.questionId).filter(Boolean) as string[]);
            const removeOrders = new Set(inputQs.map((q) => q.order).filter((o): o is number => typeof o === 'number'));
            if (removeIds.size === 0 && removeOrders.size === 0) {
              throw new Error('In remove mode, provide questionId or order on items to remove.');
            }
            const remaining = currentList.filter(
              (q) => !(q.id && removeIds.has(q.id)) && !(q.order && removeOrders.has(q.order))
            );
            if (remaining.length === 0) {
              throw new Error('Cannot remove all questions from a pending proposal.');
            }
            return remaining;
          }

          // patch_or_add
          const updated = [...currentList];
          for (const patch of inputQs) {
            const matchIdx = updated.findIndex(
              (q) =>
                (patch.questionId && q.id === patch.questionId) ||
                (typeof patch.order === 'number' && q.order === patch.order)
            );
            if (matchIdx >= 0) {
              const target = updated[matchIdx];
              updated[matchIdx] = {
                ...target,
                text: patch.text !== undefined ? patch.text.trim() : target.text,
                correctAnswer:
                  patch.correctAnswer !== undefined ? patch.correctAnswer.trim() : target.correctAnswer,
                incorrectAnswers:
                  patch.incorrectAnswers !== undefined
                    ? patch.incorrectAnswers.map((a) => a.trim())
                    : target.incorrectAnswers,
                explanation:
                  patch.explanation !== undefined ? patch.explanation.trim() : target.explanation || '',
              };
            } else {
              if (
                !patch.text ||
                !patch.correctAnswer ||
                !Array.isArray(patch.incorrectAnswers) ||
                patch.incorrectAnswers.length === 0
              ) {
                throw new Error(
                  patch.questionId
                    ? `Question "${patch.questionId}" was not found in pending proposal "${existing.id}". Provide full fields to add it.`
                    : 'New question in patch_or_add mode requires text, correctAnswer, and at least 1 incorrectAnswer.'
                );
              }
              const nextOrder =
                patch.order || updated.reduce((max, item) => Math.max(max, item.order || 0), 0) + 1;
              updated.push({
                id: patch.questionId || `q_mcp_${Date.now()}_${nextOrder}_${Math.random().toString(36).slice(2, 7)}`,
                sheetId: sheetIdForNew,
                courseId: existing.courseId,
                text: patch.text.trim(),
                correctAnswer: patch.correctAnswer.trim(),
                incorrectAnswers: patch.incorrectAnswers.map((a) => a.trim()),
                explanation: (patch.explanation || '').trim(),
                order: nextOrder,
                authorId: ctx.adminUid,
                createdAt: now,
              });
            }
          }
          return updated;
        };

        if (existing.actionType === 'create_question_sheet') {
          const currentQs: Question[] = Array.isArray(prevPayload.questions) ? prevPayload.questions : [];
          const nextQuestions = mutateQuestionsList(currentQs, '').map((q, idx) => ({
            ...q,
            order: q.order || idx + 1,
          }));
          const verification = buildQuestionVerificationReport(nextQuestions);
          if (!verification.valid) {
            throw new Error(
              `Revised questions failed verification with ${verification.errorCount} error(s):\n` +
                verification.issues
                  .filter((i) => i.severity === 'error')
                  .slice(0, 10)
                  .map((i) => i.message)
                  .join('\n')
            );
          }

          const nextSemester = args.semester || prevPayload.semester || '1st';
          const nextLevel = (args.academicLevel || prevPayload.academicLevel || '100').trim();
          const nextYear = (args.year || prevPayload.year || String(new Date().getFullYear())).trim();
          const nextAvailable = args.isAvailable ?? prevPayload.isAvailable ?? true;
          const nextBaseHash = computeContentHash(`new_sheet:${existing.courseId}:${nextYear}:${nextSemester}`);

          const proposedPayload = {
            courseId: existing.courseId,
            semester: nextSemester,
            academicLevel: nextLevel,
            year: nextYear,
            isAvailable: nextAvailable,
            At: existing.At,
            questions: nextQuestions,
          };
          const diffSummary = {
            summaryText: `New ${nextYear} (${nextSemester} sem) past question sheet with ${nextQuestions.length} question(s) for ${existing.courseCode} (Rev ${nextRevision}).`,
            questionsAffected: nextQuestions.length,
          };
          const serverIntegrity = signProposalIntegrity({
            actionType: existing.actionType,
            targetCollection: existing.targetCollection,
            courseId: existing.courseId,
            At: existing.At,
            baseHash: nextBaseHash,
            createdByTokenId: existing.createdByTokenId,
            createdAt: existing.createdAt,
          });

          await store.updatePendingStagingProposal(
            ctx,
            existing.id,
            {
              rationale: nextRationale,
              baseHash: nextBaseHash,
              proposedPayload,
              diffSummary,
              verificationReport: verification,
              serverIntegrity,
              updatedAt: now,
              revisionCount: nextRevision,
            },
            existing
          );

          await store.appendAuditLog({
            eventType: 'proposal_updated',
            tokenId: ctx.tokenId,
            adminUid: ctx.adminUid,
            At: existing.At,
            toolName: 'update_pending_proposal',
            targetSummary: `${existing.id} (rev ${nextRevision}) -> create_question_sheet (${nextQuestions.length} questions)`,
            status: 'ok',
            createdAt: now,
          });

          return {
            updated: true,
            status: 'pending',
            proposalId: existing.id,
            revisionCount: nextRevision,
            actionType: existing.actionType,
            courseCode: existing.courseCode,
            questionsCount: nextQuestions.length,
            warningsCount: verification.warningCount,
            message: `Pending proposal ${existing.id} updated (Rev ${nextRevision}).`,
          };
        }

        // add_questions or update_questions on an existing sheet
        if (!existing.targetDocId) {
          throw new Error(`Proposal "${existing.id}" is missing targetDocId for question sheet.`);
        }
        const { sheet, questions: liveQuestions, course } = await store.getScopedSheetOrThrow(
          ctx,
          existing.targetDocId
        );
        const currentChanged: Question[] = Array.isArray(prevPayload.changedQuestions)
          ? prevPayload.changedQuestions
          : [];
        const nextChanged = mutateQuestionsList(currentChanged, sheet.id);

        let fullQuestionsList: Question[] = [];
        const beforeItems: Question[] = [];
        if (existing.actionType === 'add_questions') {
          let nextOrder = liveQuestions.length + 1;
          const normalizedAdded = nextChanged.map((q) => ({
            ...q,
            sheetId: sheet.id,
            courseId: sheet.courseId,
            order: q.order || nextOrder++,
          }));
          fullQuestionsList = [...liveQuestions, ...normalizedAdded];
        } else {
          const patchById = new Map<string, Question>();
          for (const cq of nextChanged) {
            if (!cq.id) {
              throw new Error('Every changed question in an update_questions proposal must have a valid question id.');
            }
            patchById.set(cq.id, cq);
          }
          const foundIds = new Set<string>();
          fullQuestionsList = liveQuestions.map((lq) => {
            const patch = patchById.get(lq.id);
            if (!patch) return lq;
            foundIds.add(lq.id);
            beforeItems.push(lq);
            return {
              ...lq,
              text: patch.text,
              correctAnswer: patch.correctAnswer,
              incorrectAnswers: patch.incorrectAnswers,
              explanation: patch.explanation || '',
            };
          });
          for (const reqId of patchById.keys()) {
            if (!foundIds.has(reqId)) {
              throw new Error(`Question ID "${reqId}" was not found in live sheet "${sheet.id}".`);
            }
          }
        }

        const verification = buildQuestionVerificationReport(nextChanged);
        if (!verification.valid) {
          throw new Error(
            `Revised questions failed verification with ${verification.errorCount} error(s):\n` +
              verification.issues
                .filter((i) => i.severity === 'error')
                .slice(0, 10)
                .map((i) => i.message)
                .join('\n')
          );
        }

        const currentHash = computeContentHash(liveQuestions);
        const proposedPayload = {
          sheetId: sheet.id,
          courseId: sheet.courseId,
          year: sheet.year,
          semester: sheet.semester,
          mode: existing.actionType,
          changedQuestions: nextChanged,
          fullQuestionsList,
        };
        const beforeSnapshot = {
          questionsCount: liveQuestions.length,
          beforeQuestions: beforeItems,
        };
        const diffSummary = {
          summaryText:
            existing.actionType === 'add_questions'
              ? `Add ${nextChanged.length} question(s) to ${course?.code || sheet.courseId} (${sheet.year}, Rev ${nextRevision}).`
              : `Update ${nextChanged.length} question(s) in ${course?.code || sheet.courseId} (${sheet.year}, Rev ${nextRevision}).`,
          questionsAffected: nextChanged.length,
        };
        const serverIntegrity = signProposalIntegrity({
          actionType: existing.actionType,
          targetCollection: existing.targetCollection,
          courseId: existing.courseId,
          At: existing.At,
          baseHash: currentHash,
          createdByTokenId: existing.createdByTokenId,
          createdAt: existing.createdAt,
        });

        await store.updatePendingStagingProposal(
          ctx,
          existing.id,
          {
            rationale: nextRationale,
            baseHash: currentHash,
            proposedPayload,
            beforeSnapshot,
            diffSummary,
            verificationReport: verification,
            serverIntegrity,
            updatedAt: now,
            revisionCount: nextRevision,
          },
          existing
        );

        await store.appendAuditLog({
          eventType: 'proposal_updated',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: existing.At,
          toolName: 'update_pending_proposal',
          targetSummary: `${existing.id} (rev ${nextRevision}) -> ${existing.actionType} on sheet ${sheet.id} (${nextChanged.length} items)`,
          status: 'ok',
          createdAt: now,
        });

        return {
          updated: true,
          status: 'pending',
          proposalId: existing.id,
          revisionCount: nextRevision,
          actionType: existing.actionType,
          sheetId: sheet.id,
          courseCode: existing.courseCode,
          questionsAffected: nextChanged.length,
          warningsCount: verification.warningCount,
          message: `Pending proposal ${existing.id} updated (Rev ${nextRevision}).`,
        };
      })
  );

  server.registerTool(
    'delete_staged_proposal',
    {
      title: 'Delete Pending Staged Proposal',
      description:
        'Permanently delete a pending staged proposal from the review queue within your authorized campus scope. Only proposals with status="pending" can be deleted; approved and rejected proposals remain immutable.',
      inputSchema: {
        proposalId: z.string().min(1).describe('ID of the pending staged proposal to delete.'),
        reason: z
          .string()
          .max(500)
          .optional()
          .describe('Optional explanation recorded in the audit log for deleting this staged proposal.'),
      },
    },
    async (args) =>
      auditAndRun('delete_staged_proposal', `proposalId=${args.proposalId}`, async () => {
        const cleanId = String(args.proposalId || '').trim();
        if (!cleanId) {
          throw new Error('proposalId is required.');
        }

        let existing: McpProposal | null = null;
        try {
          existing = await store.getScopedProposalOrThrow(ctx, cleanId);
        } catch (lookupErr: any) {
          if (String(lookupErr?.message || '').toLowerCase().includes('campus scope violation')) {
            throw lookupErr;
          }
        }

        if (existing && existing.status !== 'pending') {
          throw new Error(
            `Cannot delete proposal "${existing.id}" because its status is "${existing.status}". Only pending staged proposals can be deleted.`
          );
        }

        try {
          await store.deletePendingStagingProposal(ctx, cleanId);
        } catch (delErr: any) {
          const msg = String(delErr?.message || delErr || '');
          if (msg.includes('No document to update') || msg.includes('not-found')) {
            throw new Error(`Staged proposal "${cleanId}" was not found.`);
          }
          if (msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('insufficient')) {
            throw new Error(
              `Cannot delete proposal "${cleanId}": it either does not exist, is no longer pending (already approved or rejected), or is outside your "${ctx.scopedCampus.toUpperCase()}" campus scope.`
            );
          }
          throw delErr;
        }

        const now = new Date().toISOString();
        const reasonSuffix = args.reason?.trim() ? `: ${args.reason.trim()}` : '';
        await store.appendAuditLog({
          eventType: 'proposal_deleted',
          tokenId: ctx.tokenId,
          adminUid: ctx.adminUid,
          At: existing?.At || ctx.scopedCampus,
          toolName: 'delete_staged_proposal',
          targetSummary: existing
            ? `Deleted pending ${existing.actionType} proposal ${existing.id} (${existing.courseCode})${reasonSuffix}`
            : `Deleted pending proposal ${cleanId}${reasonSuffix}`,
          status: 'ok',
          createdAt: now,
        });

        return {
          deleted: true,
          proposalId: cleanId,
          ...(existing
            ? {
                actionType: existing.actionType,
                courseCode: existing.courseCode,
                At: existing.At,
              }
            : { At: ctx.scopedCampus }),
          message: `Pending staged proposal ${cleanId} has been deleted from the staging queue.`,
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
    'math-expressions',
    'colearn://math-expressions',
    {
      title: 'CoLearn Rendered Mathematical Expressions Catalog',
      description:
        'Complete list of all mathematical & scientific expression categories CoLearn renders via KaTeX so models never leave f(x,y), (x0,y0), limits, derivatives, or Unicode symbols unwrapped.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: COLEARN_MATH_SPEC_PROMPT_SUMMARY,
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
              '1. Read `colearn://scope`, `colearn://plx-standard`, and `colearn://math-expressions` so you respect campus scope, PLX v4.0 rules, and wrap EVERY mathematical expression category (functions like `$f(x,y)$`, coordinates `$(x_0, y_0)$`, limits `$\\lim_{(x,y) \\to (x_0, y_0)}$`, derivatives, subscripts, sets, Unicode symbols) in `$...$` or `<MATH>` (no `\\ce{}`, CSV `<TABLE>`).',
              '2. Call `list_mcp_proposals` with `courseId` and `status: "pending"` to see if any pending proposals already exist.',
              '3. Run `audit_plx_and_latex` with `courseId`, `includeAutoHealPreview: true`, and `onlyWithIssues: false`.',
              '4. Run `crosscheck_questions_against_notes` for the same `courseId`.',
              '5. Inspect affected notes via `get_course_bundle` so you preserve `baseHash`.',
              '6. If a pending proposal already exists for a note, revise it in-place with `update_pending_proposal` (or `get_mcp_proposal` first) rather than creating duplicate proposals; otherwise call `propose_note_fix` (passing `expectedBaseHash` and clear `rationale`). Do NOT attempt to create courses.',
              '7. Summarize all staged/updated proposal IDs so the admin can approve them in the Admin Panel.',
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
              '1. Call `list_mcp_proposals` with `courseId` and `status: "pending"` so you reuse/update any existing pending proposals via `update_pending_proposal` instead of writing duplicate changes.',
              '2. Call `crosscheck_questions_against_notes` for this courseId.',
              '3. If any existing questions have LaTeX errors, missing explanations, or duplicate/missing distractors, stage or update fixes with `propose_questions_update_or_add` (`mode: "update_questions"`) or `update_pending_proposal`.',
              '4. For major lecture note sections with zero question coverage, stage or revise well-explained MCQs (`correctAnswer` + 3 plausible `incorrectAnswers` + KaTeX-valid `explanation`) via `propose_questions_update_or_add` (`mode: "add_questions"`) or `propose_question_sheet_create`.',
              '5. Provide a concise report of findings and pending proposal IDs for Admin Panel verification.',
            ].join('\n'),
          },
        },
      ],
    })
  );

  return server;
}
