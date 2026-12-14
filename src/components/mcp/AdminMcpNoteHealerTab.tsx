import React, { useMemo, useRef, useState } from 'react';
import { doc, updateDoc } from 'firebase/firestore';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Code2,
  Eye,
  FileDiff,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Wand2,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../../firebase';
import { useAuth } from '../../contexts/AuthContext';
import { fetchProxiedResource, notifyProxiedMutation } from '../../lib/adminProxyClient';
import { blocksToPlx, parseStoredNoteContent } from '../../lib/plxSerializer';
import type { Course, McpVerificationSummary, Note, NoteBlock } from '../../types';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import {
  auditBlocksForMathAndArtifacts,
  useDomMathHealthCheck,
  VisualMathVerifyPanel,
} from './NoteMathAuditClient';

export interface HermesHealApiResponse {
  success: boolean;
  changed: boolean;
  healedPlx: string;
  healedContentJson: string;
  healedBlocks: NoteBlock[];
  modelUsed: boolean;
  provider: string;
  model: string;
  summary: string;
  beforeAudit: {
    totalMathExpressions: number;
    validMathCount: number;
    brokenMathCount: number;
    unwrappedMathCount: number;
    artifactCount: number;
    allVisualClean: boolean;
    brokenExamples: Array<{ latex: string; error: string }>;
    unwrappedExamples: Array<{ snippet: string; category: string; suggestion: string }>;
    artifactExamples: string[];
  };
  afterAudit: {
    totalMathExpressions: number;
    validMathCount: number;
    brokenMathCount: number;
    unwrappedMathCount: number;
    artifactCount: number;
    allVisualClean: boolean;
    brokenExamples: Array<{ latex: string; error: string }>;
    unwrappedExamples: Array<{ snippet: string; category: string; suggestion: string }>;
    artifactExamples: string[];
  };
  verificationReport: McpVerificationSummary;
}

interface AdminMcpNoteHealerTabProps {
  courses: Course[];
  notes: Note[];
  isLevel5: boolean;
  userUni: string;
  renderNoteBlockPreview: (block: NoteBlock, index: number) => React.ReactNode;
  callHealNoteApi: (payload: {
    title: string;
    courseCode?: string;
    courseTitle?: string;
    noteType?: string;
    content: string;
    hint?: string;
    At?: string;
  }) => Promise<HermesHealApiResponse>;
  onAfterSaveLiveNote: (courseId: string) => Promise<void>;
}

export const AdminMcpNoteHealerTab: React.FC<AdminMcpNoteHealerTabProps> = ({
  courses,
  notes,
  isLevel5,
  userUni,
  renderNoteBlockPreview,
  callHealNoteApi,
  onAfterSaveLiveNote,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCourseFilter, setSelectedCourseFilter] = useState<string>('all');
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [customMode, setCustomMode] = useState(false);

  const [selectedNoteId, setSelectedNoteId] = useState<string>('');
  const [customTitle, setCustomTitle] = useState('Custom PLX / Note Draft');
  const [customCourseCode, setCustomCourseCode] = useState('MTH201');
  const [customContent, setCustomContent] = useState('');
  const [adminHint, setAdminHint] = useState('');

  const [healing, setHealing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [healResult, setHealResult] = useState<HermesHealApiResponse | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'math' | 'diff' | 'diagnostics'>('preview');

  const previewContainerRef = useRef<HTMLDivElement | null>(null);

  const { user } = useAuth();
  const [lazyNotes, setLazyNotes] = useState<Note[]>([]);
  const [loadingLazyNotes, setLoadingLazyNotes] = useState(false);

  React.useEffect(() => {
    if (notes.length > 0 || !user || lazyNotes.length > 0) return;
    let cancelled = false;
    setLoadingLazyNotes(true);
    fetchProxiedResource<Note[]>(user, 'notes')
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setLazyNotes(list);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingLazyNotes(false);
      });
    return () => {
      cancelled = true;
    };
  }, [notes.length, user]);

  const effectiveNotes = notes.length > 0 ? notes : lazyNotes;

  const scopedCourses = useMemo(() => {
    return courses
      .filter((c) => isLevel5 || (c.At || 'futo').toLowerCase().trim() === userUni)
      .sort((a, b) => (a.code || '').localeCompare(b.code || ''));
  }, [courses, isLevel5, userUni]);

  const courseById = useMemo(() => {
    const map = new Map<string, Course>();
    for (const c of scopedCourses) map.set(c.id, c);
    return map;
  }, [scopedCourses]);

  const scopedNotes = useMemo(() => {
    return effectiveNotes.filter((n) => {
      if (!isLevel5) {
        const noteAt = (n.At || courseById.get(n.courseId)?.At || 'futo').toLowerCase().trim();
        if (noteAt !== userUni) return false;
      }
      if (selectedCourseFilter !== 'all' && n.courseId !== selectedCourseFilter) return false;
      const q = searchQuery.trim().toLowerCase();
      if (q) {
        const c = courseById.get(n.courseId);
        const hay = `${n.title || ''} ${c?.code || ''} ${c?.title || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [effectiveNotes, isLevel5, userUni, selectedCourseFilter, searchQuery, courseById]);

  const auditedNotes = useMemo(() => {
    return scopedNotes.slice(0, 120).map((note) => {
      const parsed = parseStoredNoteContent(note.content || '');
      const audit = auditBlocksForMathAndArtifacts(parsed.blocks);
      return { note, audit };
    });
  }, [scopedNotes]);

  const visibleNotes = useMemo(() => {
    const list = issuesOnly
      ? auditedNotes.filter(({ audit }) => !audit.allRenderedOk)
      : auditedNotes;
    return list;
  }, [auditedNotes, issuesOnly]);

  const selectedNote = useMemo(
    () => scopedNotes.find((n) => n.id === selectedNoteId) || null,
    [scopedNotes, selectedNoteId]
  );

  const originalParsed = useMemo(() => {
    const raw = customMode ? customContent : selectedNote?.content || '';
    return parseStoredNoteContent(raw);
  }, [customMode, customContent, selectedNote]);

  const activeBlocks = useMemo<NoteBlock[]>(() => {
    if (healResult) return healResult.healedBlocks;
    return originalParsed.blocks;
  }, [healResult, originalParsed]);

  const activeMathAudit = useMemo(() => {
    return auditBlocksForMathAndArtifacts(activeBlocks);
  }, [activeBlocks]);

  const domMathStats = useDomMathHealthCheck(
    previewContainerRef,
    `${selectedNoteId}:${customMode ? 'custom' : 'live'}:${Boolean(healResult)}:${viewMode}:${activeBlocks.length}`
  );

  const handleSelectNote = (note: Note) => {
    setCustomMode(false);
    setSelectedNoteId(note.id);
    setHealResult(null);
    setViewMode('preview');
  };

  const handleRunHeal = async () => {
    const targetContent = customMode ? customContent : selectedNote?.content || '';
    if (!targetContent.trim()) {
      toast.error(customMode ? 'Paste note PLX or JSON first.' : 'Select a note to crosscheck.');
      return;
    }

    const course = selectedNote ? courseById.get(selectedNote.courseId) : undefined;
    setHealing(true);
    const toastId = toast.loading('Crosschecking math, KaTeX rendering, and readability with Hermes...');
    try {
      const res = await callHealNoteApi({
        title: customMode ? customTitle : selectedNote?.title || 'Untitled Note',
        courseCode: customMode ? customCourseCode : course?.code || '',
        courseTitle: course?.title || '',
        noteType: customMode ? 'lecture' : selectedNote?.type || 'lecture',
        content: targetContent,
        hint: adminHint.trim() || undefined,
        At: selectedNote?.At || course?.At || userUni,
      });
      setHealResult(res);
      toast.success(res.summary, { id: toastId });
    } catch (err: any) {
      toast.error(err?.message || 'Hermes note heal failed.', { id: toastId });
    } finally {
      setHealing(false);
    }
  };

  const handlePublishHealedNote = async () => {
    if (!selectedNote || !healResult) return;
    setSaving(true);
    const toastId = toast.loading('Saving healed note content live...');
    try {
      const updatedAt = new Date().toISOString();
      await updateDoc(doc(db, 'notes', selectedNote.id), {
        content: healResult.healedContentJson,
        updatedAt,
      });
      if (user) {
        await notifyProxiedMutation(user, [
          {
            key: 'notes',
            op: 'upsert',
            docId: selectedNote.id,
            docData: {
              ...selectedNote,
              content: healResult.healedContentJson,
              updatedAt,
            },
          },
        ]);
      }
      setLazyNotes((prev) =>
        prev.map((n) =>
          n.id === selectedNote.id
            ? { ...n, content: healResult.healedContentJson, updatedAt }
            : n
        )
      );
      await onAfterSaveLiveNote(selectedNote.courseId);
      toast.success(`Saved healed "${selectedNote.title}" live.`, { id: toastId });
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save healed note.', { id: toastId });
    } finally {
      setSaving(false);
    }
  };

  const originalPlxPreview = useMemo(() => {
    if (!originalParsed.blocks.length) return '';
    return originalParsed.plxMarkup || blocksToPlx(originalParsed.blocks);
  }, [originalParsed]);

  return (
    <div className="grid gap-4 lg:grid-cols-12">
      {/* LEFT RAIL: IN-MEMORY NOTE PICKER (ZERO EXTRA READS) */}
      <Card className="lg:col-span-4 flex flex-col max-h-[82vh]">
        <CardHeader className="pb-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm flex items-center gap-1.5">
              <Bot className="h-4 w-4 text-primary" />
              <span>Hermes Crosscheck &amp; Heal</span>
            </CardTitle>
            <Button
              type="button"
              size="sm"
              variant={customMode ? 'default' : 'outline'}
              className="h-7 text-[11px]"
              onClick={() => {
                setCustomMode((v) => !v);
                setHealResult(null);
              }}
            >
              {customMode ? 'Browse Notes' : 'Paste Raw'}
            </Button>
          </div>
          <CardDescription className="text-xs">
            Scans loaded notes in memory (0 extra Firestore reads). Picks up unwrapped math, broken
            LaTeX, and leaked JSON artifacts.
          </CardDescription>

          {!customMode && (
            <div className="space-y-2 pt-1">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search note title or course..."
                  className="pl-8 h-8 text-xs"
                />
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="Filter by course"
                  value={selectedCourseFilter}
                  onChange={(e) => setSelectedCourseFilter(e.target.value)}
                  className="flex-1 h-8 rounded-md border bg-background px-2 text-xs"
                >
                  <option value="all">All Scoped Courses ({scopedCourses.length})</option>
                  {scopedCourses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.title}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  size="sm"
                  variant={issuesOnly ? 'default' : 'outline'}
                  onClick={() => setIssuesOnly((v) => !v)}
                  className="h-8 text-[11px] shrink-0"
                >
                  Issues Only
                </Button>
              </div>
            </div>
          )}
        </CardHeader>

        <CardContent className="flex-1 min-h-0 overflow-y-auto space-y-2 pt-0">
          {customMode ? (
            <div className="space-y-3 text-xs">
              <div className="space-y-1">
                <Label htmlFor="heal-custom-course" className="text-xs">
                  Course Code
                </Label>
                <Input
                  id="heal-custom-course"
                  value={customCourseCode}
                  onChange={(e) => setCustomCourseCode(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="heal-custom-title" className="text-xs">
                  Note Title
                </Label>
                <Input
                  id="heal-custom-title"
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="heal-custom-content" className="text-xs">
                  Raw PLX or Note Content
                </Label>
                <Textarea
                  id="heal-custom-content"
                  value={customContent}
                  onChange={(e) => setCustomContent(e.target.value)}
                  placeholder="Paste <PLX>...</PLX>, JSON blocks, or plain markdown math..."
                  className="min-h-[260px] font-mono text-xs"
                />
              </div>
            </div>
          ) : visibleNotes.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              No matching notes in your scope.
            </div>
          ) : (
            visibleNotes.map(({ note, audit }) => {
              const course = courseById.get(note.courseId);
              const isSelected = note.id === selectedNoteId;
              const issueCount =
                audit.brokenExpressions + audit.unwrappedCount + audit.artifactCount;
              return (
                <button
                  key={note.id}
                  type="button"
                  onClick={() => handleSelectNote(note)}
                  className={`w-full text-left p-2.5 rounded-lg border transition-colors space-y-1 ${
                    isSelected
                      ? 'border-primary bg-primary/5'
                      : 'hover:border-primary/40 bg-background'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-bold text-primary">
                      {course?.code || note.courseId}
                    </span>
                    {audit.allRenderedOk ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                        <CheckCircle2 className="h-3 w-3" />
                        {audit.validExpressions} math OK
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 font-semibold">
                        <AlertTriangle className="h-3 w-3" />
                        {issueCount} issue{issueCount === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-medium text-foreground line-clamp-2">
                    {note.title}
                  </div>
                </button>
              );
            })
          )}
        </CardContent>
      </Card>

      {/* RIGHT PANE: INSPECTOR + HERMES HEALER */}
      <Card className="lg:col-span-8 flex flex-col max-h-[82vh]">
        <CardHeader className="pb-3 border-b space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">
                {customMode
                  ? customTitle || 'Custom Note Draft'
                  : selectedNote?.title || 'Select a note to crosscheck'}
              </CardTitle>
              <CardDescription className="text-xs">
                {customMode
                  ? `${customCourseCode} · Paste PLX/JSON & run Hermes`
                  : selectedNote
                    ? `${courseById.get(selectedNote.courseId)?.code || selectedNote.courseId} · ${selectedNote.type}`
                    : 'Choose any scoped note on the left or switch to Paste Raw'}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                onClick={handleRunHeal}
                disabled={healing || (!customMode && !selectedNote)}
                className="gap-1.5"
              >
                {healing ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )}
                <span>{healing ? 'Healing...' : 'Crosscheck & Heal with Hermes'}</span>
              </Button>
              {!customMode && selectedNote && healResult && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={handlePublishHealedNote}
                  disabled={saving}
                  className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? 'Saving...' : 'Publish Healed Note Live'}</span>
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
            <Input
              value={adminHint}
              onChange={(e) => setAdminHint(e.target.value)}
              placeholder="Optional guidance for Hermes (e.g., fix vector notation & multiline limits)..."
              className="h-8 text-xs flex-1"
            />
            <div className="flex items-center gap-1 shrink-0">
              <Button
                type="button"
                size="sm"
                variant={viewMode === 'preview' ? 'default' : 'ghost'}
                onClick={() => setViewMode('preview')}
                className="h-8 text-xs gap-1"
              >
                <Eye className="h-3.5 w-3.5" />
                <span>Preview</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={viewMode === 'math' ? 'default' : 'ghost'}
                onClick={() => setViewMode('math')}
                className={`h-8 text-xs gap-1 ${
                  viewMode !== 'math' && !activeMathAudit.allRenderedOk
                    ? 'text-amber-600 dark:text-amber-400'
                    : ''
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>
                  Math ({activeMathAudit.validExpressions}/{activeMathAudit.totalExpressions})
                </span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={viewMode === 'diff' ? 'default' : 'ghost'}
                onClick={() => setViewMode('diff')}
                className="h-8 text-xs gap-1"
              >
                <FileDiff className="h-3.5 w-3.5" />
                <span>PLX / Diff</span>
              </Button>
              {healResult && (
                <Button
                  type="button"
                  size="sm"
                  variant={viewMode === 'diagnostics' ? 'default' : 'ghost'}
                  onClick={() => setViewMode('diagnostics')}
                  className="h-8 text-xs gap-1"
                >
                  <Code2 className="h-3.5 w-3.5" />
                  <span>
                    {healResult.verificationReport.errorCount}E /{' '}
                    {healResult.verificationReport.warningCount}W
                  </span>
                </Button>
              )}
            </div>
          </div>

          {healResult && (
            <div
              className={`p-2.5 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                healResult.afterAudit.allVisualClean
                  ? 'border-emerald-500/40 bg-emerald-500/5 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
              }`}
            >
              <span>{healResult.summary}</span>
              <span className="font-mono text-[11px] opacity-80">
                {healResult.provider}/{healResult.model}
              </span>
            </div>
          )}
        </CardHeader>

        <CardContent className="flex-1 min-h-0 overflow-y-auto pt-4">
          {!customMode && !selectedNote ? (
            <div className="py-16 text-center text-sm text-muted-foreground">
              Select a note on the left to inspect its visual KaTeX math rendering or run Hermes
              Heal.
            </div>
          ) : viewMode === 'preview' ? (
            <div
              ref={previewContainerRef}
              className="p-4 sm:p-5 rounded-xl border bg-background space-y-3"
            >
              <div className="flex items-center justify-between border-b pb-2 text-[11px] text-muted-foreground">
                <span>
                  {healResult ? 'Healed Student Render Preview' : 'Current Student Render Preview'}
                </span>
                <span>
                  KaTeX DOM: {domMathStats.katexNodes} rendered · {domMathStats.katexErrors} error(s)
                </span>
              </div>
              {activeBlocks.length === 0 ? (
                <div className="text-xs text-muted-foreground py-6 text-center">
                  No blocks parsed yet.
                </div>
              ) : (
                activeBlocks.map((b, idx) => renderNoteBlockPreview(b, idx))
              )}
            </div>
          ) : viewMode === 'math' ? (
            <VisualMathVerifyPanel audit={activeMathAudit} domStats={domMathStats} />
          ) : viewMode === 'diff' ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-muted-foreground">Before (Original PLX)</div>
                <pre className="p-3 rounded-lg border bg-muted/40 text-xs font-mono whitespace-pre-wrap break-words max-h-[54vh] overflow-y-auto">
                  {originalPlxPreview || '(Empty)'}
                </pre>
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-primary">
                  After ({healResult ? 'Hermes Healed PLX' : 'Run Hermes to Preview'})
                </div>
                <pre className="p-3 rounded-lg border border-slate-800 bg-slate-950 text-slate-100 text-xs font-mono whitespace-pre-wrap break-words max-h-[54vh] overflow-y-auto">
                  {healResult ? healResult.healedPlx : originalPlxPreview || '(Empty)'}
                </pre>
              </div>
            </div>
          ) : (
            <div className="space-y-2 text-xs">
              {healResult?.verificationReport.issues.length ? (
                healResult.verificationReport.issues.map((issue, idx) => (
                  <div
                    key={idx}
                    className={`p-2.5 rounded-lg border ${
                      issue.severity === 'error'
                        ? 'border-destructive/40 bg-destructive/10 text-destructive'
                        : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                    }`}
                  >
                    <div className="font-semibold">
                      Line {issue.line} · {issue.code}
                    </div>
                    <div className="mt-0.5">{issue.message}</div>
                    {issue.suggestion && (
                      <div className="text-[11px] opacity-80 mt-0.5">{issue.suggestion}</div>
                    )}
                  </div>
                ))
              ) : (
                <div className="p-4 rounded-lg border border-emerald-500/40 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300">
                  Zero PLX structural or math issues reported.
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};
