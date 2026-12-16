import type { Express, Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  authenticateMcpBearerToken,
  generateScopedMcpTokenPayload,
  invalidateMcpTokenAuthCache,
  mcpStore,
  resolveAdminContextFromFirebaseIdToken,
} from './mcpStore.js';
import { createCoLearnMcpServer } from './mcpServer.js';
import { takanoStore } from './takanoStore.js';
import { healNoteWithHermesModel, invalidateHermesConfigCache } from './hermesNoteHealer.js';
import { ensureScopeFeedsSyncedForAdmin } from './mcpFeedSync.js';
import { mountMcpOAuthRoutes, resolvePublicOrigin } from './mcpOAuth.js';
import { adminReadProxy } from './adminReadProxy.js';

const DEFAULT_RENDER_BACKEND_URL = 'https://colearn-backend-tzo9.onrender.com';

const inFlightClosersByTokenId = new Map<string, Set<() => void>>();

function registerInFlightCloser(tokenId: string, closeFn: () => void): () => void {
  let set = inFlightClosersByTokenId.get(tokenId);
  if (!set) {
    set = new Set();
    inFlightClosersByTokenId.set(tokenId, set);
  }
  set.add(closeFn);
  return () => {
    const current = inFlightClosersByTokenId.get(tokenId);
    if (!current) return;
    current.delete(closeFn);
    if (current.size === 0) {
      inFlightClosersByTokenId.delete(tokenId);
    }
  };
}

function getInFlightCount(): number {
  let total = 0;
  for (const set of inFlightClosersByTokenId.values()) {
    total += set.size;
  }
  return total;
}

function extractBearerToken(req: Request): string {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const customHeader = req.headers['x-colearn-mcp-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  return '';
}

export function resolveRequestOriginRestriction(req: Request, res: Response): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser MCP clients (Claude Desktop, Cursor, curl) have no Origin header
  const allowedOrigins = new Set<string>();
  const allowedHostnames = new Set<string>([
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
    'colearn.com.ng',
    'www.colearn.com.ng',
    'colearn.ng',
    'www.colearn.ng',
    'colearn-backend-tzo9.onrender.com',
  ]);

  const registerAllowedEntry = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed || trimmed === 'MY_APP_URL') return;
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
      allowedOrigins.add(parsed.origin);
      allowedHostnames.add(parsed.hostname.toLowerCase());
    } catch {
      allowedHostnames.add(trimmed.toLowerCase());
    }
  };

  if (process.env.APP_URL) registerAllowedEntry(process.env.APP_URL);
  if (process.env.FRONTEND_URL) registerAllowedEntry(process.env.FRONTEND_URL);
  if (process.env.ALLOWED_ORIGINS) {
    for (const part of process.env.ALLOWED_ORIGINS.split(',')) {
      registerAllowedEntry(part);
    }
  }

  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  if (host) {
    allowedOrigins.add(`${proto}://${host}`);
    allowedOrigins.add(`http://${host}`);
    allowedOrigins.add(`https://${host}`);
  }

  let parsedOriginHostname = '';
  try {
    parsedOriginHostname = new URL(origin).hostname.toLowerCase();
  } catch {}

  const isAiStudioPreview = /^ais-(?:dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/i.test(parsedOriginHostname);
  const isTrustedHostedFrontend =
    allowedHostnames.has(parsedOriginHostname) ||
    parsedOriginHostname.endsWith('.colearn.com.ng') ||
    parsedOriginHostname.endsWith('.colearn.ng') ||
    isAiStudioPreview;

  if (allowedOrigins.has(origin) || isTrustedHostedFrontend) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    return true;
  }
  return false;
}

export async function closeSessionsForTokenId(tokenId: string): Promise<number> {
  const closers = inFlightClosersByTokenId.get(tokenId);
  if (!closers || closers.size === 0) return 0;
  let closed = 0;
  for (const closeFn of Array.from(closers)) {
    try {
      closeFn();
      closed++;
    } catch {}
  }
  inFlightClosersByTokenId.delete(tokenId);
  return closed;
}

export function mountMcpRoutes(app: Express): void {
  // =========================================================================
  // 1. Admin Token Minting & Revocation API (Authenticated via Firebase ID Token)
  // =========================================================================

  app.use('/api/admin/mcp', (req: Request, res: Response, next) => {
    if (!resolveRequestOriginRestriction(req, res)) {
      return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Mount OAuth 2.1 + PKCE + Dynamic Client Registration routes for ChatGPT Connectors/Plugins
  mountMcpOAuthRoutes(app, resolveRequestOriginRestriction);

  app.get('/api/admin/mcp/status', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const [takanoCfg, feedSync] = await Promise.all([
        takanoStore.loadConfig().catch(() => null),
        ensureScopeFeedsSyncedForAdmin(admin, idToken).catch((err: any) => {
          console.warn('[MCP HTTP] Status feed sync warning:', err?.message || err);
          return null;
        }),
      ]);
      if (
        feedSync &&
        (feedSync.updatedTokenVerifiersCount > 0 || feedSync.backfilledProposalsCount > 0)
      ) {
        invalidateMcpTokenAuthCache();
        mcpStore.invalidateProposalsCache();
      }
      const renderBase = (takanoCfg?.renderBackendUrl || DEFAULT_RENDER_BACKEND_URL)
        .trim()
        .replace(/\/+$/, '');
      const mcpEndpoint = `${renderBase}/mcp`;

      return res.json({
        success: true,
        mcpEndpoint,
        transportMode: 'stateless',
        admin: {
          uid: admin.uid,
          username: admin.username,
          level: admin.level,
          isOverseer: admin.isOverseer,
          scopedCampus: admin.isOverseer ? 'ALL' : admin.campus,
        },
        oauth: {
          authorizationUrl: `${renderBase}/oauth/authorize`,
          tokenUrl: `${renderBase}/oauth/token`,
          registrationUrl: `${renderBase}/oauth/register`,
          protectedResourceUrl: `${renderBase}/.well-known/oauth-protected-resource`,
        },
        ...(feedSync
          ? {
              scopeFeed: {
                campusFeedHash: feedSync.campusFeedHash,
                ...(admin.isOverseer && feedSync.campusFeedMap
                  ? { campusFeedMap: feedSync.campusFeedMap }
                  : {}),
                backfilledProposalsCount: feedSync.backfilledProposalsCount,
                updatedTokenVerifiersCount: feedSync.updatedTokenVerifiersCount,
              },
            }
          : {}),
        readStats: mcpStore.getReadStats(),
        proxyMetrics: adminReadProxy.getMetrics(),
        activeHttpSessionsCount: getInFlightCount(),
      });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/tokens', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const { label = 'Admin MCP Client', expiresInDays = 30 } = req.body || {};

      const generated = generateScopedMcpTokenPayload({
        adminUid: admin.uid,
        adminEmail: admin.email,
        adminUsername: admin.username,
        adminLevel: admin.level,
        campus: admin.campus,
        label: String(label),
        expiresInDays: Number(expiresInDays) || 30,
      });

      const feedSync = await ensureScopeFeedsSyncedForAdmin(admin, idToken, {
        newlyMintedTokenHash: generated.tokenRecord.tokenHash,
      }).catch((err: any) => {
        console.warn('[MCP HTTP] Token mint feed sync warning:', err?.message || err);
        return null;
      });
      if (
        feedSync &&
        (feedSync.updatedTokenVerifiersCount > 0 || feedSync.backfilledProposalsCount > 0)
      ) {
        invalidateMcpTokenAuthCache();
        mcpStore.invalidateProposalsCache();
      }

      const verifierRecord = {
        ...generated.verifierRecord,
        ...(feedSync?.campusFeedHash ? { campusFeedHash: feedSync.campusFeedHash } : {}),
        ...(admin.isOverseer && feedSync?.campusFeedMap
          ? { campusFeedMap: feedSync.campusFeedMap }
          : {}),
      };

      await mcpStore.appendAuditLog({
        eventType: 'token_minted',
        tokenId: generated.tokenRecord.tokenId,
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Minted Level ${admin.level} MCP token "${generated.tokenRecord.label}" (${admin.isOverseer ? 'ALL' : admin.campus})`,
        status: 'ok',
        createdAt: generated.tokenRecord.createdAt,
      });

      void adminReadProxy.notifyMutation({
        key: 'mcp_tokens',
        op: 'upsert',
        docId: generated.tokenRecord.tokenId,
        docData: generated.tokenRecord,
      });
      void adminReadProxy.notifyServerInternalMutation({
        key: 'mcp_token_verifiers',
        op: 'upsert',
        docId: generated.tokenRecord.tokenHash,
        docData: verifierRecord,
      });

      return res.json({
        success: true,
        rawToken: generated.rawToken,
        tokenRecord: generated.tokenRecord,
        verifierRecord,
      });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/tokens/:tokenId/revoke', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const tokenId = String(req.params.tokenId || '').trim();
      if (!tokenId) {
        return res.status(400).json({ success: false, error: 'tokenId is required.' });
      }

      invalidateMcpTokenAuthCache(tokenId);
      const closedCount = await closeSessionsForTokenId(tokenId);
      const revokedAt = new Date().toISOString();
      await mcpStore.appendAuditLog({
        eventType: 'token_revoked',
        tokenId,
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Revoked MCP token ${tokenId} (closed ${closedCount} active HTTP request(s))`,
        status: 'ok',
        createdAt: revokedAt,
      });

      const warmTok = adminReadProxy.getServerSingleDocIfWarm('mcp_tokens', tokenId);
      if (warmTok?.tokenHash) {
        void adminReadProxy.notifyServerInternalMutation({
          key: 'mcp_token_verifiers',
          op: 'upsert',
          docId: String(warmTok.tokenHash),
          docData: { isRevoked: true, revokedAt, revokedBy: admin.uid },
        });
      } else {
        void adminReadProxy.notifyServerInternalMutation({
          key: 'mcp_token_verifiers',
          op: 'invalidate',
        });
      }

      void adminReadProxy.notifyMutation({
        key: 'mcp_tokens',
        op: 'upsert',
        docId: tokenId,
        docData: { isRevoked: true, revokedAt, revokedBy: admin.uid },
      });

      return res.json({ success: true, closedSessions: closedCount });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/cache/invalidate', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      await resolveAdminContextFromFirebaseIdToken(idToken);
      const { courseId, resetAuthCache } = req.body || {};
      mcpStore.invalidateCatalogCache(courseId ? String(courseId) : undefined);
      invalidateHermesConfigCache();
      if (!courseId) {
        for (const key of ['courses', 'notes', 'questionSheets', 'questions', 'disciplines', 'mcp_proposals'] as const) {
          void adminReadProxy.notifyMutation({ key, op: 'invalidate' });
        }
      }
      if (resetAuthCache) {
        invalidateMcpTokenAuthCache();
        void adminReadProxy.notifyServerInternalMutation({ key: 'mcp_token_verifiers', op: 'invalidate' });
      }
      return res.json({
        success: true,
        readStats: mcpStore.getReadStats(),
        proxyMetrics: adminReadProxy.getMetrics(),
      });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/sync-feeds', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const result = await ensureScopeFeedsSyncedForAdmin(admin, idToken, {
        forceBackfill: true,
      });
      invalidateMcpTokenAuthCache();
      mcpStore.invalidateProposalsCache();
      return res.json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/heal-note', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const {
        title = 'Untitled Note',
        courseCode = '',
        courseTitle = '',
        noteType = 'lecture',
        content,
        hint,
        At,
      } = req.body || {};

      if (At && !admin.isOverseer && String(At).toLowerCase().trim() !== admin.campus) {
        return res.status(403).json({
          success: false,
          error: `Campus scope violation: note belongs to "${String(At).toUpperCase()}" outside your "${admin.campus.toUpperCase()}" scope.`,
        });
      }

      const rawContent =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? JSON.stringify(content)
            : '';

      if (!rawContent.trim()) {
        return res.status(400).json({ success: false, error: 'Note content is required for healing.' });
      }

      const result = await healNoteWithHermesModel({
        title: String(title || 'Untitled Note'),
        courseCode: String(courseCode || ''),
        courseTitle: String(courseTitle || ''),
        noteType: noteType === 'past_question' || noteType === 'cbt' ? noteType : 'lecture',
        content: rawContent,
        hint: hint ? String(hint) : undefined,
        adminIdToken: idToken,
      });

      return res.json(result);
    } catch (err: any) {
      const msg = err?.message || 'Failed to heal note with Hermes.';
      const status =
        msg.toLowerCase().includes('access denied') ||
        msg.toLowerCase().includes('firebase') ||
        msg.toLowerCase().includes('missing')
          ? 401
          : 500;
      return res.status(status).json({ success: false, error: msg });
    }
  });

  // =========================================================================
  // 2. Remote Stateless Streamable HTTP MCP Endpoint (/mcp)
  //    Auth is strictly per-request via Bearer token — no mcp-session-id needed.
  // =========================================================================

  app.all('/mcp', async (req: Request, res: Response) => {
    try {
      if (!resolveRequestOriginRestriction(req, res)) {
        return res.status(403).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Origin not allowed for authenticated MCP endpoint.' },
          id: null,
        });
      }

      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-CoLearn-Mcp-Token, mcp-session-id, mcp-protocol-version, last-event-id'
        );
        res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, mcp-protocol-version');
        res.setHeader('Access-Control-Max-Age', '86400');
        return res.sendStatus(204);
      }

      const rawToken = extractBearerToken(req);
      if (!rawToken) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${resolvePublicOrigin(req)}/.well-known/oauth-protected-resource"`
        );
        return res.status(401).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Missing Authorization: Bearer <mcp_token>.' },
          id: null,
        });
      }

      const ctx = await authenticateMcpBearerToken(rawToken);

      // Stateless MCP servers MUST return 405 on GET /mcp so Streamable HTTP clients
      // do not keep a fragile idle GET SSE stream open across reverse proxies.
      if (req.method === 'GET') {
        res.setHeader('Allow', 'POST, DELETE, OPTIONS');
        return res.status(405).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method Not Allowed: CoLearn MCP uses stateless POST requests authenticated via Bearer token.',
          },
          id: null,
        });
      }

      // Stateless mode has no persistent session state to tear down, so DELETE succeeds cleanly.
      if (req.method === 'DELETE') {
        return res.status(200).json({ ok: true, stateless: true });
      }

      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST, DELETE, OPTIONS');
        return res.status(405).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method Not Allowed' },
          id: null,
        });
      }

      // Ignore any stale mcp-session-id header sent by older/reconnecting clients
      if ('mcp-session-id' in req.headers) {
        delete req.headers['mcp-session-id'];
      }

      // Tolerate unrecognized/newer mcp-protocol-version headers rather than rejecting with 400
      const incomingProtocol = String(req.headers['mcp-protocol-version'] || '').trim();
      if (
        incomingProtocol &&
        !['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'].includes(
          incomingProtocol
        )
      ) {
        delete req.headers['mcp-protocol-version'];
      }

      // Ensure StreamableHTTPServerTransport never rejects JSON-only, SSE-only, or */* POST clients with 406
      const origAccept = String(req.headers.accept || '').toLowerCase();
      const clientExplicitlyPrefersSseOnly =
        origAccept.includes('text/event-stream') &&
        !origAccept.includes('application/json') &&
        !origAccept.includes('*/*');
      if (!origAccept.includes('application/json') || !origAccept.includes('text/event-stream')) {
        req.headers.accept = 'application/json, text/event-stream';
      }

      // Prevent proxy caching/buffering and Node socket idle timeouts
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setTimeout?.(0);

      const mcpServer = createCoLearnMcpServer(ctx, mcpStore);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        // Return atomic application/json responses whenever the client accepts JSON so reverse proxies
        // (Cloudflare/Render) never prematurely drop chunked SSE response streams.
        enableJsonResponse: !clientExplicitlyPrefersSseOnly,
        keepAliveMs: 10_000,
      });

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unregister();
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      };

      const unregister = registerInFlightCloser(ctx.tokenId, () => {
        try {
          if (!res.writableEnded) {
            res.destroy();
          }
        } catch {}
        cleanup();
      });

      res.once('close', cleanup);
      res.once('finish', cleanup);

      await mcpServer.connect(transport);
      await transport.handleRequest(req as any, res as any, req.body);
      return;
    } catch (err: any) {
      const msg = err?.message || 'MCP request failed';
      console.error('[MCP HTTP Error]:', msg);
      const status =
        msg.toLowerCase().includes('token') ||
        msg.toLowerCase().includes('revoked') ||
        msg.toLowerCase().includes('expired') ||
        msg.toLowerCase().includes('administrator')
          ? 401
          : 500;
      if (!res.headersSent) {
        if (status === 401) {
          res.setHeader(
            'WWW-Authenticate',
            `Bearer resource_metadata="${resolvePublicOrigin(req)}/.well-known/oauth-protected-resource"`
          );
        }
        return res.status(status).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: msg },
          id: null,
        });
      }
      return res.end();
    }
  });
}
