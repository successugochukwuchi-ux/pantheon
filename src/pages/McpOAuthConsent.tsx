import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { doc, getDoc } from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Lock,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import { getBackendCandidates, RENDER_BACKEND_URL } from '../lib/backendConfig';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';

interface OAuthClientInfo {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  scope: string;
  createdAt?: string;
}

export default function McpOAuthConsent() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user, profile, loading } = useAuth();

  const clientId = searchParams.get('client_id') || '';
  const redirectUri = searchParams.get('redirect_uri') || '';
  const responseType = searchParams.get('response_type') || 'code';
  const codeChallenge = searchParams.get('code_challenge') || '';
  const codeChallengeMethod = searchParams.get('code_challenge_method') || 'S256';
  const scope = searchParams.get('scope') || 'mcp:read mcp:stage';
  const state = searchParams.get('state') || '';

  const [resolvedBackend, setResolvedBackend] = useState<string>(RENDER_BACKEND_URL);
  const [clientInfo, setClientInfo] = useState<OAuthClientInfo | null>(null);
  const [loadingClient, setLoadingClient] = useState(true);
  const [clientError, setClientError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [manualRedirectUrl, setManualRedirectUrl] = useState<string | null>(null);

  const isLevel5 =
    profile?.level === '5' ||
    String(profile?.level) === '5' ||
    profile?.email?.toLowerCase() === 'successugochukwuchi@gmail.com' ||
    user?.email?.toLowerCase() === 'successugochukwuchi@gmail.com';
  const isAdminEligible =
    Boolean(profile) &&
    !profile?.isBanned &&
    (isLevel5 || String(profile?.level || '').trim() === '4');
  const userUni = (profile?.At || 'futo').toLowerCase().trim() || 'futo';

  const requestValid = useMemo(() => {
    return (
      Boolean(clientId) &&
      Boolean(redirectUri) &&
      responseType === 'code' &&
      Boolean(codeChallenge) &&
      codeChallengeMethod === 'S256'
    );
  }, [clientId, redirectUri, responseType, codeChallenge, codeChallengeMethod]);

  const redirectHost = useMemo(() => {
    try {
      return new URL(redirectUri).host;
    } catch {
      return redirectUri;
    }
  }, [redirectUri]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let preferred = RENDER_BACKEND_URL;
      try {
        const snap = await getDoc(doc(db, 'system', 'takano_pay'));
        if (!cancelled && snap.exists()) {
          const rUrl = String(snap.data()?.renderBackendUrl || '').trim().replace(/\/+$/, '');
          if (rUrl) {
            preferred = rUrl;
            setResolvedBackend(rUrl);
          }
        }
      } catch {}

      if (!clientId) {
        if (!cancelled) {
          setClientError('Missing client_id parameter in OAuth request.');
          setLoadingClient(false);
        }
        return;
      }

      const apiPath = `/api/admin/mcp/oauth/client/${encodeURIComponent(clientId)}`;
      const candidates = Array.from(
        new Set([`${preferred}${apiPath}`, ...getBackendCandidates(apiPath)])
      );
      for (const url of candidates) {
        try {
          const resp = await fetch(url);
          const ct = resp.headers.get('content-type') || '';
          if (ct.includes('text/html')) continue;
          const data = await resp.json().catch(() => null);
          if (resp.ok && data?.success && data.client) {
            if (!cancelled) {
              setClientInfo(data.client);
              setClientError(null);
              setLoadingClient(false);
            }
            return;
          }
          if (resp.status === 404 || resp.status === 400) {
            if (!cancelled) {
              setClientError(data?.error || 'OAuth client is not registered.');
              setLoadingClient(false);
            }
            return;
          }
        } catch {}
      }

      if (!cancelled) {
        setClientError('Could not load OAuth client details from CoLearn MCP backend.');
        setLoadingClient(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [clientId]);

  const handleApprove = async () => {
    if (!user || !isAdminEligible || !requestValid) return;
    setSubmitting(true);
    try {
      const idToken = await user.getIdToken();
      const apiPath = '/api/admin/mcp/oauth/approve';
      const candidates = Array.from(
        new Set([`${resolvedBackend}${apiPath}`, ...getBackendCandidates(apiPath)])
      );

      let lastError = 'Failed to approve OAuth connector.';
      for (const url of candidates) {
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              clientId,
              redirectUri,
              codeChallenge,
              codeChallengeMethod,
              scope,
              state,
            }),
          });
          const ct = resp.headers.get('content-type') || '';
          if (ct.includes('text/html')) continue;
          const data = await resp.json().catch(() => null);
          if (resp.ok && data?.success && data.redirectUrl) {
            setManualRedirectUrl(data.redirectUrl);
            toast.success('Authorized! Returning to your MCP client...');
            window.location.assign(data.redirectUrl);
            return;
          }
          lastError = data?.error || `Request rejected (${resp.status})`;
          if (resp.status >= 400 && resp.status < 500) break;
        } catch (err: any) {
          lastError = err?.message || lastError;
        }
      }

      throw new Error(lastError);
    } catch (err: any) {
      toast.error(err?.message || 'OAuth authorization failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeny = () => {
    try {
      const target = new URL(redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'Administrator declined the authorization request.');
      if (state) target.searchParams.set('state', state);
      window.location.assign(target.toString());
    } catch {
      navigate('/administrator');
    }
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="w-full max-w-lg shadow-xl border-primary/20">
        <CardHeader className="space-y-2 border-b pb-4">
          <div className="flex items-center gap-2 text-primary font-semibold text-xs uppercase tracking-wider">
            <ShieldCheck className="h-4 w-4" />
            <span>CoLearn Admin MCP · OAuth 2.1</span>
          </div>
          <CardTitle className="text-xl">Authorize External MCP Connector</CardTitle>
          <CardDescription>
            Connect an AI client (such as ChatGPT Developer Connector or Claude) to stage verified
            CoLearn notes and past questions under your admin boundary.
          </CardDescription>
        </CardHeader>

        <CardContent className="pt-5 space-y-4">
          {!requestValid ? (
            <div className="p-4 rounded-lg border border-destructive/40 bg-destructive/10 text-sm text-destructive flex items-start gap-2.5">
              <XCircle className="h-5 w-5 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Invalid OAuth Request</div>
                <div className="text-xs mt-1">
                  This authorization URL is missing required OAuth 2.1 + PKCE (S256) parameters.
                </div>
              </div>
            </div>
          ) : loading || loadingClient ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              Validating client registration & admin session...
            </div>
          ) : clientError ? (
            <div className="p-4 rounded-lg border border-destructive/40 bg-destructive/10 text-sm text-destructive flex items-start gap-2.5">
              <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Unverified Client</div>
                <div className="text-xs mt-1">{clientError}</div>
              </div>
            </div>
          ) : !user ? (
            <div className="p-4 rounded-lg border bg-muted/40 space-y-3 text-sm">
              <div className="font-semibold flex items-center gap-2">
                <Lock className="h-4 w-4 text-primary" />
                <span>Sign in with your CoLearn Admin account</span>
              </div>
              <p className="text-xs text-muted-foreground">
                Sign in with an active Level 4 or Level 5 administrator account, then return to this
                tab or navigate back to authorize <strong>{clientInfo?.clientName}</strong>.
              </p>
              <Button type="button" className="w-full" onClick={() => navigate('/login')}>
                Sign in to CoLearn
              </Button>
            </div>
          ) : !isAdminEligible ? (
            <div className="p-4 rounded-lg border border-destructive/40 bg-destructive/10 text-sm text-destructive flex items-start gap-2.5">
              <XCircle className="h-5 w-5 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Administrator Privileges Required</div>
                <div className="text-xs mt-1">
                  Signed in as <strong>{profile?.username || user.email}</strong> (Level{' '}
                  {profile?.level || '1'}). Only active Level 4 or Level 5 administrators may
                  authorize MCP connectors.
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="rounded-xl border bg-muted/30 p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Application</span>
                  <span className="font-bold text-foreground text-sm">
                    {clientInfo?.clientName || clientId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Redirect Destination</span>
                  <span className="font-mono text-foreground">{redirectHost}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Authorizing Admin</span>
                  <span className="font-semibold text-foreground">
                    {profile?.username || user.email} (Level {isLevel5 ? '5' : '4'})
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Campus Boundary</span>
                  <span className="px-2 py-0.5 rounded bg-primary/15 text-primary font-bold">
                    {isLevel5 ? 'ALL CAMPUSES (Level 5)' : `${userUni.toUpperCase()} ONLY`}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Requested Scopes</span>
                  <span className="font-mono text-foreground">{scope}</span>
                </div>
              </div>

              <div className="p-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5 text-xs text-emerald-800 dark:text-emerald-200 flex items-start gap-2">
                <KeyRound className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  All edits proposed by this connector go into your{' '}
                  <strong>MCP Staging Queue</strong> first — nothing goes live without explicit
                  administrator approval.
                </span>
              </div>

              {manualRedirectUrl && (
                <div className="p-3 rounded-lg border bg-muted/40 text-xs flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                    <CheckCircle2 className="h-4 w-4" />
                    Authorization issued. Click if not redirected automatically:
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="gap-1"
                    onClick={() => window.location.assign(manualRedirectUrl)}
                  >
                    <span>Continue</span>
                    <ExternalLink className="h-3 w-3" />
                  </Button>
                </div>
              )}
            </>
          )}
        </CardContent>

        {requestValid && !loading && !loadingClient && !clientError && user && isAdminEligible && (
          <CardFooter className="flex items-center justify-end gap-2 border-t pt-4">
            <Button type="button" variant="outline" onClick={handleDeny} disabled={submitting}>
              Deny
            </Button>
            <Button type="button" onClick={handleApprove} disabled={submitting}>
              {submitting ? 'Authorizing...' : 'Approve & Connect'}
            </Button>
          </CardFooter>
        )}
      </Card>
    </div>
  );
}
