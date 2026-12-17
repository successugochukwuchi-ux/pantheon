import React, { useEffect, useMemo, useState } from 'react';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clipboard,
  Code2,
  Copy,
  Eye,
  FileDiff,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Wand2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import {
  bootstrapAdminResources,
  fetchProxiedDoc,
  fetchProxiedResource,
  notifyProxiedMutation,
  ProxyBackendUnavailableError,
  setProxyPreferredBaseUrl,
  subscribeProxiedResource,
  subscribeProxyStatus,
  type ProxyMetricsSnapshot,
} from '../lib/adminProxyClient';
import { getBackendCandidates, RENDER_BACKEND_URL } from '../lib/backendConfig';
import { sha256 } from '../lib/crypto';
import { computeContentHash, parseStoredNoteContent } from '../lib/plxSerializer';
import { MathMarkdown } from './MathMarkdown';
import {
  AdminMcpNoteHealerTab,
  type HermesHealApiResponse,
} from './mcp/AdminMcpNoteHealerTab';
import { AdminMcpOAuthCard, type McpReadStats } from './mcp/AdminMcpOAuthCard';
import {
  auditBlocksForMathAndArtifacts,
  useDomMathHealthCheck,
  VisualMathVerifyPanel,
} from './mcp/NoteMathAuditClient';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Textarea } from './ui/textarea';
import type {
  Course,
  McpAuditLog,
  McpProposal,
  McpProposalActionType,
  McpTokenRecord,
  Note,
  NoteBlock,
  Question,
  QuestionSheet,
} from '../types';

interface AdminMcpPanelProps {
  courses: Course[];
  notes: Note[];
  questionSheets: QuestionSheet[];
  updateStatCount: (field: string, amount: number) => Promise<void>;
  triggerAcademicUpdateStamp: () => Promise<void>;
  triggerRefresh: () => void;
}

const ACTION_LABELS: Record<McpProposalActionType, string> = {
  create_note: 'Create Note',
  update_note: 'Update / Fix Note',
  create_question_sheet: 'Create Past Question Sheet',
  update_questions: 'Update Questions',
  add_questions: 'Add Questions to Sheet',
};

function renderNoteBlockPreview(block: NoteBlock, index: number) {
  if (block.type === 'h1') {
    return (
      <h1
        key={block.id || index}
        className="text-xl font-bold text-foreground border-b pb-1.5 mt-4 first:mt-0"
      >
        <MathMarkdown content={block.content} />
      </h1>
    );
  }
  if (block.type === 'h2') {
    return (
      <h2 key={block.id || index} className="text-lg font-semibold text-foreground mt-3">
        <MathMarkdown content={block.content} />
      </h2>
    );
  }
  if (block.type === 'math') {
    const clean = block.content.trim().replace(/^\$\$|\$\$$/g, '');
    return (
      <div key={block.id || index} className="my-2 p-3 rounded-lg bg-muted/40 border overflow-x-auto">
        <MathMarkdown content={`$$\n${clean}\n$$`} />
      </div>
    );
  }
  if (block.type === 'diagram') {
    return (
      <div
        key={block.id || index}
        className="my-2 p-3 rounded-lg bg-slate-950 text-slate-100 font-mono text-xs overflow-x-auto border border-slate-800"
      >
        <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1">
          Diagram Spec
        </div>
        <pre className="whitespace-pre-wrap">{block.content}</pre>
      </div>
    );
  }
  if (block.type === 'table') {
    let rows: string[][] | null = null;
    try {
      const parsed = JSON.parse(block.content);
      if (Array.isArray(parsed)) rows = parsed;
    } catch {}
    if (rows && rows.length > 0) {
      return (
        <div key={block.id || index} className="overflow-x-auto my-2 border rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-muted/60">
              <tr>
                {rows[0].map((cell, ci) => (
                  <th key={ci} className="p-2 border-b border-r last:border-r-0 font-semibold">
                    <MathMarkdown content={String(cell)} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(1).map((row, ri) => (
                <tr key={ri} className="border-b last:border-b-0">
                  {row.map((cell, ci) => (
                    <td key={ci} className="p-2 border-r last:border-r-0">
                      <MathMarkdown content={String(cell)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    return (
      <pre key={block.id || index} className="my-2 p-3 rounded-lg bg-muted/40 border text-xs overflow-x-auto">
        {block.content}
      </pre>
    );
  }
  if (block.type === 'video') {
    return (
      <div
        key={block.id || index}
        className="my-2 p-3 rounded-lg bg-muted/50 border text-xs font-mono text-primary break-all"
      >
        Video URL: {block.content}
      </div>
    );
  }
  if (block.type === 'bullet-list') {
    const lines = block.content
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => (l.startsWith('- ') || l.startsWith('* ') ? l : `- ${l}`));
    return (
      <div key={block.id || index} className="my-1.5">
        <MathMarkdown content={lines.join('\n')} />
      </div>
    );
  }
  if (block.type === 'numbered-list') {
    const lines = block.content
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l, idx) => (/^\d+\.\s/.test(l) ? l : `${idx + 1}. ${l}`));
    return (
      <div key={block.id || index} className="my-1.5">
        <MathMarkdown content={lines.join('\n')} />
      </div>
    );
  }
  if (block.type === 'question') {
    let qObj: {
      question?: string;
      text?: string;
      correct?: string;
      correctAnswer?: string;
      incorrect?: string[];
      incorrectAnswers?: string[];
      explanation?: string;
    } | null = null;
    try {
      qObj = JSON.parse(block.content);
    } catch {}
    const stem = qObj?.question || qObj?.text || block.content;
    const correct = qObj?.correct || qObj?.correctAnswer;
    const incorrect = qObj?.incorrect || qObj?.incorrectAnswers || [];
    const explanation = qObj?.explanation;

    return (
      <div
        key={block.id || index}
        className="my-2 p-3 rounded-lg border border-primary/20 bg-primary/5 space-y-1.5 text-sm"
      >
        <div className="font-semibold">
          <MathMarkdown content={stem} />
        </div>
        {correct && (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 font-medium">
            Correct: <MathMarkdown content={correct} />
          </div>
        )}
        {incorrect.map((opt, oi) => (
          <div key={oi} className="text-xs text-muted-foreground">
            Option: <MathMarkdown content={opt} />
          </div>
        ))}
        {explanation && (
          <div className="text-xs text-muted-foreground italic border-t pt-1.5">
            Explanation: <MathMarkdown content={explanation} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div key={block.id || index} className="my-1.5 text-sm leading-relaxed">
      <MathMarkdown content={block.content} />
    </div>
  );
}

export const AdminMcpPanel: React.FC<AdminMcpPanelProps> = ({
  courses,
  notes,
  questionSheets,
  updateStatCount,
  triggerAcademicUpdateStamp,
  triggerRefresh,
}) => {
  const { user, profile } = useAuth();

  const isLevel5 =
    profile?.level === '5' ||
    String(profile?.level) === '5' ||
    profile?.email?.toLowerCase() === 'successugochukwuchi@gmail.com' ||
    user?.email?.toLowerCase() === 'successugochukwuchi@gmail.com';
  const userUni = (profile?.At || 'futo').toLowerCase().trim() || 'futo';

  const [activeTab, setActiveTab] = useState<'queue' | 'heal' | 'tokens' | 'logs'>('queue');
  const [statusFilter, setStatusFilter] = useState<'pending' | 'approved' | 'rejected' | 'all'>(
    'pending'
  );

  const [proposals, setProposals] = useState<McpProposal[]>([]);
  const [tokens, setTokens] = useState<McpTokenRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<McpAuditLog[]>([]);
  const [resolvedRenderBase, setResolvedRenderBase] = useState<string>(RENDER_BACKEND_URL);
  const [mcpEndpoint, setMcpEndpoint] = useState<string>(`${RENDER_BACKEND_URL}/mcp`);
  const [oauthUrls, setOauthUrls] = useState<
    | {
        authorizationUrl: string;
        tokenUrl: string;
        registrationUrl: string;
        protectedResourceUrl: string;
      }
    | undefined
  >(undefined);
  const [readStats, setReadStats] = useState<McpReadStats | null>(null);
  const [scopeFeedInfo, setScopeFeedInfo] = useState<{
    campusFeedHash?: string;
    campusFeedMap?: Record<string, string>;
  } | null>(null);
  const [backendTransportMode, setBackendTransportMode] = useState<
    'unknown' | 'stateless' | 'legacy'
  >('unknown');
  const [proxyMetrics, setProxyMetrics] = useState<ProxyMetricsSnapshot | null>(null);
  const [proxySseMode, setProxySseMode] = useState<string>('offline');

  // Proposal inspector state
  const [selectedProposal, setSelectedProposal] = useState<McpProposal | null>(null);
  const [loadingProposalDetail, setLoadingProposalDetail] = useState(false);
  const [targetLiveDoc, setTargetLiveDoc] = useState<{
    collection: string;
    id: string;
    data: any;
  } | null>(null);
  const [inspectorView, setInspectorView] = useState<'preview' | 'math' | 'diff' | 'diagnostics'>(
    'preview'
  );
  const [healingProposal, setHealingProposal] = useState(false);
  const [lastHealNoteSummary, setLastHealNoteSummary] = useState<string | null>(null);
  const proposalPreviewRef = React.useRef<HTMLDivElement | null>(null);
  const [reviewReason, setReviewReason] = useState('');
  const [submittingDecision, setSubmittingDecision] = useState(false);

  // Token mint state
  const [tokenLabel, setTokenLabel] = useState('');
  const [tokenExpiryDays, setTokenExpiryDays] = useState('30');
  const [mintingToken, setMintingToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState<{
    rawToken: string;
    label: string;
    campusScope: string;
  } | null>(null);
  const [configSnippetMode, setConfigSnippetMode] = useState<'http' | 'stdio-remote' | 'stdio-local'>(
    'http'
  );

  const callBackendApi = async (
    apiPath: string,
    init: RequestInit,
    customBackendBase?: string
  ) => {
    const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const baseCandidates = getBackendCandidates(cleanPath);
    const preferredBase = (customBackendBase || resolvedRenderBase || '').trim().replace(/\/+$/, '');
    const candidates = preferredBase
      ? Array.from(new Set([`${preferredBase}${cleanPath}`, ...baseCandidates]))
      : baseCandidates;

    let lastErr: any = null;
    for (const url of candidates) {
      try {
        const resp = await fetch(url, init);
        const contentType = resp.headers.get('content-type') || '';
        if (contentType.includes('text/html')) continue;
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.success) return data;
        if (resp.status === 401 || resp.status === 403 || resp.status === 400) {
          const authErr: any = new Error(data?.error || `Request rejected (${resp.status})`);
          authErr.isExplicitRejection = true;
          throw authErr;
        }
        lastErr = new Error(data?.error || `Backend responded with HTTP ${resp.status}`);
      } catch (err: any) {
        if (err?.isExplicitRejection) {
          throw err;
        }
        lastErr = err;
        if (
          err?.message?.includes('Only Level 4') ||
          err?.message?.includes('banned') ||
          err?.message?.includes('Firebase ID token')
        ) {
          throw err;
        }
      }
    }
    throw lastErr || new Error('Failed to reach MCP backend');
  };

  useEffect(() => {
    return subscribeProxyStatus(({ sseMode, metrics }) => {
      setProxySseMode(sseMode);
      if (metrics) setProxyMetrics(metrics);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let effectiveBase = RENDER_BACKEND_URL;
      if (user) {
        try {
          const bootstrapped = await bootstrapAdminResources(
            user,
            ['system:takano_pay', 'mcp_proposals', 'mcp_tokens', 'mcp_audit_logs'],
            { summaryProposals: true }
          );
          const takanoPayDoc = bootstrapped['system:takano_pay'];
          const rUrl = String(takanoPayDoc?.renderBackendUrl || '').trim().replace(/\/+$/, '');
          if (rUrl && !cancelled) {
            effectiveBase = rUrl;
            setProxyPreferredBaseUrl(rUrl);
            setResolvedRenderBase(rUrl);
            setMcpEndpoint(`${rUrl}/mcp`);
          }
        } catch {
          try {
            const snap = await getDoc(doc(db, 'system', 'takano_pay'));
            if (!cancelled && snap.exists()) {
              const rUrl = String(snap.data()?.renderBackendUrl || '').trim().replace(/\/+$/, '');
              if (rUrl) {
                effectiveBase = rUrl;
                setProxyPreferredBaseUrl(rUrl);
                setResolvedRenderBase(rUrl);
                setMcpEndpoint(`${rUrl}/mcp`);
              }
            }
          } catch {}
        }
      }

      if (!user || cancelled) return;
      try {
        const idToken = await user.getIdToken();
        const data = await callBackendApi(
          '/api/admin/mcp/status',
          { headers: { Authorization: `Bearer ${idToken}` } },
          effectiveBase
        );
        if (!cancelled && data) {
          if (data.mcpEndpoint) {
            setMcpEndpoint(data.mcpEndpoint);
          }
          if (data.oauth) {
            setOauthUrls(data.oauth);
          }
          if (data.readStats) {
            setReadStats(data.readStats);
          }
          if (data.proxyMetrics) {
            setProxyMetrics(data.proxyMetrics);
          }
          if (data.scopeFeed) {
            setScopeFeedInfo({
              campusFeedHash: data.scopeFeed.campusFeedHash,
              campusFeedMap: data.scopeFeed.campusFeedMap,
            });
          }
          setBackendTransportMode(data.transportMode === 'stateless' ? 'stateless' : 'legacy');
        }
      } catch {
        // Non-fatal on static hosts if Render backend is waking or pending CORS update
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!profile || !user) return;
    let unsubFallback: (() => void) | null = null;
    let disposed = false;

    const applyProposalList = (rawList: McpProposal[]) => {
      const list = [...rawList].sort((a, b) =>
        (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
      );
      setProposals(list);
      setSelectedProposal((prev) => {
        if (!prev) return null;
        const fresh = list.find((item) => item.id === prev.id);
        if (!fresh) return null;
        if ((fresh as any)._summaryOnly && !(prev as any)._summaryOnly) {
          if (
            fresh.updatedAt !== prev.updatedAt ||
            (fresh.revisionCount || 0) !== (prev.revisionCount || 0)
          ) {
            void fetchProxiedDoc<McpProposal>(user, 'mcp_proposals', prev.id)
              .then((full) => {
                if (!disposed && full) setSelectedProposal(full);
              })
              .catch(() => {});
          }
          return {
            ...prev,
            ...fresh,
            proposedPayload: prev.proposedPayload,
            beforeSnapshot: prev.beforeSnapshot,
            diffSummary: { ...fresh.diffSummary, ...prev.diffSummary },
          };
        }
        return fresh;
      });
    };

    const unsubProxy = subscribeProxiedResource<McpProposal[]>(
      user,
      'mcp_proposals',
      applyProposalList,
      {
        summary: true,
        onError: (err) => {
          if (disposed || unsubFallback || !(err instanceof ProxyBackendUnavailableError)) return;
          const ref = collection(db, 'mcp_proposals');
          const q = isLevel5 ? ref : query(ref, where('At', '==', userUni));
          unsubFallback = onSnapshot(
            q,
            (snap) => {
              applyProposalList(snap.docs.map((d) => ({ id: d.id, ...d.data() } as McpProposal)));
            },
            (fsErr) => handleFirestoreError(fsErr, OperationType.LIST, 'mcp_proposals')
          );
        },
      }
    );

    return () => {
      disposed = true;
      unsubProxy();
      if (unsubFallback) unsubFallback();
    };
  }, [profile, user, isLevel5, userUni]);

  useEffect(() => {
    if (!profile || !user) return;
    let unsubFallback: (() => void) | null = null;
    let disposed = false;

    const applyTokenList = (rawList: McpTokenRecord[]) => {
      const list = [...rawList].sort((a, b) =>
        (b.createdAt || '').localeCompare(a.createdAt || '')
      );
      setTokens(list);
    };

    const unsubProxy = subscribeProxiedResource<McpTokenRecord[]>(
      user,
      'mcp_tokens',
      applyTokenList,
      {
        onError: (err) => {
          if (disposed || unsubFallback || !(err instanceof ProxyBackendUnavailableError)) return;
          const ref = collection(db, 'mcp_tokens');
          const q = isLevel5 ? ref : query(ref, where('At', '==', userUni));
          unsubFallback = onSnapshot(
            q,
            (snap) => {
              applyTokenList(snap.docs.map((d) => ({ id: d.id, ...d.data() } as McpTokenRecord)));
            },
            (fsErr) => handleFirestoreError(fsErr, OperationType.LIST, 'mcp_tokens')
          );
        },
      }
    );

    return () => {
      disposed = true;
      unsubProxy();
      if (unsubFallback) unsubFallback();
    };
  }, [profile, user, isLevel5, userUni]);

  useEffect(() => {
    if (!profile || !user) return;
    let unsubFallback: (() => void) | null = null;
    let disposed = false;

    const applyAuditList = (rawList: McpAuditLog[]) => {
      const list = [...rawList]
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
        .slice(0, 100);
      setAuditLogs(list);
    };

    const unsubProxy = subscribeProxiedResource<McpAuditLog[]>(
      user,
      'mcp_audit_logs',
      applyAuditList,
      {
        onError: (err) => {
          if (disposed || unsubFallback || !(err instanceof ProxyBackendUnavailableError)) return;
          const ref = collection(db, 'mcp_audit_logs');
          const q = isLevel5 ? ref : query(ref, where('At', '==', userUni));
          unsubFallback = onSnapshot(
            q,
            (snap) => {
              applyAuditList(snap.docs.map((d) => ({ id: d.id, ...d.data() } as McpAuditLog)));
            },
            (fsErr) => handleFirestoreError(fsErr, OperationType.LIST, 'mcp_audit_logs')
          );
        },
      }
    );

    return () => {
      disposed = true;
      unsubProxy();
      if (unsubFallback) unsubFallback();
    };
  }, [profile, user, isLevel5, userUni]);

  const handleInspectProposal = async (p: McpProposal) => {
    setSelectedProposal(p);
    setInspectorView('preview');
    setLastHealNoteSummary(null);
    setReviewReason('');
    setTargetLiveDoc(null);

    if (!user) return;

    if ((p as any)._summaryOnly) {
      setLoadingProposalDetail(true);
      try {
        const full = await fetchProxiedDoc<McpProposal>(user, 'mcp_proposals', p.id);
        if (full) {
          setSelectedProposal((prev) => (prev && prev.id === p.id ? full : prev));
        }
      } catch {
        // Keep summary if fetch failed transiently
      } finally {
        setLoadingProposalDetail(false);
      }
    }

    if (p.status === 'pending' && p.targetDocId && p.targetCollection) {
      const hasInProps =
        p.targetCollection === 'notes'
          ? notes.some((n) => n.id === p.targetDocId)
          : questionSheets.some((s) => s.id === p.targetDocId);
      if (!hasInProps) {
        try {
          const liveTarget = await fetchProxiedDoc<any>(user, p.targetCollection, p.targetDocId);
          if (liveTarget) {
            setTargetLiveDoc({
              collection: p.targetCollection,
              id: p.targetDocId,
              data: liveTarget,
            });
          }
        } catch {}
      }
    }
  };

  const pendingCount = useMemo(
    () => proposals.filter((p) => p.status === 'pending').length,
    [proposals]
  );

  const activeTokensCount = useMemo(
    () =>
      tokens.filter(
        (t) => !t.isRevoked && (!t.expiresAt || new Date(t.expiresAt).getTime() > Date.now())
      ).length,
    [tokens]
  );

  const filteredProposals = useMemo(() => {
    if (statusFilter === 'all') return proposals;
    return proposals.filter((p) => p.status === statusFilter);
  }, [proposals, statusFilter]);

  const staleWarning = useMemo(() => {
    if (!selectedProposal || selectedProposal.status !== 'pending') return null;
    if (!selectedProposal.targetDocId) return null;

    if (selectedProposal.targetCollection === 'notes') {
      const liveNote =
        notes.find((n) => n.id === selectedProposal.targetDocId) ||
        (targetLiveDoc?.collection === 'notes' && targetLiveDoc.id === selectedProposal.targetDocId
          ? (targetLiveDoc.data as Note)
          : undefined);
      if (!liveNote) {
        return notes.length > 0
          ? 'Target note was not found in local cache; live hash will be checked on approval.'
          : null;
      }
      const liveHash = computeContentHash(liveNote.content || '');
      if (liveHash !== selectedProposal.baseHash) {
        return 'The live note has changed since the MCP client staged this proposal. Review the diff carefully before publishing.';
      }
    } else if (selectedProposal.targetCollection === 'questionSheets') {
      const liveSheet =
        questionSheets.find((s) => s.id === selectedProposal.targetDocId) ||
        (targetLiveDoc?.collection === 'questionSheets' &&
        targetLiveDoc.id === selectedProposal.targetDocId
          ? (targetLiveDoc.data as QuestionSheet)
          : undefined);
      if (!liveSheet) return null;
      const liveHash = computeContentHash(
        Array.isArray(liveSheet.questions) ? liveSheet.questions : []
      );
      if (liveHash !== selectedProposal.baseHash) {
        return 'The live question sheet has changed since this proposal was staged. Review carefully before publishing.';
      }
    }
    return null;
  }, [selectedProposal, notes, questionSheets, targetLiveDoc]);

  const parsedProposalBlocks = useMemo<NoteBlock[]>(() => {
    if (!selectedProposal) return [];
    const content = selectedProposal.proposedPayload?.content;
    if (typeof content !== 'string' || !content.trim()) return [];
    return parseStoredNoteContent(content).blocks;
  }, [selectedProposal]);

  const previewQuestions = useMemo<Question[]>(() => {
    if (!selectedProposal) return [];
    const payload = selectedProposal.proposedPayload || {};
    if (Array.isArray(payload.changedQuestions)) return payload.changedQuestions;
    if (Array.isArray(payload.questions)) return payload.questions;
    return [];
  }, [selectedProposal]);

  const proposalMathAudit = useMemo(() => {
    return auditBlocksForMathAndArtifacts(parsedProposalBlocks);
  }, [parsedProposalBlocks]);

  const proposalDomMathStats = useDomMathHealthCheck(
    proposalPreviewRef,
    `${selectedProposal?.id || ''}:${selectedProposal?.revisionCount || 0}:${inspectorView}`
  );

  const callHealNoteApi = async (payload: {
    title: string;
    courseCode?: string;
    courseTitle?: string;
    noteType?: string;
    content: string;
    hint?: string;
    At?: string;
  }): Promise<HermesHealApiResponse> => {
    if (!user) throw new Error('You must be signed in.');
    const idToken = await user.getIdToken();
    return callBackendApi('/api/admin/mcp/heal-note', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    });
  };

  const invalidateMcpBackendCache = async (courseId?: string) => {
    if (!user) return;
    try {
      const idToken = await user.getIdToken();
      const res = await callBackendApi('/api/admin/mcp/cache/invalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(courseId ? { courseId } : {}),
      });
      if (res?.readStats) setReadStats(res.readStats);
    } catch {}
  };

  const syncProposalToScopedFeeds = async (
    proposal: McpProposal,
    patchFields: Record<string, any>
  ) => {
    const proposalCampus = (proposal.At || userUni || 'futo').toLowerCase().trim() || 'futo';
    const candidateHashes = new Set<string>();
    const createdTok = tokens.find((t) => t.tokenId === proposal.createdByTokenId);
    if (createdTok?.tokenHash) candidateHashes.add(createdTok.tokenHash);
    const editedTok = proposal.lastEditedByTokenId
      ? tokens.find((t) => t.tokenId === proposal.lastEditedByTokenId)
      : undefined;
    if (editedTok?.tokenHash) candidateHashes.add(editedTok.tokenHash);
    if (proposal.lastEditedByTokenHash) candidateHashes.add(proposal.lastEditedByTokenHash);

    let campusFeedHash =
      scopeFeedInfo?.campusFeedMap?.[proposalCampus] ||
      (proposalCampus === userUni ? scopeFeedInfo?.campusFeedHash : undefined);

    if (!campusFeedHash) {
      try {
        const feedSnap = await getDoc(doc(db, 'mcp_scope_feeds', proposalCampus));
        if (feedSnap.exists()) {
          const fh = String(feedSnap.data()?.feedHash || '');
          if (/^[a-f0-9]{64}$/.test(fh)) campusFeedHash = fh;
        }
      } catch {}
    }

    if (campusFeedHash) {
      candidateHashes.add(campusFeedHash);
    }

    const fullMirrorDoc = JSON.parse(
      JSON.stringify({
        ...proposal,
        ...patchFields,
        id: proposal.id,
        courseId: proposal.courseId,
        At: proposalCampus,
      })
    );
    delete fullMirrorDoc.lastEditedByTokenHash;

    for (const tHash of candidateHashes) {
      try {
        await setDoc(
          doc(db, 'mcp_token_verifiers', tHash, 'staged', proposal.id),
          fullMirrorDoc,
          { merge: true }
        );
      } catch {
        // Best-effort sync; canonical state is in mcp_proposals
      }
    }
  };

  const handleHealProposalWithHermes = async () => {
    if (!selectedProposal || !user || !profile) return;
    if (selectedProposal.targetCollection !== 'notes') return;
    const rawContent = selectedProposal.proposedPayload?.content;
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
      toast.error('Proposal has no note content to heal.');
      return;
    }

    setHealingProposal(true);
    setLastHealNoteSummary(null);
    const toastId = toast.loading('Crosschecking & healing staged note with Hermes...');
    try {
      const healed = await callHealNoteApi({
        title: selectedProposal.proposedPayload?.title || 'Untitled Note',
        courseCode: selectedProposal.courseCode,
        courseTitle: selectedProposal.courseTitle,
        noteType: selectedProposal.proposedPayload?.type || 'lecture',
        content: rawContent,
        At: selectedProposal.At,
      });

      const updatedPayload = {
        ...selectedProposal.proposedPayload,
        content: healed.healedContentJson,
      };
      const updatedDiffSummary = {
        ...(selectedProposal.diffSummary || {}),
        summaryText: `Hermes Healed · ${healed.summary}`,
        plxPreview: healed.healedPlx,
      };
      const now = new Date().toISOString();
      const nextRevision = (selectedProposal.revisionCount || 0) + 1;

      if (selectedProposal.status === 'pending') {
        const patch: Record<string, any> = {
          proposedPayload: updatedPayload,
          diffSummary: updatedDiffSummary,
          verificationReport: healed.verificationReport,
          updatedAt: now,
          revisionCount: nextRevision,
          rationale: selectedProposal.rationale,
          baseHash: selectedProposal.baseHash,
          lastEditedByAdminUid: user.uid,
          lastEditedByAdminName: profile.username || user.email || user.uid,
        };
        await updateDoc(doc(db, 'mcp_proposals', selectedProposal.id), patch);
        await syncProposalToScopedFeeds(selectedProposal, patch);
        await notifyProxiedMutation(user, [
          {
            key: 'mcp_proposals',
            op: 'upsert',
            docId: selectedProposal.id,
            docData: { ...selectedProposal, ...patch },
          },
        ]);
        await invalidateMcpBackendCache(selectedProposal.courseId);
        setSelectedProposal((prev) => (prev ? { ...prev, ...patch } : null));
      }

      setLastHealNoteSummary(`${healed.summary} (${healed.provider}/${healed.model})`);
      toast.success(healed.summary, { id: toastId });
    } catch (err: any) {
      toast.error(err?.message || 'Hermes heal failed for this proposal.', { id: toastId });
    } finally {
      setHealingProposal(false);
    }
  };

  const buildClientSideScopedToken = async (label: string, expiresInDays: number) => {
    if (!user) throw new Error('You must be signed in.');
    if (!window.crypto?.getRandomValues || !window.crypto?.subtle) {
      throw new Error('Secure Web Crypto is unavailable in this browser context.');
    }

    const adminLevel: '4' | '5' = isLevel5 ? '5' : '4';
    const isAdminEligible =
      isLevel5 || String(profile?.level || '').trim() === '4';
    if (!isAdminEligible || profile?.isBanned) {
      throw new Error('Only active Level 4 or Level 5 administrators may create MCP tokens.');
    }

    const idBytes = new Uint8Array(8);
    window.crypto.getRandomValues(idBytes);
    const idHex = Array.from(idBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const tokenId = `tok_${idHex}`;

    const secretBytes = new Uint8Array(24);
    window.crypto.getRandomValues(secretBytes);
    let binary = '';
    for (let i = 0; i < secretBytes.length; i++) {
      binary += String.fromCharCode(secretBytes[i]);
    }
    const secret = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const rawToken = `clmcp_${tokenId}_${secret}`;
    const tokenHash = await sha256(rawToken);

    const safeDays = Math.min(Math.max(Math.floor(Number(expiresInDays) || 30), 1), 365);
    const now = new Date();
    const expires = new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);
    const cleanLabel = label.trim().slice(0, 80) || 'Admin MCP Client';
    const adminEmail = profile?.email || user.email || '';
    const adminUsername = profile?.username || adminEmail || user.uid;

    const tokenRecord: Omit<McpTokenRecord, 'id'> = {
      tokenId,
      tokenPrefix: `${rawToken.slice(0, 14)}...${rawToken.slice(-4)}`,
      tokenHash,
      label: cleanLabel,
      adminUid: user.uid,
      adminEmail,
      adminUsername,
      adminLevel,
      At: userUni,
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      isRevoked: false,
    };

    let campusFeedHash = scopeFeedInfo?.campusFeedHash;
    let campusFeedMap = isLevel5 ? scopeFeedInfo?.campusFeedMap : undefined;
    if (!campusFeedHash) {
      try {
        const feedSnap = await getDoc(doc(db, 'mcp_scope_feeds', userUni));
        if (feedSnap.exists()) {
          const fh = String(feedSnap.data()?.feedHash || '');
          if (/^[a-f0-9]{64}$/.test(fh)) campusFeedHash = fh;
        }
      } catch {}
    }

    const verifierRecord: Record<string, any> = {
      tokenId,
      tokenHash,
      label: cleanLabel,
      adminUid: user.uid,
      adminLevel,
      At: userUni,
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      isRevoked: false,
      ...(campusFeedHash ? { campusFeedHash } : {}),
      ...(isLevel5 && campusFeedMap ? { campusFeedMap } : {}),
    };

    return { rawToken, tokenRecord, verifierRecord };
  };

  const handleMintToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setMintingToken(true);
    try {
      const cleanLabel = tokenLabel.trim() || 'Admin MCP Client';
      const safeDays = Number(tokenExpiryDays) || 30;

      let rawToken: string;
      let tokenRecord: Omit<McpTokenRecord, 'id'>;
      let verifierRecord: Record<string, any>;
      let usedClientFallback = false;

      try {
        const idToken = await user.getIdToken();
        const data = await callBackendApi('/api/admin/mcp/tokens', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            label: cleanLabel,
            expiresInDays: safeDays,
          }),
        });
        rawToken = data.rawToken;
        tokenRecord = data.tokenRecord;
        verifierRecord = data.verifierRecord;
      } catch (backendErr: any) {
        if (backendErr?.isExplicitRejection) {
          throw backendErr;
        }
        const localMinted = await buildClientSideScopedToken(cleanLabel, safeDays);
        rawToken = localMinted.rawToken;
        tokenRecord = localMinted.tokenRecord;
        verifierRecord = localMinted.verifierRecord;
        usedClientFallback = true;
      }

      const batch = writeBatch(db);
      batch.set(doc(db, 'mcp_tokens', tokenRecord.tokenId), tokenRecord);
      batch.set(doc(db, 'mcp_token_verifiers', tokenRecord.tokenHash), verifierRecord);
      await batch.commit();

      let mintedAuditDocId = '';
      if (usedClientFallback) {
        const auditRef = await addDoc(collection(db, 'mcp_audit_logs'), {
          eventType: 'token_minted',
          tokenId: tokenRecord.tokenId,
          adminUid: user.uid,
          At: tokenRecord.At,
          targetSummary: `Minted Level ${tokenRecord.adminLevel} MCP token "${tokenRecord.label}" (${isLevel5 ? 'ALL' : tokenRecord.At})`,
          status: 'ok',
          createdAt: tokenRecord.createdAt,
        }).catch(() => null);
        mintedAuditDocId = auditRef?.id || '';
      }

      await notifyProxiedMutation(user, [
        {
          key: 'mcp_tokens',
          op: 'upsert',
          docId: tokenRecord.tokenId,
          docData: { id: tokenRecord.tokenId, ...tokenRecord },
        },
        ...(mintedAuditDocId
          ? [
              {
                key: 'mcp_audit_logs' as const,
                op: 'upsert' as const,
                docId: mintedAuditDocId,
                docData: {
                  id: mintedAuditDocId,
                  eventType: 'token_minted',
                  tokenId: tokenRecord.tokenId,
                  adminUid: user.uid,
                  At: tokenRecord.At,
                  targetSummary: `Minted Level ${tokenRecord.adminLevel} MCP token "${tokenRecord.label}" (${isLevel5 ? 'ALL' : tokenRecord.At})`,
                  status: 'ok',
                  createdAt: tokenRecord.createdAt,
                },
              },
            ]
          : []),
      ]);

      setRevealedToken({
        rawToken,
        label: tokenRecord.label,
        campusScope: isLevel5 ? 'ALL CAMPUSES (Level 5 Overseer)' : userUni.toUpperCase(),
      });
      setTokenLabel('');
      toast.success('Scoped MCP token created. Copy it now — it will not be shown again.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to mint MCP token');
    } finally {
      setMintingToken(false);
    }
  };

  const handleRevokeToken = async (tok: McpTokenRecord) => {
    if (!user) return;
    try {
      const now = new Date().toISOString();
      const batch = writeBatch(db);
      batch.update(doc(db, 'mcp_tokens', tok.tokenId), {
        isRevoked: true,
        revokedAt: now,
        revokedBy: user.uid,
      });
      if (tok.tokenHash) {
        batch.update(doc(db, 'mcp_token_verifiers', tok.tokenHash), {
          isRevoked: true,
        });
      }
      await batch.commit();

      const idToken = await user.getIdToken();
      await callBackendApi(`/api/admin/mcp/tokens/${encodeURIComponent(tok.tokenId)}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
      }).catch(() => {});

      await notifyProxiedMutation(user, [
        {
          key: 'mcp_tokens',
          op: 'upsert',
          docId: tok.tokenId,
          docData: { ...tok, isRevoked: true, revokedAt: now, revokedBy: user.uid },
        },
        { key: 'mcp_audit_logs', op: 'invalidate' },
      ]);

      toast.success(`Revoked token "${tok.label}"`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to revoke token');
    }
  };

  const handleApproveProposal = async () => {
    if (!selectedProposal || !user || !profile) return;
    if (selectedProposal.status !== 'pending') {
      toast.error('Only pending proposals can be approved.');
      return;
    }

    if (!isLevel5 && selectedProposal.At.toLowerCase() !== userUni) {
      toast.error(
        `Campus mismatch: this proposal belongs to ${selectedProposal.At.toUpperCase()}, outside your ${userUni.toUpperCase()} scope.`
      );
      return;
    }

    setSubmittingDecision(true);
    const toastId = toast.loading('Applying approved MCP proposal to live collection...');
    try {
      const now = new Date().toISOString();
      const payload = selectedProposal.proposedPayload || {};
      let appliedTargetId = selectedProposal.targetDocId || '';

      const mutationOps: Array<{
        key: any;
        op: 'upsert' | 'remove' | 'invalidate';
        docId?: string;
        docData?: Record<string, any> | null;
      }> = [];

      if (selectedProposal.actionType === 'create_note') {
        if (!payload.content || !payload.title) {
          throw new Error('Proposal is missing proposed note title or content.');
        }

        const nowMs = Date.now();
        const notePayload: Record<string, any> = {
          courseId: selectedProposal.courseId,
          title: payload.title,
          content: payload.content,
          type: payload.type || 'lecture',
          authorId: user.uid,
          At: selectedProposal.At,
          createdAt: now,
          updatedAt: now,
          updatedAtMs: nowMs,
          ...(payload.videoUrl ? { videoUrl: payload.videoUrl } : {}),
        };
        const createdRef = await addDoc(collection(db, 'notes'), notePayload);
        appliedTargetId = createdRef.id;
        mutationOps.push(
          { key: 'notes', op: 'upsert', docId: createdRef.id, docData: { id: createdRef.id, ...notePayload } },
          { key: 'system:stats', op: 'invalidate' }
        );
        await updateStatCount('totalNotes', 1);
        await triggerAcademicUpdateStamp();
      } else if (selectedProposal.actionType === 'update_note') {
        if (!payload.content || !selectedProposal.targetDocId) {
          throw new Error('Proposal is missing target note ID or updated content.');
        }
        let existingNoteData: any =
          notes.find((n) => n.id === selectedProposal.targetDocId) ||
          (targetLiveDoc?.collection === 'notes' && targetLiveDoc.id === selectedProposal.targetDocId
            ? targetLiveDoc.data
            : null);
        if (!existingNoteData) {
          try {
            existingNoteData = await fetchProxiedDoc<Note>(user, 'notes', selectedProposal.targetDocId);
          } catch {
            const liveSnap = await getDoc(doc(db, 'notes', selectedProposal.targetDocId));
            existingNoteData = liveSnap.exists() ? { id: liveSnap.id, ...liveSnap.data() } : null;
          }
        }
        if (!existingNoteData) {
          throw new Error(`Target note "${selectedProposal.targetDocId}" no longer exists.`);
        }
        const nowMs = Date.now();
        const updateFields = {
          title: payload.title || existingNoteData.title,
          type: payload.type || existingNoteData.type || 'lecture',
          content: payload.content,
          updatedAt: now,
          updatedAtMs: nowMs,
          ...(payload.videoUrl !== undefined ? { videoUrl: payload.videoUrl } : {}),
        };
        await updateDoc(doc(db, 'notes', selectedProposal.targetDocId), updateFields);
        appliedTargetId = selectedProposal.targetDocId;
        mutationOps.push({
          key: 'notes',
          op: 'upsert',
          docId: appliedTargetId,
          docData: { ...existingNoteData, ...updateFields, id: appliedTargetId },
        });
        await triggerAcademicUpdateStamp();
      } else if (selectedProposal.actionType === 'create_question_sheet') {
        const incomingQuestions: Question[] = Array.isArray(payload.questions)
          ? payload.questions
          : [];
        if (incomingQuestions.length === 0) {
          throw new Error('Proposal is missing questions for the new sheet.');
        }
        const nowMs = Date.now();
        const baseSheetPayload = {
          courseId: selectedProposal.courseId,
          semester: payload.semester || '1st',
          academicLevel: payload.academicLevel || '100',
          year: payload.year || String(new Date().getFullYear()),
          isAvailable: payload.isAvailable ?? true,
          questions: [] as Question[],
          authorId: user.uid,
          At: selectedProposal.At,
          createdAt: now,
          updatedAt: now,
          updatedAtMs: nowMs,
        };
        const sheetRef = await addDoc(collection(db, 'questionSheets'), baseSheetPayload);
        appliedTargetId = sheetRef.id;

        const finalizedQuestions: Question[] = incomingQuestions.map((q, idx) => ({
          id: q.id || `q_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          sheetId: sheetRef.id,
          courseId: selectedProposal.courseId,
          text: q.text,
          correctAnswer: q.correctAnswer,
          incorrectAnswers: q.incorrectAnswers,
          explanation: q.explanation || '',
          order: q.order || idx + 1,
          authorId: user.uid,
          createdAt: now,
        }));

        await updateDoc(doc(db, 'questionSheets', sheetRef.id), {
          questions: finalizedQuestions,
          updatedAt: now,
          updatedAtMs: nowMs,
        });

        const qBatch = writeBatch(db);
        finalizedQuestions.forEach((q) => {
          qBatch.set(doc(db, 'questions', q.id), q);
        });
        await qBatch.commit();

        mutationOps.push(
          {
            key: 'questionSheets',
            op: 'upsert',
            docId: sheetRef.id,
            docData: { id: sheetRef.id, ...baseSheetPayload, questions: finalizedQuestions },
          },
          { key: 'questions', op: 'invalidate' },
          { key: 'system:stats', op: 'invalidate' }
        );

        await updateStatCount('totalQuestionSheets', 1);
        await triggerAcademicUpdateStamp();
      } else if (
        selectedProposal.actionType === 'update_questions' ||
        selectedProposal.actionType === 'add_questions'
      ) {
        const changedQuestions: Question[] = Array.isArray(payload.changedQuestions)
          ? payload.changedQuestions
          : [];
        if (!selectedProposal.targetDocId || changedQuestions.length === 0) {
          throw new Error('Proposal is missing targetDocId or changedQuestions.');
        }
        let sheetData: QuestionSheet | null =
          questionSheets.find((s) => s.id === selectedProposal.targetDocId) ||
          (targetLiveDoc?.collection === 'questionSheets' &&
          targetLiveDoc.id === selectedProposal.targetDocId
            ? (targetLiveDoc.data as QuestionSheet)
            : null);
        if (!sheetData) {
          try {
            sheetData = await fetchProxiedDoc<QuestionSheet>(
              user,
              'questionSheets',
              selectedProposal.targetDocId
            );
          } catch {
            const sheetSnap = await getDoc(doc(db, 'questionSheets', selectedProposal.targetDocId));
            sheetData = sheetSnap.exists()
              ? ({ id: sheetSnap.id, ...sheetSnap.data() } as QuestionSheet)
              : null;
          }
        }
        if (!sheetData) {
          throw new Error(`Target question sheet "${selectedProposal.targetDocId}" no longer exists.`);
        }
        let existingQuestions: Question[] = Array.isArray(sheetData.questions)
          ? [...sheetData.questions]
          : [];
        if (existingQuestions.length === 0) {
          try {
            const proxiedQs = await fetchProxiedResource<Question[]>(user, 'questions', {
              sheetId: selectedProposal.targetDocId,
            });
            existingQuestions = [...proxiedQs].sort((a, b) => (a.order || 0) - (b.order || 0));
          } catch {
            const legacySnap = await getDocs(
              query(
                collection(db, 'questions'),
                where('sheetId', '==', selectedProposal.targetDocId)
              )
            );
            existingQuestions = legacySnap.docs
              .map((d) => ({ id: d.id, ...d.data() } as Question))
              .sort((a, b) => (a.order || 0) - (b.order || 0));
          }
        }

        const qBatch = writeBatch(db);
        let mergedQuestions: Question[] = [...existingQuestions];

        if (selectedProposal.actionType === 'update_questions') {
          const updatesById = new Map<string, Question>();
          for (const pq of changedQuestions) {
            if (pq.id) updatesById.set(pq.id, pq);
          }
          mergedQuestions = mergedQuestions.map((eq) => {
            const patch = updatesById.get(eq.id);
            if (!patch) return eq;
            const updated: Question = {
              ...eq,
              text: patch.text ?? eq.text,
              correctAnswer: patch.correctAnswer ?? eq.correctAnswer,
              incorrectAnswers: patch.incorrectAnswers ?? eq.incorrectAnswers,
              explanation: patch.explanation ?? eq.explanation ?? '',
              order: patch.order ?? eq.order,
            };
            qBatch.set(doc(db, 'questions', updated.id), updated, { merge: true });
            return updated;
          });
        } else {
          let nextOrder =
            mergedQuestions.reduce((max, q) => Math.max(max, q.order || 0), 0) + 1;
          for (const pq of changedQuestions) {
            const newQ: Question = {
              id:
                pq.id ||
                `q_${Date.now()}_${nextOrder}_${Math.random().toString(36).slice(2, 7)}`,
              sheetId: selectedProposal.targetDocId,
              courseId: selectedProposal.courseId,
              text: pq.text,
              correctAnswer: pq.correctAnswer,
              incorrectAnswers: pq.incorrectAnswers,
              explanation: pq.explanation || '',
              order: pq.order || nextOrder++,
              authorId: user.uid,
              createdAt: now,
            };
            mergedQuestions.push(newQ);
            qBatch.set(doc(db, 'questions', newQ.id), newQ);
          }
        }

        const nowMs = Date.now();
        mergedQuestions.sort((a, b) => (a.order || 0) - (b.order || 0));
        qBatch.update(doc(db, 'questionSheets', selectedProposal.targetDocId), {
          questions: mergedQuestions,
          updatedAt: now,
          updatedAtMs: nowMs,
        });
        await qBatch.commit();

        appliedTargetId = selectedProposal.targetDocId;
        mutationOps.push(
          {
            key: 'questionSheets',
            op: 'upsert',
            docId: appliedTargetId,
            docData: { ...sheetData, id: appliedTargetId, questions: mergedQuestions, updatedAt: now, updatedAtMs: nowMs },
          },
          { key: 'questions', op: 'invalidate' }
        );
        await triggerAcademicUpdateStamp();
      }

      const approvalPatch = {
        status: 'approved',
        reviewedByUid: user.uid,
        reviewedByName: profile.username || user.email || user.uid,
        reviewedAt: now,
        reviewReason: reviewReason.trim() || 'Approved after admin inspection',
        appliedTargetId,
      };
      await updateDoc(doc(db, 'mcp_proposals', selectedProposal.id), approvalPatch);
      await syncProposalToScopedFeeds(selectedProposal, approvalPatch);

      const approvalAuditEntry = {
        eventType: 'proposal_approved',
        tokenId: selectedProposal.createdByTokenId,
        adminUid: user.uid,
        At: selectedProposal.At,
        targetSummary: `Approved ${ACTION_LABELS[selectedProposal.actionType]} for ${selectedProposal.courseCode}: ${selectedProposal.diffSummary?.summaryText || selectedProposal.rationale}`,
        proposalId: selectedProposal.id,
        status: 'ok',
        createdAt: now,
      };
      const auditRef = await addDoc(collection(db, 'mcp_audit_logs'), approvalAuditEntry);

      mutationOps.push(
        {
          key: 'mcp_proposals',
          op: 'upsert',
          docId: selectedProposal.id,
          docData: { ...selectedProposal, ...approvalPatch },
        },
        {
          key: 'mcp_audit_logs',
          op: 'upsert',
          docId: auditRef.id,
          docData: { id: auditRef.id, ...approvalAuditEntry },
        }
      );

      await notifyProxiedMutation(user, mutationOps);
      await invalidateMcpBackendCache(selectedProposal.courseId);
      triggerRefresh();
      toast.success('Proposal approved and published to live collection.', { id: toastId });
      setSelectedProposal(null);
      setReviewReason('');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to apply proposal', { id: toastId });
    } finally {
      setSubmittingDecision(false);
    }
  };

  const handleRejectProposal = async () => {
    if (!selectedProposal || !user || !profile) return;
    if (selectedProposal.status !== 'pending') return;

    setSubmittingDecision(true);
    try {
      const now = new Date().toISOString();
      const rejectPatch = {
        status: 'rejected',
        reviewedByUid: user.uid,
        reviewedByName: profile.username || user.email || user.uid,
        reviewedAt: now,
        reviewReason: reviewReason.trim() || 'Rejected by administrator',
      };
      await updateDoc(doc(db, 'mcp_proposals', selectedProposal.id), rejectPatch);
      await syncProposalToScopedFeeds(selectedProposal, rejectPatch);

      const rejectAuditEntry = {
        eventType: 'proposal_rejected',
        tokenId: selectedProposal.createdByTokenId,
        adminUid: user.uid,
        At: selectedProposal.At,
        targetSummary: `Rejected ${ACTION_LABELS[selectedProposal.actionType]} for ${selectedProposal.courseCode}: ${reviewReason.trim() || selectedProposal.diffSummary?.summaryText || selectedProposal.rationale}`,
        proposalId: selectedProposal.id,
        status: 'ok',
        createdAt: now,
      };
      const auditRef = await addDoc(collection(db, 'mcp_audit_logs'), rejectAuditEntry);

      await notifyProxiedMutation(user, [
        {
          key: 'mcp_proposals',
          op: 'upsert',
          docId: selectedProposal.id,
          docData: { ...selectedProposal, ...rejectPatch },
        },
        {
          key: 'mcp_audit_logs',
          op: 'upsert',
          docId: auditRef.id,
          docData: { id: auditRef.id, ...rejectAuditEntry },
        },
      ]);
      await invalidateMcpBackendCache(selectedProposal.courseId);
      toast.info('Proposal rejected and archived.');
      setSelectedProposal(null);
      setReviewReason('');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to reject proposal');
    } finally {
      setSubmittingDecision(false);
    }
  };

  const getSnippetJson = (rawTokenValue: string) => {
    if (configSnippetMode === 'http') {
      return JSON.stringify(
        {
          mcpServers: {
            colearnAdmin: {
              type: 'http',
              url: mcpEndpoint,
              headers: {
                Authorization: `Bearer ${rawTokenValue}`,
              },
            },
          },
        },
        null,
        2
      );
    }
    if (configSnippetMode === 'stdio-remote') {
      return JSON.stringify(
        {
          mcpServers: {
            colearnAdmin: {
              command: 'npm',
              args: [
                'run',
                '--silent',
                'mcp:stdio',
                '--',
                `--url=${mcpEndpoint}`,
                `--token=${rawTokenValue}`,
              ],
              cwd: '/path/to/colearn-repo',
            },
          },
        },
        null,
        2
      );
    }
    return JSON.stringify(
      {
        mcpServers: {
          colearnAdminLocal: {
            command: 'npm',
            args: [
              'run',
              '--silent',
              'mcp:stdio',
              '--',
              '--local',
              `--token=${rawTokenValue}`,
            ],
            cwd: '/path/to/colearn-repo',
          },
        },
      },
      null,
      2
    );
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error('Copy failed');
    }
  };

  const courseLookup = useMemo(() => {
    const map = new Map<string, Course>();
    courses.forEach((c) => map.set(c.id, c));
    return map;
  }, [courses]);

  return (
    <div className="space-y-6">
      {/* Scope & Safety Summary Strip */}
      <Card>
        <CardHeader className="pb-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-xl">
                <Bot className="h-5 w-5 text-primary" />
                MCP Crosscheck & Staging Workbench
              </CardTitle>
              <CardDescription>
                External AI agents audit PLX notes, curriculum gaps, and past questions. Every
                proposed edit or creation stays staged until a Level 4/5 admin manually approves it.
              </CardDescription>
            </div>
            <div className="text-xs text-muted-foreground space-y-1 md:text-right shrink-0">
              <div className="font-semibold text-foreground">
                {isLevel5
                  ? 'Level 5 Overseer · Cross-Campus Scope'
                  : `Level 4 Admin · ${userUni.toUpperCase()} Campus Lock`}
              </div>
              <div>
                {pendingCount} pending review{pendingCount === 1 ? '' : 's'} · {activeTokensCount}{' '}
                active token{activeTokensCount === 1 ? '' : 's'}
              </div>
              <div className="font-mono text-[11px] text-primary">{mcpEndpoint}</div>
              {backendTransportMode === 'stateless' && (
                <div className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                  Stateless HTTP · Auth token only (no session ID)
                </div>
              )}
              {backendTransportMode === 'legacy' && (
                <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  Remote server running legacy session mode · Redeploy backend
                </div>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="flex flex-wrap items-center gap-2 border-t pt-4">
            <Button
              size="sm"
              variant={activeTab === 'queue' ? 'default' : 'outline'}
              onClick={() => setActiveTab('queue')}
              className="gap-1.5"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>Staging Queue ({pendingCount})</span>
            </Button>
            <Button
              size="sm"
              variant={activeTab === 'heal' ? 'default' : 'outline'}
              onClick={() => setActiveTab('heal')}
              className="gap-1.5"
            >
              <Wand2 className="h-3.5 w-3.5" />
              <span>Hermes Note Heal</span>
            </Button>
            <Button
              size="sm"
              variant={activeTab === 'tokens' ? 'default' : 'outline'}
              onClick={() => setActiveTab('tokens')}
              className="gap-1.5"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>Access Tokens &amp; OAuth</span>
            </Button>
            <Button
              size="sm"
              variant={activeTab === 'logs' ? 'default' : 'outline'}
              onClick={() => setActiveTab('logs')}
              className="gap-1.5"
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>Audit Log ({auditLogs.length})</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* TAB: HERMES NOTE CROSSCHECK & HEAL */}
      {activeTab === 'heal' && (
        <AdminMcpNoteHealerTab
          courses={courses}
          notes={notes}
          isLevel5={isLevel5}
          userUni={userUni}
          renderNoteBlockPreview={renderNoteBlockPreview}
          callHealNoteApi={callHealNoteApi}
          onAfterSaveLiveNote={async (courseId) => {
            await triggerAcademicUpdateStamp();
            await invalidateMcpBackendCache(courseId);
            triggerRefresh();
          }}
        />
      )}

      {/* TAB 1: STAGING QUEUE */}
      {activeTab === 'queue' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-1.5">
              {(['pending', 'approved', 'rejected', 'all'] as const).map((st) => (
                <Button
                  key={st}
                  size="sm"
                  variant={statusFilter === st ? 'default' : 'ghost'}
                  onClick={() => setStatusFilter(st)}
                  className="capitalize text-xs h-8"
                >
                  {st}
                </Button>
              ))}
            </div>
            <div className="text-xs text-muted-foreground">
              Course creation is disabled for MCP clients · Campus boundary enforced
            </div>
          </div>

          {filteredProposals.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center text-sm text-muted-foreground">
                No {statusFilter === 'all' ? '' : statusFilter} MCP proposals in your scope yet.
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-3">
              {filteredProposals.map((p) => {
                const course = courseLookup.get(p.courseId);
                const errCount = p.verificationReport?.errorCount || 0;
                const warnCount = p.verificationReport?.warningCount || 0;
                const summaryLine = p.diffSummary?.summaryText || p.rationale;
                return (
                  <Card key={p.id} className="hover:border-primary/40 transition-colors">
                    <CardContent className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                          <span className="font-bold text-primary">
                            {ACTION_LABELS[p.actionType]}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold text-foreground">
                            {p.courseCode || course?.code || p.courseId}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="uppercase font-medium text-muted-foreground">
                            {p.At}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              p.status === 'approved'
                                ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                : p.status === 'rejected'
                                  ? 'text-destructive font-semibold'
                                  : 'text-amber-600 dark:text-amber-400 font-semibold'
                            }
                          >
                            {p.status.toUpperCase()}
                          </span>
                        </div>
                        <div className="text-sm font-medium text-foreground truncate">
                          {summaryLine}
                        </div>
                        <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-2">
                          <span>
                            Agent: {p.lastEditedByTokenLabel || p.createdByTokenLabel || p.createdByAdminName} (L
                            {p.createdByAdminLevel})
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {p.updatedAt
                              ? `Updated ${new Date(p.updatedAt).toLocaleString()}`
                              : new Date(p.createdAt).toLocaleString()}
                          </span>
                          {(p.revisionCount || 0) > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-semibold text-primary">
                                Rev {p.revisionCount}
                              </span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span>
                            Checks: {errCount} error{errCount === 1 ? '' : 's'}, {warnCount}{' '}
                            warning{warnCount === 1 ? '' : 's'}
                          </span>
                        </div>
                      </div>
                      <div className="shrink-0 flex items-center gap-2">
                        <Button
                          size="sm"
                          variant={p.status === 'pending' ? 'default' : 'outline'}
                          onClick={() => void handleInspectProposal(p)}
                          className="gap-1.5"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>{p.status === 'pending' ? 'Inspect & Decide' : 'View'}</span>
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: ACCESS TOKENS & CLIENT SETUP */}
      {activeTab === 'tokens' && (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Mint Scoped MCP Access Token</CardTitle>
                <CardDescription>
                  Tokens inherit your exact role and university boundary (
                  {isLevel5 ? 'Level 5 Cross-Campus' : `Level 4 · ${userUni.toUpperCase()} only`}).
                </CardDescription>
              </CardHeader>
              <form onSubmit={handleMintToken}>
                <CardContent className="space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="mcp-token-label">Client Label</Label>
                    <Input
                      id="mcp-token-label"
                      placeholder="e.g., Claude Desktop — CSC Audit"
                      value={tokenLabel}
                      onChange={(e) => setTokenLabel(e.target.value)}
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="mcp-token-expiry">Token Lifetime</Label>
                    <Select value={tokenExpiryDays} onValueChange={setTokenExpiryDays}>
                      <SelectTrigger id="mcp-token-expiry">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="7">7 days</SelectItem>
                        <SelectItem value="30">30 days</SelectItem>
                        <SelectItem value="90">90 days</SelectItem>
                        <SelectItem value="365">365 days</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Button type="submit" disabled={mintingToken} className="w-full gap-2">
                    <KeyRound className="h-4 w-4" />
                    <span>{mintingToken ? 'Generating...' : 'Generate Scoped Token'}</span>
                  </Button>
                </CardContent>
              </form>
            </Card>

            {revealedToken && (
              <Card className="border-emerald-500/50 bg-emerald-500/5">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm text-emerald-700 dark:text-emerald-300 flex items-center justify-between">
                    <span>One-Time Token Secret ({revealedToken.label})</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => setRevealedToken(null)}
                    >
                      Dismiss
                    </Button>
                  </CardTitle>
                  <CardDescription>
                    Scope: {revealedToken.campusScope}. Store this securely — only a SHA-256 hash
                    is saved in Firestore.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Input
                      readOnly
                      value={revealedToken.rawToken}
                      className="font-mono text-xs bg-background"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => copyText(revealedToken.rawToken, 'MCP token')}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Claude Desktop / Cursor Config</CardTitle>
                <CardDescription>
                  Connect over remote Streamable HTTP or local Stdio bridge.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {backendTransportMode === 'legacy' && (
                  <div className="p-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>
                      Your live endpoint ({mcpEndpoint}) is still running an older build that uses
                      session IDs. Redeploy your backend with the latest code so remote HTTP clients
                      stay connected with just the Bearer token.
                    </span>
                  </div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={configSnippetMode === 'http' ? 'default' : 'outline'}
                    onClick={() => setConfigSnippetMode('http')}
                    className="text-xs h-7"
                  >
                    Remote HTTP (/mcp)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={configSnippetMode === 'stdio-remote' ? 'default' : 'outline'}
                    onClick={() => setConfigSnippetMode('stdio-remote')}
                    className="text-xs h-7"
                  >
                    Stdio → Remote Bridge
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={configSnippetMode === 'stdio-local' ? 'default' : 'outline'}
                    onClick={() => setConfigSnippetMode('stdio-local')}
                    className="text-xs h-7"
                  >
                    Local Stdio Direct
                  </Button>
                </div>
                <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 text-[11px] font-mono overflow-x-auto border border-slate-800">
                  {getSnippetJson(revealedToken?.rawToken || '<PASTE_YOUR_CLMCP_TOKEN>')}
                </pre>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full gap-1.5"
                  onClick={() =>
                    copyText(
                      getSnippetJson(revealedToken?.rawToken || '<PASTE_YOUR_CLMCP_TOKEN>'),
                      'MCP client config'
                    )
                  }
                >
                  <Clipboard className="h-3.5 w-3.5" />
                  <span>Copy JSON Snippet</span>
                </Button>
              </CardContent>
            </Card>

            <AdminMcpOAuthCard
              mcpEndpoint={mcpEndpoint}
              oauthUrls={oauthUrls}
              readStats={
                proxyMetrics
                  ? {
                      liveReads:
                        (readStats?.liveReads || 0) +
                        proxyMetrics.counters.firestoreLiveReads,
                      cacheHits:
                        (readStats?.cacheHits || 0) +
                        proxyMetrics.counters.proxyCacheHits,
                      estimatedReadsSaved:
                        (readStats?.estimatedReadsSaved || 0) +
                        proxyMetrics.counters.estimatedReadsSaved,
                    }
                  : readStats
              }
              callBackendApi={callBackendApi}
              onStatsUpdated={(stats) => setReadStats(stats)}
            />
          </div>

          {/* Issued Tokens Table */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Issued Admin MCP Tokens</CardTitle>
              <CardDescription>
                Revoking a token immediately terminates any live Streamable HTTP MCP sessions using
                it.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {tokens.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  No MCP tokens issued in this scope yet.
                </div>
              ) : (
                tokens.map((tok) => {
                  const isExpired =
                    tok.expiresAt && new Date(tok.expiresAt).getTime() <= Date.now();
                  return (
                    <div
                      key={tok.tokenId}
                      className="p-3 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 text-sm font-semibold">
                          <span className="truncate">{tok.label}</span>
                          {tok.isRevoked ? (
                            <span className="text-[11px] text-destructive font-semibold">
                              REVOKED
                            </span>
                          ) : isExpired ? (
                            <span className="text-[11px] text-amber-600 font-semibold">
                              EXPIRED
                            </span>
                          ) : (
                            <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                              ACTIVE
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground font-mono">
                          {tok.tokenPrefix}… · L{tok.adminLevel}{' '}
                          {tok.adminLevel === '5' ? 'ALL' : tok.At.toUpperCase()}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          Owner: {tok.adminUsername} · Created{' '}
                          {new Date(tok.createdAt).toLocaleDateString()}
                          {tok.expiresAt
                            ? ` · Expires ${new Date(tok.expiresAt).toLocaleDateString()}`
                            : ''}
                        </div>
                      </div>
                      {!tok.isRevoked && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-destructive hover:text-destructive shrink-0 gap-1"
                          onClick={() => handleRevokeToken(tok)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Revoke</span>
                        </Button>
                      )}
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* TAB 3: AUDIT LOG */}
      {activeTab === 'logs' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Recent MCP Operations & Reviews</CardTitle>
            <CardDescription>
              Immutable trail of token lifecycle events, automated crosschecks, staged proposals,
              and manual approval decisions.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {auditLogs.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                No MCP audit events recorded yet.
              </div>
            ) : (
              auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="p-3 rounded-lg border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 font-semibold">
                      <span className="font-mono text-primary">{log.eventType}</span>
                      <span aria-hidden="true">·</span>
                      <span className="uppercase text-muted-foreground">{log.At}</span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={
                          log.status === 'ok'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-destructive'
                        }
                      >
                        {log.status.toUpperCase()}
                      </span>
                    </div>
                    <div className="text-foreground break-words">{log.targetSummary}</div>
                  </div>
                  <div className="text-[11px] text-muted-foreground shrink-0">
                    {new Date(log.createdAt).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      )}

      {/* PROPOSAL INSPECTOR DIALOG */}
      <Dialog
        open={Boolean(selectedProposal)}
        onOpenChange={(open) => {
          if (!open && !submittingDecision) setSelectedProposal(null);
        }}
      >
        <DialogContent className="w-[96vw] max-w-[96vw] sm:max-w-[96vw] md:max-w-[96vw] lg:max-w-[96vw] xl:max-w-[95vw] h-[94vh] max-h-[94vh] flex flex-col p-5 gap-3 overflow-hidden">
          {selectedProposal && (
            <>
              <DialogHeader className="shrink-0 pr-8 gap-1">
                <DialogTitle className="flex flex-wrap items-center gap-2 text-lg">
                  <span>{ACTION_LABELS[selectedProposal.actionType]}</span>
                  <span className="text-sm font-normal text-muted-foreground">
                    · {selectedProposal.courseCode} ({selectedProposal.At.toUpperCase()})
                  </span>
                </DialogTitle>
                <DialogDescription className="text-xs sm:text-sm">
                  {selectedProposal.diffSummary?.summaryText || selectedProposal.rationale}
                </DialogDescription>
              </DialogHeader>

              {staleWarning && (
                <div className="shrink-0 px-3 py-2 rounded-lg border border-amber-500/50 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{staleWarning}</span>
                </div>
              )}

              {selectedProposal.rationale && (
                <div className="shrink-0 text-xs text-muted-foreground bg-muted/40 rounded-lg px-3 py-2 border leading-relaxed">
                  <strong className="text-foreground">Agent Rationale: </strong>
                  {selectedProposal.rationale}
                </div>
              )}

              {/* Inspector View Tabs */}
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b pb-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={inspectorView === 'preview' ? 'default' : 'ghost'}
                    onClick={() => setInspectorView('preview')}
                    className="h-8 text-xs gap-1.5"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    <span>Student Preview</span>
                  </Button>
                  {selectedProposal.targetCollection === 'notes' && (
                    <Button
                      type="button"
                      size="sm"
                      variant={inspectorView === 'math' ? 'default' : 'ghost'}
                      onClick={() => setInspectorView('math')}
                      className={`h-8 text-xs gap-1.5 ${
                        inspectorView !== 'math' && !proposalMathAudit.allRenderedOk
                          ? 'text-amber-600 dark:text-amber-400'
                          : ''
                      }`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>
                        Math Check ({proposalMathAudit.validExpressions}/
                        {proposalMathAudit.totalExpressions})
                      </span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant={inspectorView === 'diff' ? 'default' : 'ghost'}
                    onClick={() => setInspectorView('diff')}
                    className="h-8 text-xs gap-1.5"
                  >
                    <FileDiff className="h-3.5 w-3.5" />
                    <span>PLX / Diff</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={inspectorView === 'diagnostics' ? 'default' : 'ghost'}
                    onClick={() => setInspectorView('diagnostics')}
                    className={`h-8 text-xs gap-1.5 ${
                      inspectorView !== 'diagnostics' &&
                      (selectedProposal.verificationReport?.errorCount || 0) > 0
                        ? 'text-destructive hover:text-destructive'
                        : inspectorView !== 'diagnostics' &&
                            (selectedProposal.verificationReport?.warningCount || 0) > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : ''
                    }`}
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    <span>
                      Verification ({selectedProposal.verificationReport?.errorCount || 0}E /{' '}
                      {selectedProposal.verificationReport?.warningCount || 0}W)
                    </span>
                  </Button>
                  {selectedProposal.targetCollection === 'notes' &&
                    selectedProposal.status === 'pending' && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={healingProposal || submittingDecision}
                        onClick={handleHealProposalWithHermes}
                        className="h-8 text-xs gap-1.5"
                      >
                        {healingProposal ? (
                          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Wand2 className="h-3.5 w-3.5" />
                        )}
                        <span>{healingProposal ? 'Healing...' : 'Heal with Hermes'}</span>
                      </Button>
                    )}
                </div>

                <div className="text-[11px] text-muted-foreground hidden sm:block">
                  Agent:{' '}
                  <strong className="text-foreground">
                    {selectedProposal.lastEditedByTokenLabel || selectedProposal.createdByTokenLabel}
                  </strong>
                  {(selectedProposal.revisionCount || 0) > 0 ? (
                    <>
                      {' · '}
                      <strong className="text-primary">Rev {selectedProposal.revisionCount}</strong>
                    </>
                  ) : null}
                  {' · '}
                  {selectedProposal.updatedAt
                    ? `Updated ${new Date(selectedProposal.updatedAt).toLocaleString()}`
                    : new Date(selectedProposal.createdAt).toLocaleString()}
                </div>
              </div>

              {lastHealNoteSummary && (
                <div className="shrink-0 px-3 py-2 rounded-lg border border-emerald-500/40 bg-emerald-500/5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{lastHealNoteSummary}</span>
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-y-auto pr-2 space-y-4">
                {loadingProposalDetail && (
                  <div className="px-3 py-2 rounded-lg border bg-muted/40 text-xs text-muted-foreground flex items-center gap-2">
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    <span>Loading full proposal payload from Render proxy cache...</span>
                  </div>
                )}
                {inspectorView === 'preview' && (
                  <div className="space-y-4">
                    {selectedProposal.targetCollection === 'notes' && (
                      <div
                        ref={proposalPreviewRef}
                        className="p-5 sm:p-6 rounded-xl border bg-background space-y-4"
                      >
                        <div className="border-b pb-3 flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="text-xs uppercase tracking-wider text-muted-foreground">
                              {selectedProposal.proposedPayload?.type || 'lecture'} Note Preview
                            </div>
                            <div className="text-xl font-bold text-foreground mt-0.5">
                              {selectedProposal.proposedPayload?.title}
                            </div>
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            Visual KaTeX DOM: {proposalDomMathStats.katexNodes} rendered ·{' '}
                            <span
                              className={
                                proposalDomMathStats.katexErrors > 0
                                  ? 'text-destructive font-semibold'
                                  : 'text-emerald-600 dark:text-emerald-400 font-semibold'
                              }
                            >
                              {proposalDomMathStats.katexErrors} error(s)
                            </span>
                          </div>
                        </div>
                        <div className="space-y-3">
                          {parsedProposalBlocks.map((b, idx) => renderNoteBlockPreview(b, idx))}
                        </div>
                      </div>
                    )}

                    {selectedProposal.targetCollection === 'questionSheets' && (
                      <div className="space-y-4">
                        {selectedProposal.actionType === 'create_question_sheet' && (
                          <div className="p-3 rounded-lg bg-muted/40 border text-xs flex flex-wrap gap-4">
                            <span>
                              <strong>Level:</strong>{' '}
                              {selectedProposal.proposedPayload?.academicLevel}
                            </span>
                            <span>
                              <strong>Semester:</strong>{' '}
                              {selectedProposal.proposedPayload?.semester}
                            </span>
                            <span>
                              <strong>Year:</strong> {selectedProposal.proposedPayload?.year}
                            </span>
                            <span>
                              <strong>Questions:</strong> {previewQuestions.length}
                            </span>
                          </div>
                        )}
                        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                          {previewQuestions.map((q, qi) => (
                            <div key={q.id || qi} className="p-4 rounded-xl border bg-background space-y-2.5">
                              <div className="text-xs font-semibold text-muted-foreground">
                                Question {q.order || qi + 1}
                                {q.id ? ` (${q.id})` : ''}
                              </div>
                              <div className="text-sm font-medium">
                                <MathMarkdown content={q.text} />
                              </div>
                              <div className="p-2.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-800 dark:text-emerald-200">
                                <strong>Correct: </strong>
                                <MathMarkdown content={q.correctAnswer} />
                              </div>
                              <div className="space-y-1.5">
                                {(q.incorrectAnswers || []).map((inc, ii) => (
                                  <div
                                    key={ii}
                                    className="p-2 rounded bg-muted/40 border text-xs text-muted-foreground"
                                  >
                                    Distractor {ii + 1}: <MathMarkdown content={inc} />
                                  </div>
                                ))}
                              </div>
                              {q.explanation && (
                                <div className="text-xs text-muted-foreground border-t pt-2">
                                  <strong>Explanation: </strong>
                                  <MathMarkdown content={q.explanation} />
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {inspectorView === 'math' && selectedProposal.targetCollection === 'notes' && (
                  <VisualMathVerifyPanel
                    audit={proposalMathAudit}
                    domStats={proposalDomMathStats}
                  />
                )}

                {inspectorView === 'diff' && (
                  <div className="grid gap-4 lg:grid-cols-2 h-full">
                    <div className="flex flex-col space-y-1.5 min-h-[380px]">
                      <div className="text-xs font-semibold text-muted-foreground">
                        Before (Live Snapshot)
                      </div>
                      <pre className="flex-1 p-4 rounded-lg bg-muted/40 border text-xs font-mono whitespace-pre-wrap break-words min-h-[420px] max-h-[62vh] overflow-y-auto leading-relaxed">
                        {selectedProposal.diffSummary?.beforePlxPreview ||
                          selectedProposal.beforeSnapshot?.plx ||
                          (selectedProposal.beforeSnapshot?.beforeQuestions
                            ? JSON.stringify(
                                selectedProposal.beforeSnapshot.beforeQuestions,
                                null,
                                2
                              )
                            : '(New creation — no prior live content)')}
                      </pre>
                    </div>
                    <div className="flex flex-col space-y-1.5 min-h-[380px]">
                      <div className="text-xs font-semibold text-primary">
                        After (Proposed Content)
                      </div>
                      <pre className="flex-1 p-4 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 text-xs font-mono whitespace-pre-wrap break-words min-h-[420px] max-h-[62vh] overflow-y-auto leading-relaxed">
                        {selectedProposal.diffSummary?.plxPreview ||
                          JSON.stringify(
                            selectedProposal.proposedPayload?.changedQuestions ||
                              selectedProposal.proposedPayload?.questions ||
                              selectedProposal.proposedPayload,
                            null,
                            2
                          )}
                      </pre>
                    </div>
                  </div>
                )}

                {inspectorView === 'diagnostics' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
                      <div className="p-3 rounded-lg border bg-background">
                        <div className="text-muted-foreground">Errors / Warnings</div>
                        <div className="font-bold text-base mt-0.5">
                          <span className="text-destructive">
                            {selectedProposal.verificationReport?.errorCount ?? 0}E
                          </span>
                          {' / '}
                          <span className="text-amber-600 dark:text-amber-400">
                            {selectedProposal.verificationReport?.warningCount ?? 0}W
                          </span>
                        </div>
                      </div>
                      <div className="p-3 rounded-lg border bg-background">
                        <div className="text-muted-foreground">Total Blocks</div>
                        <div className="font-bold text-base mt-0.5">
                          {selectedProposal.verificationReport?.totalBlocks ?? '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg border bg-background">
                        <div className="text-muted-foreground">Math Expressions</div>
                        <div className="font-bold text-base mt-0.5">
                          {selectedProposal.verificationReport?.mathExpressionsChecked ?? '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg border bg-background">
                        <div className="text-muted-foreground">Questions</div>
                        <div className="font-bold text-base mt-0.5">
                          {selectedProposal.verificationReport?.questionsCount ??
                            previewQuestions.length}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg border bg-background">
                        <div className="text-muted-foreground">Integrity HMAC</div>
                        <div className="font-mono text-xs truncate mt-1">
                          {selectedProposal.serverIntegrity
                            ? `${selectedProposal.serverIntegrity.slice(0, 14)}…`
                            : '—'}
                        </div>
                      </div>
                    </div>

                    {selectedProposal.verificationReport?.issues?.length ? (
                      <div className="space-y-2.5">
                        {selectedProposal.verificationReport.issues.map((iss, idx) => (
                          <div
                            key={idx}
                            className={`p-3.5 rounded-lg border text-xs space-y-2 ${
                              iss.severity === 'error'
                                ? 'border-destructive/50 bg-destructive/10 text-destructive'
                                : 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="font-semibold text-sm">
                                [{iss.severity.toUpperCase()}] {iss.code} · {iss.tag || iss.category}
                              </div>
                              <div className="font-mono text-[11px] px-2 py-0.5 rounded bg-background/70 border">
                                Line {iss.line}
                              </div>
                            </div>
                            <div className="text-xs leading-relaxed">{iss.message}</div>
                            {iss.snippet && (
                              <pre className="p-2.5 rounded bg-slate-950 text-slate-100 border border-slate-800 font-mono text-[11px] whitespace-pre-wrap break-words overflow-x-auto">
                                {iss.snippet}
                              </pre>
                            )}
                            {iss.suggestion && (
                              <div className="p-2 rounded bg-background/80 border text-foreground text-xs">
                                <strong>Suggestion: </strong>
                                {iss.suggestion}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="p-4 rounded-lg border border-emerald-500/40 bg-emerald-500/5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4" />
                        <span>All PLX, KaTeX, and structural checks passed cleanly.</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {selectedProposal.status === 'pending' ? (
                <div className="shrink-0 border-t pt-3 flex flex-col lg:flex-row lg:items-end gap-3">
                  <div className="flex-1 space-y-1">
                    <Label htmlFor="mcp-review-note" className="text-xs">
                      Review Note / Rejection Reason (optional)
                    </Label>
                    <Textarea
                      id="mcp-review-note"
                      rows={1}
                      className="min-h-[40px] max-h-24 resize-y"
                      placeholder="Add optional verification note or reason if rejecting..."
                      value={reviewReason}
                      onChange={(e) => setReviewReason(e.target.value)}
                    />
                  </div>
                  <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-transparent p-0 gap-2 sm:gap-2 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={submittingDecision}
                      onClick={handleRejectProposal}
                      className="text-destructive hover:text-destructive gap-1.5"
                    >
                      <XCircle className="h-4 w-4" />
                      <span>Reject Proposal</span>
                    </Button>
                    <Button
                      type="button"
                      disabled={submittingDecision}
                      onClick={handleApproveProposal}
                      className="gap-1.5"
                    >
                      {submittingDecision ? (
                        <RefreshCw className="h-4 w-4 animate-spin" />
                      ) : (
                        <Check className="h-4 w-4" />
                      )}
                      <span>Approve & Publish Live</span>
                    </Button>
                  </DialogFooter>
                </div>
              ) : (
                <div className="shrink-0 border-t pt-3 text-xs text-muted-foreground">
                  Reviewed by <strong>{selectedProposal.reviewedByName}</strong> on{' '}
                  {selectedProposal.reviewedAt
                    ? new Date(selectedProposal.reviewedAt).toLocaleString()
                    : '—'}
                  {selectedProposal.reviewReason ? ` · "${selectedProposal.reviewReason}"` : ''}
                  {selectedProposal.appliedTargetId
                    ? ` · Live ID: ${selectedProposal.appliedTargetId}`
                    : ''}
                </div>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default AdminMcpPanel;
