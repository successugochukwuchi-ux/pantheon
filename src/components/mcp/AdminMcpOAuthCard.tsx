import React, { useEffect, useState } from 'react';
import {
  Copy,
  DatabaseZap,
  GlobeLock,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../../contexts/AuthContext';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/input';

export interface McpReadStats {
  liveReads: number;
  cacheHits: number;
  estimatedReadsSaved: number;
  warmCollections?: {
    courses?: boolean;
    notes?: boolean;
    questionSheets?: boolean;
    disciplines?: boolean;
  };
}

interface OAuthClientSummary {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  scope: string;
  createdAt?: string;
}

interface AdminMcpOAuthCardProps {
  mcpEndpoint: string;
  oauthUrls?: {
    authorizationUrl: string;
    tokenUrl: string;
    registrationUrl: string;
    protectedResourceUrl: string;
  };
  readStats: McpReadStats | null;
  callBackendApi: (apiPath: string, init: RequestInit) => Promise<any>;
  onStatsUpdated: (stats: McpReadStats) => void;
}

export const AdminMcpOAuthCard: React.FC<AdminMcpOAuthCardProps> = ({
  mcpEndpoint,
  oauthUrls,
  readStats,
  callBackendApi,
  onStatsUpdated,
}) => {
  const { user } = useAuth();
  const [clients, setClients] = useState<OAuthClientSummary[]>([]);
  const [loadingClients, setLoadingClients] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);

  const loadClients = async () => {
    if (!user) return;
    setLoadingClients(true);
    try {
      const idToken = await user.getIdToken();
      const data = await callBackendApi('/api/admin/mcp/oauth-clients', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (Array.isArray(data?.clients)) {
        setClients(data.clients);
      }
    } catch {
      // Non-fatal if backend is asleep or not yet deployed with OAuth routes
    } finally {
      setLoadingClients(false);
    }
  };

  useEffect(() => {
    void loadClients();
  }, [user]);

  const copyValue = async (val: string, label: string) => {
    try {
      await navigator.clipboard.writeText(val);
      toast.success(`Copied ${label}`);
    } catch {
      toast.error(`Could not copy ${label}`);
    }
  };

  const handleRevokeClient = async (client: OAuthClientSummary) => {
    if (!user) return;
    try {
      const idToken = await user.getIdToken();
      await callBackendApi(
        `/api/admin/mcp/oauth-clients/${encodeURIComponent(client.clientId)}/revoke`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        }
      );
      setClients((prev) => prev.filter((c) => c.clientId !== client.clientId));
      toast.success(`Removed OAuth connector "${client.clientName}"`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to remove OAuth client');
    }
  };

  const handleClearMcpCache = async () => {
    if (!user) return;
    setClearingCache(true);
    try {
      const idToken = await user.getIdToken();
      const data = await callBackendApi('/api/admin/mcp/cache/invalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({}),
      });
      if (data?.readStats) {
        onStatsUpdated(data.readStats);
      }
      toast.success('MCP in-memory catalog cache cleared.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to clear MCP cache.');
    } finally {
      setClearingCache(false);
    }
  };

  const derivedOrigin = mcpEndpoint.replace(/\/mcp\/?$/, '');
  const discoveryUrl =
    oauthUrls?.protectedResourceUrl || `${derivedOrigin}/.well-known/oauth-protected-resource`;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <GlobeLock className="h-4 w-4 text-primary" />
            <span>ChatGPT / OAuth 2.1 Connector Setup</span>
          </CardTitle>
          <CardDescription>
            Use OAuth 2.1 + PKCE in ChatGPT Connectors or remote MCP clients — no manual token
            pasting required.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <div className="font-medium text-muted-foreground">MCP Server URL (Paste in ChatGPT)</div>
            <div className="flex items-center gap-2">
              <Input readOnly value={mcpEndpoint} className="font-mono text-xs h-8 bg-background" />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => copyValue(mcpEndpoint, 'MCP Server URL')}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="font-medium text-muted-foreground">OAuth Discovery Metadata URL</div>
            <div className="flex items-center gap-2">
              <Input readOnly value={discoveryUrl} className="font-mono text-xs h-8 bg-background" />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => copyValue(discoveryUrl, 'OAuth Discovery URL')}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="p-2.5 rounded-lg border bg-muted/30 text-[11px] text-muted-foreground space-y-1">
            <div className="font-semibold text-foreground">ChatGPT Connector Steps</div>
            <div>1. In ChatGPT Settings → Connectors → Create, choose OAuth authentication.</div>
            <div>2. Paste the MCP Server URL above — ChatGPT discovers PKCE &amp; registration automatically.</div>
            <div>3. Sign in on CoLearn’s consent screen and click Approve &amp; Connect.</div>
          </div>

          <div className="pt-1 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">
                Registered OAuth Clients ({clients.length})
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 text-[11px] gap-1"
                onClick={loadClients}
                disabled={loadingClients}
              >
                <RefreshCw className={`h-3 w-3 ${loadingClients ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </Button>
            </div>
            {clients.length === 0 ? (
              <div className="text-[11px] text-muted-foreground py-2">
                No OAuth clients registered yet.
              </div>
            ) : (
              <div className="space-y-1.5">
                {clients.map((c) => (
                  <div
                    key={c.clientId}
                    className="p-2 rounded-lg border bg-background flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold truncate">{c.clientName}</div>
                      <div className="text-[10px] font-mono text-muted-foreground truncate">
                        {c.redirectUris[0] || c.clientId}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 text-destructive hover:text-destructive shrink-0"
                      onClick={() => handleRevokeClient(c)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm flex items-center gap-1.5">
              <DatabaseZap className="h-4 w-4 text-emerald-500" />
              <span>MCP Firestore Read Minimizer</span>
            </CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-[11px] gap-1"
              onClick={handleClearMcpCache}
              disabled={clearingCache}
            >
              <RefreshCw className={`h-3 w-3 ${clearingCache ? 'animate-spin' : ''}`} />
              <span>Clear Cache</span>
            </Button>
          </div>
          <CardDescription className="text-xs">
            Server-side TTL caching + targeted queries keep repeated audits off Firestore quota.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-3 gap-2 text-xs">
          <div className="p-2.5 rounded-lg border bg-background">
            <div className="text-muted-foreground text-[11px]">Live Reads</div>
            <div className="font-bold text-base">{readStats?.liveReads ?? 0}</div>
          </div>
          <div className="p-2.5 rounded-lg border bg-background">
            <div className="text-muted-foreground text-[11px]">Cache Hits</div>
            <div className="font-bold text-base text-primary">{readStats?.cacheHits ?? 0}</div>
          </div>
          <div className="p-2.5 rounded-lg border bg-background">
            <div className="text-muted-foreground text-[11px]">Reads Saved</div>
            <div className="font-bold text-base text-emerald-600 dark:text-emerald-400">
              {readStats?.estimatedReadsSaved ?? 0}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
