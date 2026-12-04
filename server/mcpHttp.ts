import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  authenticateMcpBearerToken,
  generateScopedMcpTokenPayload,
  mcpStore,
  McpSessionContext,
  resolveAdminContextFromFirebaseIdToken,
} from './mcpStore.js';
import { createCoLearnMcpServer } from './mcpServer.js';
import { takanoStore } from './takanoStore.js';

const DEFAULT_RENDER_BACKEND_URL = 'https://colearn-backend-tzo9.onrender.com';

interface ActiveMcpHttpSession {
  sessionId: string;
  tokenId: string;
  ctx: McpSessionContext;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActivityAt: number;
}

const activeHttpSessions = new Map<string, ActiveMcpHttpSession>();

// Periodically prune idle sessions (> 2 hours)
const sessionPruneInterval = setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [sid, session] of activeHttpSessions.entries()) {
    if (session.lastActivityAt < cutoff) {
      session.transport.close().catch(() => {});
      activeHttpSessions.delete(sid);
    }
  }
}, 15 * 60 * 1000);
if (typeof (sessionPruneInterval as any)?.unref === 'function') {
  (sessionPruneInterval as any).unref();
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

function resolveRequestOriginRestriction(req: Request, res: Response): boolean {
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
  let closed = 0;
  for (const [sid, sess] of activeHttpSessions.entries()) {
    if (sess.tokenId === tokenId) {
      try {
        await sess.transport.close();
      } catch {}
      activeHttpSessions.delete(sid);
      closed++;
    }
  }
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

  app.get('/api/admin/mcp/status', async (req: Request, res: Response) => {
    try {
      const idToken = extractBearerToken(req);
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const takanoCfg = await takanoStore.loadConfig().catch(() => null);
      const renderBase = (takanoCfg?.renderBackendUrl || DEFAULT_RENDER_BACKEND_URL)
        .trim()
        .replace(/\/+$/, '');
      const mcpEndpoint = `${renderBase}/mcp`;

      return res.json({
        success: true,
        mcpEndpoint,
        admin: {
          uid: admin.uid,
          username: admin.username,
          level: admin.level,
          isOverseer: admin.isOverseer,
          scopedCampus: admin.isOverseer ? 'ALL' : admin.campus,
        },
        activeHttpSessionsCount: activeHttpSessions.size,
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

      await mcpStore.appendAuditLog({
        eventType: 'token_minted',
        tokenId: generated.tokenRecord.tokenId,
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Minted Level ${admin.level} MCP token "${generated.tokenRecord.label}" (${admin.isOverseer ? 'ALL' : admin.campus})`,
        status: 'ok',
        createdAt: generated.tokenRecord.createdAt,
      });

      return res.json({
        success: true,
        rawToken: generated.rawToken,
        tokenRecord: generated.tokenRecord,
        verifierRecord: generated.verifierRecord,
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

      const closedCount = await closeSessionsForTokenId(tokenId);
      await mcpStore.appendAuditLog({
        eventType: 'token_revoked',
        tokenId,
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Revoked MCP token ${tokenId} (closed ${closedCount} active HTTP session(s))`,
        status: 'ok',
        createdAt: new Date().toISOString(),
      });

      return res.json({ success: true, closedSessions: closedCount });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  // =========================================================================
  // 2. Remote Streamable HTTP MCP Endpoint (/mcp)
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
          'Content-Type, Authorization, X-CoLearn-Mcp-Token, mcp-session-id, mcp-protocol-version'
        );
        res.setHeader('Access-Control-Max-Age', '86400');
        return res.sendStatus(204);
      }

      const rawToken = extractBearerToken(req);
      if (!rawToken) {
        return res.status(401).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Missing Authorization: Bearer <mcp_token>.' },
          id: null,
        });
      }

      const ctx = await authenticateMcpBearerToken(rawToken);
      const sessionIdHeader = req.headers['mcp-session-id'] as string | undefined;
      const isInitPost = req.method === 'POST' && isInitializeRequest(req.body);

      // Ensure StreamableHTTPServerTransport does not reject JSON-only or */* POST clients with 406
      const origAccept = String(req.headers.accept || '');
      const clientAcceptsSse = origAccept.includes('text/event-stream');
      if (req.method === 'POST') {
        const acceptsJsonOrWildcard =
          !origAccept || origAccept.includes('*/*') || origAccept.includes('application/json');
        if (acceptsJsonOrWildcard && (!origAccept.includes('application/json') || !clientAcceptsSse)) {
          req.headers.accept = 'application/json, text/event-stream';
        }
      }

      if (sessionIdHeader && !isInitPost) {
        const existing = activeHttpSessions.get(sessionIdHeader);
        if (!existing) {
          return res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'MCP session not found or expired. Re-initialize.' },
            id: null,
          });
        }
        if (existing.tokenId !== ctx.tokenId) {
          return res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session token mismatch.' },
            id: null,
          });
        }

        existing.lastActivityAt = Date.now();
        if (req.method === 'DELETE') {
          await existing.transport.handleRequest(req as any, res as any);
          activeHttpSessions.delete(sessionIdHeader);
          return;
        }
        if (req.method === 'GET') {
          await existing.transport.handleRequest(req as any, res as any);
          return;
        }
        if (req.method === 'POST') {
          await existing.transport.handleRequest(req as any, res as any, req.body);
          return;
        }
        res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
        return res.status(405).send('Method Not Allowed');
      }

      // New session initialization (also handles re-init if a stale mcp-session-id header was sent)
      if (isInitPost) {
        const mcpServer = createCoLearnMcpServer(ctx, mcpStore);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: !clientAcceptsSse,
          onsessioninitialized: (sid) => {
            activeHttpSessions.set(sid, {
              sessionId: sid,
              tokenId: ctx.tokenId,
              ctx,
              server: mcpServer,
              transport,
              lastActivityAt: Date.now(),
            });
          },
          onsessionclosed: (sid) => {
            activeHttpSessions.delete(sid);
          },
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            activeHttpSessions.delete(transport.sessionId);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req as any, res as any, req.body);
        return;
      }

      if (req.method === 'GET' && !sessionIdHeader) {
        res.setHeader('Allow', 'POST, DELETE, OPTIONS');
        return res.status(405).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method Not Allowed: Send a POST initialize request to open a Streamable HTTP MCP session.',
          },
          id: null,
        });
      }

      return res.status(400).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Bad Request: Missing mcp-session-id header or invalid initialize request.',
        },
        id: null,
      });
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
