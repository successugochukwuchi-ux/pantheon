import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import {
  ensureServerFirestoreAuth,
  serverDb,
} from './firebaseServer.js';
import {
  ensureScopeFeedsSyncedForAdmin,
  firestoreRestDeleteDoc,
  firestoreRestRunQuery,
  firestoreRestSetDoc,
} from './mcpFeedSync.js';
import {
  generateScopedMcpTokenPayload,
  invalidateMcpTokenAuthCache,
  isAdminProfileEligible,
  mcpStore,
  normalizeCampus,
  resolveAdminContextFromFirebaseIdToken,
  sha256Hex,
} from './mcpStore.js';
import { takanoStore } from './takanoStore.js';
import { adminReadProxy } from './adminReadProxy.js';
import type { UserProfile } from '../src/types/index.js';

const EPHEMERAL_OAUTH_KEY = crypto.randomBytes(32);
const OAUTH_REFRESH_CACHE_TTL_MS = 60_000;
const OAUTH_REFRESH_TOUCH_DEBOUNCE_MS = 10 * 60_000;
const oauthRefreshCache = new Map<string, { data: any; expiresAt: number }>();
const recentRefreshTouchAt = new Map<string, number>();

function getOAuthEncryptionKey(): Buffer {
  const configured = String(process.env.MCP_TOKEN_SECRET || '').trim();
  if (configured) {
    return crypto.createHash('sha256').update(configured, 'utf8').digest();
  }
  return EPHEMERAL_OAUTH_KEY;
}

function sealEncryptedPayload(obj: Record<string, any>): string {
  const key = getOAuthEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${authTag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealEncryptedPayload<T = Record<string, any>>(sealed: string): T {
  const parts = String(sealed || '').split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted OAuth payload.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = getOAuthEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64url');
  const authTag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(dataB64, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function resolvePublicOrigin(req: Request): string {
  const forwardedProtoRaw = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
  const proto = forwardedProtoRaw.split(',')[0].trim() || 'https';
  const forwardedHostRaw = String(
    req.headers['x-forwarded-host'] || req.headers.host || 'colearn-backend-tzo9.onrender.com'
  );
  const host = forwardedHostRaw.split(',')[0].trim();
  const normalizedProto =
    host.startsWith('localhost') || host.startsWith('127.0.0.1') ? proto : 'https';
  return `${normalizedProto}://${host}`.replace(/\/+$/, '');
}

function isValidRedirectUri(rawUri: string): boolean {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('*')) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}



function setDiscoveryCors(res: Response) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
}

function resolveConsentFrontendBase(req: Request): string {
  const candidates = [process.env.FRONTEND_URL, process.env.APP_URL];
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (trimmed && trimmed !== 'MY_APP_URL' && /^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
  }
  return resolvePublicOrigin(req);
}

export function mountMcpOAuthRoutes(
  app: Express,
  resolveOriginRestriction: (req: Request, res: Response) => boolean
): void {
  // =========================================================================
  // 1. OAuth 2.1 Protected Resource & Authorization Server Metadata Discovery
  // =========================================================================

  const handleProtectedResourceMetadata = (req: Request, res: Response) => {
    setDiscoveryCors(res);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    const origin = resolvePublicOrigin(req);
    return res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ['mcp:read', 'mcp:stage'],
      bearer_methods_supported: ['header'],
      resource_name: 'CoLearn Admin MCP Server',
    });
  };

  app.all('/.well-known/oauth-protected-resource', handleProtectedResourceMetadata);
  app.all('/.well-known/oauth-protected-resource/mcp', handleProtectedResourceMetadata);

  const handleAuthServerMetadata = async (req: Request, res: Response) => {
    setDiscoveryCors(res);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    const origin = resolvePublicOrigin(req);
    const takanoCfg = await takanoStore.loadConfig().catch(() => null);
    const issuerOrigin =
      (takanoCfg?.renderBackendUrl &&
        /^https?:\/\//i.test(takanoCfg.renderBackendUrl) &&
        !String(req.headers.host || '').includes('localhost'))
        ? String(takanoCfg.renderBackendUrl).trim().replace(/\/+$/, '')
        : origin;

    return res.json({
      issuer: issuerOrigin,
      authorization_endpoint: `${issuerOrigin}/oauth/authorize`,
      token_endpoint: `${issuerOrigin}/oauth/token`,
      registration_endpoint: `${issuerOrigin}/oauth/register`,
      revocation_endpoint: `${issuerOrigin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:read', 'mcp:stage'],
      service_documentation: `${issuerOrigin}/administrator`,
    });
  };

  app.all('/.well-known/oauth-authorization-server', handleAuthServerMetadata);
  app.all('/.well-known/openid-configuration', handleAuthServerMetadata);

  // =========================================================================
  // 2. Dynamic Client Registration (RFC 7591) for ChatGPT / Claude / Inspectors
  // =========================================================================

  app.all('/oauth/register', async (req: Request, res: Response) => {
    setDiscoveryCors(res);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'invalid_request', error_description: 'POST required.' });
    }

    try {
      const body = req.body || {};
      const clientName = String(body.client_name || 'CoLearn MCP Connector')
        .trim()
        .slice(0, 120);
      if (!clientName) {
        return res.status(400).json({
          error: 'invalid_client_metadata',
          error_description: 'client_name is required.',
        });
      }

      const rawRedirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      const redirectUris = rawRedirectUris
        .map((u: any) => String(u || '').trim())
        .filter((u: string) => isValidRedirectUri(u))
        .slice(0, 10);

      if (redirectUris.length === 0 || redirectUris.length !== rawRedirectUris.length) {
        return res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description:
            'Every redirect_uri must be a valid HTTPS URL (or http://localhost / http://127.0.0.1 loopback) without wildcards.',
        });
      }

      const clientId = `cloauth_${crypto.randomBytes(12).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const record = {
        clientId,
        clientName,
        redirectUris,
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        tokenEndpointAuthMethod: 'none',
        scope: String(body.scope || 'mcp:read mcp:stage').slice(0, 160),
        createdAt: nowIso,
      };

      await ensureServerFirestoreAuth();
      await setDoc(doc(serverDb, 'mcp_oauth_clients', clientId), record);
      void adminReadProxy.notifyServerInternalMutation({
        key: 'mcp_oauth_clients',
        op: 'upsert',
        docId: clientId,
        docData: record,
      });

      return res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: record.grantTypes,
        response_types: record.responseTypes,
        token_endpoint_auth_method: 'none',
        scope: record.scope,
      });
    } catch (err: any) {
      return res.status(500).json({
        error: 'server_error',
        error_description: err?.message || 'Failed to register OAuth client.',
      });
    }
  });

  // =========================================================================
  // 3. OAuth 2.1 Authorization Redirect -> Frontend Consent Screen (/mcp-oauth)
  // =========================================================================

  app.get('/oauth/authorize', async (req: Request, res: Response) => {
    const clientId = String(req.query.client_id || '').trim();
    const redirectUri = String(req.query.redirect_uri || '').trim();
    const responseType = String(req.query.response_type || 'code').trim();
    const codeChallenge = String(req.query.code_challenge || '').trim();
    const codeChallengeMethod = String(req.query.code_challenge_method || 'S256').trim();
    const scope = String(req.query.scope || 'mcp:read mcp:stage').trim();
    const state = String(req.query.state || '').trim();
    const resource = String(req.query.resource || '').trim();

    if (!clientId || !redirectUri || responseType !== 'code' || !codeChallenge || codeChallengeMethod !== 'S256') {
      return res.status(400).send(
        'Invalid OAuth 2.1 authorization request: client_id, redirect_uri, response_type=code, and PKCE S256 code_challenge are required.'
      );
    }

    if (!isValidRedirectUri(redirectUri)) {
      return res.status(400).send('Invalid redirect_uri.');
    }

    const frontendBase = resolveConsentFrontendBase(req);
    const consentUrl = new URL(`${frontendBase}/mcp-oauth`);
    consentUrl.searchParams.set('client_id', clientId);
    consentUrl.searchParams.set('redirect_uri', redirectUri);
    consentUrl.searchParams.set('response_type', 'code');
    consentUrl.searchParams.set('code_challenge', codeChallenge);
    consentUrl.searchParams.set('code_challenge_method', 'S256');
    consentUrl.searchParams.set('scope', scope);
    if (state) consentUrl.searchParams.set('state', state);
    if (resource) consentUrl.searchParams.set('resource', resource);

    return res.redirect(302, consentUrl.toString());
  });

  // =========================================================================
  // 4. Consent Screen Client Lookup & Approval Endpoints
  // =========================================================================

  app.get('/api/admin/mcp/oauth/client/:clientId', async (req: Request, res: Response) => {
    try {
      const clientId = String(req.params.clientId || '').trim();
      if (!clientId || !/^[a-zA-Z0-9_-]+$/.test(clientId)) {
        return res.status(400).json({ success: false, error: 'Invalid clientId.' });
      }
      const data = await adminReadProxy.getServerSingleDoc('mcp_oauth_clients', clientId, {
        startWatcher: true,
        ttlMs: 10 * 60_000,
        fallbackLoader: async () => {
          await ensureServerFirestoreAuth();
          const snap = await getDoc(doc(serverDb, 'mcp_oauth_clients', clientId));
          return snap.exists()
            ? ({ id: snap.id, ...(snap.data() as Record<string, any>) } as any)
            : null;
        },
      });
      if (!data) {
        return res.status(404).json({ success: false, error: 'OAuth client is not registered.' });
      }
      return res.json({
        success: true,
        client: {
          clientId: String(data.clientId || clientId),
          clientName: String(data.clientName || 'MCP Connector'),
          redirectUris: Array.isArray(data.redirectUris) ? data.redirectUris : [],
          scope: String(data.scope || 'mcp:read mcp:stage'),
          createdAt: String(data.createdAt || ''),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to inspect OAuth client.' });
    }
  });

  app.post('/api/admin/mcp/oauth/approve', async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '').trim();
      const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);

      const {
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod = 'S256',
        scope = 'mcp:read mcp:stage',
        state = '',
      } = req.body || {};

      const cleanClientId = String(clientId || '').trim();
      const cleanRedirectUri = String(redirectUri || '').trim();
      const cleanChallenge = String(codeChallenge || '').trim();
      const cleanMethod = String(codeChallengeMethod || 'S256').trim();
      const cleanScope = String(scope || 'mcp:read mcp:stage').trim().slice(0, 160);
      const cleanState = String(state || '').trim();

      if (!cleanClientId || !/^[a-zA-Z0-9_-]+$/.test(cleanClientId)) {
        return res.status(400).json({ success: false, error: 'Invalid clientId.' });
      }
      if (!isValidRedirectUri(cleanRedirectUri)) {
        return res.status(400).json({ success: false, error: 'Invalid redirect_uri.' });
      }
      if (!cleanChallenge || cleanMethod !== 'S256') {
        return res.status(400).json({ success: false, error: 'PKCE S256 code_challenge is required.' });
      }

      const clientData = await adminReadProxy.getServerSingleDoc('mcp_oauth_clients', cleanClientId, {
        startWatcher: true,
        ttlMs: 10 * 60_000,
        fallbackLoader: async () => {
          await ensureServerFirestoreAuth();
          const clientSnap = await getDoc(doc(serverDb, 'mcp_oauth_clients', cleanClientId));
          return clientSnap.exists()
            ? ({ id: clientSnap.id, ...(clientSnap.data() as Record<string, any>) } as any)
            : null;
        },
      });
      if (!clientData) {
        return res.status(404).json({ success: false, error: 'OAuth client is no longer registered.' });
      }
      const registeredUris: string[] = Array.isArray(clientData.redirectUris) ? clientData.redirectUris : [];
      if (!registeredUris.includes(cleanRedirectUri)) {
        return res.status(400).json({
          success: false,
          error: 'redirect_uri does not match the registered redirect URIs for this client.',
        });
      }

      const clientLabel = `OAuth: ${String(clientData.clientName || cleanClientId).slice(0, 60)}`;
      const generated = generateScopedMcpTokenPayload({
        adminUid: admin.uid,
        adminEmail: admin.email,
        adminUsername: admin.username,
        adminLevel: admin.level,
        campus: admin.campus,
        label: clientLabel,
        expiresInDays: 90,
      });

      const authCode = `clcode_${crypto.randomBytes(24).toString('base64url')}`;
      const codeHash = sha256Hex(authCode);

      const refreshToken = `clref_${crypto.randomBytes(32).toString('base64url')}`;
      const refreshHash = sha256Hex(refreshToken);

      const nowIso = new Date().toISOString();
      const codeExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const refreshExpiresAt = generated.tokenRecord.expiresAt;

      const sealedCodePayload = sealEncryptedPayload({
        rawToken: generated.rawToken,
        tokenId: generated.tokenRecord.tokenId,
        tokenHash: generated.tokenRecord.tokenHash,
        refreshToken,
        refreshHash,
        clientId: cleanClientId,
        redirectUri: cleanRedirectUri,
        codeChallenge: cleanChallenge,
        scope: cleanScope,
        adminUid: admin.uid,
        adminLevel: admin.level,
        At: admin.campus,
        expiresAt: codeExpiresAt,
      });

      const sealedRefreshPayload = sealEncryptedPayload({
        rawToken: generated.rawToken,
        tokenId: generated.tokenRecord.tokenId,
        tokenHash: generated.tokenRecord.tokenHash,
        clientId: cleanClientId,
        scope: cleanScope,
        adminUid: admin.uid,
        adminLevel: admin.level,
        At: admin.campus,
        expiresAt: refreshExpiresAt,
      });

      // Ensure shared campus/overseer proposal feed is synced before issuing OAuth token
      const feedSync = await ensureScopeFeedsSyncedForAdmin(admin, idToken, {
        newlyMintedTokenHash: generated.tokenRecord.tokenHash,
      }).catch((syncErr: any) => {
        console.warn('[MCPOAuth] Scope feed sync warning during approval:', syncErr?.message || syncErr);
        return null;
      });

      const verifierToPersist: Record<string, any> = {
        ...generated.verifierRecord,
        ...(feedSync?.campusFeedHash ? { campusFeedHash: feedSync.campusFeedHash } : {}),
        ...(admin.isOverseer && feedSync?.campusFeedMap
          ? { campusFeedMap: feedSync.campusFeedMap }
          : {}),
      };

      // Persist all records using admin's Firebase ID token to satisfy zero-trust Firestore rules
      await Promise.all([
        firestoreRestSetDoc('mcp_tokens', generated.tokenRecord.tokenId, generated.tokenRecord, idToken),
        firestoreRestSetDoc('mcp_token_verifiers', generated.tokenRecord.tokenHash, verifierToPersist, idToken),
        firestoreRestSetDoc(
          'mcp_oauth_codes',
          codeHash,
          {
            codeHash,
            clientId: cleanClientId,
            adminUid: admin.uid,
            adminLevel: admin.level,
            At: admin.campus,
            used: false,
            expiresAt: codeExpiresAt,
            createdAt: nowIso,
            encryptedPayload: sealedCodePayload,
          },
          idToken
        ),
        firestoreRestSetDoc(
          'mcp_oauth_refresh',
          refreshHash,
          {
            refreshHash,
            clientId: cleanClientId,
            tokenId: generated.tokenRecord.tokenId,
            tokenHash: generated.tokenRecord.tokenHash,
            adminUid: admin.uid,
            adminLevel: admin.level,
            At: admin.campus,
            isRevoked: false,
            createdAt: nowIso,
            expiresAt: refreshExpiresAt,
            encryptedPayload: sealedRefreshPayload,
          },
          idToken
        ),
      ]);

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
        docData: verifierToPersist,
      });

      if (
        feedSync &&
        (feedSync.updatedTokenVerifiersCount > 0 || feedSync.backfilledProposalsCount > 0)
      ) {
        invalidateMcpTokenAuthCache();
        mcpStore.invalidateProposalsCache();
      } else {
        invalidateMcpTokenAuthCache(generated.tokenRecord.tokenHash);
      }

      await mcpStore.appendAuditLog({
        eventType: 'token_minted',
        tokenId: generated.tokenRecord.tokenId,
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Authorized OAuth connector "${clientData.clientName || cleanClientId}" (Level ${admin.level})`,
        status: 'ok',
        createdAt: nowIso,
      });

      const finalRedirect = new URL(cleanRedirectUri);
      finalRedirect.searchParams.set('code', authCode);
      if (cleanState) {
        finalRedirect.searchParams.set('state', cleanState);
      }

      return res.json({
        success: true,
        redirectUrl: finalRedirect.toString(),
      });
    } catch (err: any) {
      return res.status(401).json({
        success: false,
        error: err?.message || 'Failed to authorize OAuth connector.',
      });
    }
  });

  // =========================================================================
  // 5. OAuth 2.1 Token Exchange & Refresh Endpoint (/oauth/token)
  // =========================================================================

  app.all('/oauth/token', async (req: Request, res: Response) => {
    setDiscoveryCors(res);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'invalid_request', error_description: 'POST required.' });
    }

    try {
      const body = req.body || {};
      const grantType = String(body.grant_type || '').trim();
      await ensureServerFirestoreAuth();

      if (grantType === 'authorization_code') {
        const code = String(body.code || '').trim();
        const clientId = String(body.client_id || '').trim();
        const redirectUri = String(body.redirect_uri || '').trim();
        const codeVerifier = String(body.code_verifier || '').trim();

        if (!code || !codeVerifier) {
          return res.status(400).json({
            error: 'invalid_request',
            error_description: 'code and code_verifier are required.',
          });
        }

        const codeHash = sha256Hex(code);
        const codeSnap = await getDoc(doc(serverDb, 'mcp_oauth_codes', codeHash));
        if (!codeSnap.exists()) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code not found.' });
        }

        const docData = codeSnap.data() as any;
        if (docData.used) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code already used.' });
        }
        if (docData.expiresAt && new Date(docData.expiresAt).getTime() <= Date.now()) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code expired.' });
        }

        const payload = unsealEncryptedPayload<{
          rawToken: string;
          tokenId: string;
          tokenHash: string;
          refreshToken: string;
          clientId: string;
          redirectUri: string;
          codeChallenge: string;
          scope: string;
          expiresAt: string;
        }>(docData.encryptedPayload);

        if (clientId && payload.clientId !== clientId) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch.' });
        }
        if (redirectUri && payload.redirectUri !== redirectUri) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch.' });
        }

        const computedChallenge = sha256Base64Url(codeVerifier);
        if (!constantTimeEquals(computedChallenge, payload.codeChallenge)) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch.' });
        }

        await updateDoc(doc(serverDb, 'mcp_oauth_codes', codeHash), {
          used: true,
          usedAt: new Date().toISOString(),
        });

        return res.json({
          access_token: payload.rawToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: payload.refreshToken,
          scope: payload.scope || 'mcp:read mcp:stage',
        });
      }

      if (grantType === 'refresh_token') {
        const refreshToken = String(body.refresh_token || '').trim();
        const clientId = String(body.client_id || '').trim();
        if (!refreshToken) {
          return res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token is required.' });
        }

        const refreshHash = sha256Hex(refreshToken);
        const nowMs = Date.now();
        let refData: any = null;
        const cachedRef = oauthRefreshCache.get(refreshHash);
        if (cachedRef && cachedRef.expiresAt > nowMs) {
          refData = cachedRef.data;
        } else {
          const refSnap = await getDoc(doc(serverDb, 'mcp_oauth_refresh', refreshHash));
          if (!refSnap.exists()) {
            return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token not found.' });
          }
          refData = refSnap.data() as any;
          if (!refData.isRevoked) {
            oauthRefreshCache.set(refreshHash, {
              data: refData,
              expiresAt: nowMs + OAUTH_REFRESH_CACHE_TTL_MS,
            });
          }
        }

        if (refData.isRevoked) {
          oauthRefreshCache.delete(refreshHash);
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token has been revoked.' });
        }
        if (refData.expiresAt && new Date(refData.expiresAt).getTime() <= nowMs) {
          oauthRefreshCache.delete(refreshHash);
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token expired.' });
        }

        const payload = unsealEncryptedPayload<{
          rawToken: string;
          tokenId: string;
          tokenHash: string;
          clientId: string;
          scope: string;
          adminUid: string;
          At: string;
        }>(refData.encryptedPayload);

        if (clientId && payload.clientId !== clientId) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch.' });
        }

        // Verify underlying MCP verifier and issuing admin via shared proxy cache (0 extra reads when warm)
        const verifierDoc = await adminReadProxy.getServerSingleDoc(
          'mcp_token_verifiers',
          payload.tokenHash,
          {
            startWatcher: true,
            fallbackLoader: async () => {
              const verifierSnap = await getDoc(doc(serverDb, 'mcp_token_verifiers', payload.tokenHash));
              return verifierSnap.exists()
                ? ({ id: verifierSnap.id, ...(verifierSnap.data() as Record<string, any>) } as any)
                : null;
            },
          }
        );
        if (!verifierDoc || verifierDoc.isRevoked) {
          oauthRefreshCache.delete(refreshHash);
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Linked MCP token was revoked.' });
        }
        const userProfile = (await adminReadProxy.getServerUserById(payload.adminUid)) as UserProfile | null;
        if (!userProfile) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Issuing administrator no longer exists.' });
        }
        const check = isAdminProfileEligible(userProfile);
        if (!check.eligible) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Administrator privileges revoked.' });
        }

        const lastTouch = recentRefreshTouchAt.get(refreshHash) || 0;
        if (nowMs - lastTouch >= OAUTH_REFRESH_TOUCH_DEBOUNCE_MS) {
          recentRefreshTouchAt.set(refreshHash, nowMs);
          await updateDoc(doc(serverDb, 'mcp_oauth_refresh', refreshHash), {
            lastUsedAt: new Date(nowMs).toISOString(),
          }).catch(() => {});
        }

        return res.json({
          access_token: payload.rawToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: refreshToken,
          scope: payload.scope || 'mcp:read mcp:stage',
        });
      }

      return res.status(400).json({
        error: 'unsupported_grant_type',
        error_description: 'Only authorization_code and refresh_token are supported.',
      });
    } catch (err: any) {
      return res.status(500).json({
        error: 'server_error',
        error_description: err?.message || 'OAuth token exchange failed.',
      });
    }
  });

  app.all('/oauth/revoke', async (req: Request, res: Response) => {
    setDiscoveryCors(res);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'invalid_request' });
    }
    try {
      const token = String(req.body?.token || '').trim();
      if (token) {
        await ensureServerFirestoreAuth();
        const hash = sha256Hex(token);
        if (token.startsWith('clref_')) {
          oauthRefreshCache.delete(hash);
          await updateDoc(doc(serverDb, 'mcp_oauth_refresh', hash), {
            isRevoked: true,
            revokedAt: new Date().toISOString(),
          }).catch(() => {});
        } else if (token.startsWith('clmcp_')) {
          invalidateMcpTokenAuthCache(hash);
        }
      }
      return res.status(200).json({ revoked: true });
    } catch {
      return res.status(200).json({ revoked: true });
    }
  });

  // =========================================================================
  // 6. Admin OAuth Client Management Routes
  // =========================================================================

  app.get('/api/admin/mcp/oauth-clients', async (req: Request, res: Response) => {
    if (!resolveOriginRestriction(req, res)) {
      return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    try {
      const authHeader = String(req.headers.authorization || '').trim();
      const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);

      let docs: Array<Record<string, any> & { id: string }> | null = null;
      const serverClients = await adminReadProxy.getServerCollection('mcp_oauth_clients').catch(() => null);
      if (serverClients) {
        docs = admin.isOverseer
          ? serverClients
          : serverClients.filter((d) => Boolean(d.At) && normalizeCampus(d.At) === admin.campus);
      } else if (admin.isOverseer) {
        docs = await adminReadProxy
          .getServerCollection('mcp_oauth_clients', {
            fallbackTtlMs: 5 * 60_000,
            fallbackLoader: () => firestoreRestRunQuery('mcp_oauth_clients', idToken, undefined, 200),
          })
          .catch(() => null);
      }

      if (!docs) {
        docs = await firestoreRestRunQuery(
          'mcp_oauth_clients',
          idToken,
          admin.isOverseer ? undefined : admin.campus
        ).catch(() => []);
      }

      const clients = docs
        .map((d) => ({
          clientId: String(d.clientId || d.id),
          clientName: String(d.clientName || 'OAuth Client'),
          redirectUris: Array.isArray(d.redirectUris) ? d.redirectUris : [],
          scope: String(d.scope || 'mcp:read mcp:stage'),
          createdAt: String(d.createdAt || ''),
          At: d.At ? normalizeCampus(d.At) : undefined,
        }))
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

      return res.json({ success: true, clients });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
    }
  });

  app.post('/api/admin/mcp/oauth-clients/:clientId/revoke', async (req: Request, res: Response) => {
    if (!resolveOriginRestriction(req, res)) {
      return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    try {
      const authHeader = String(req.headers.authorization || '').trim();
      const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const admin = await resolveAdminContextFromFirebaseIdToken(idToken);
      const clientId = String(req.params.clientId || '').trim();
      if (!clientId || !/^[a-zA-Z0-9_-]+$/.test(clientId)) {
        return res.status(400).json({ success: false, error: 'Invalid clientId.' });
      }

      await firestoreRestDeleteDoc('mcp_oauth_clients', clientId, idToken);
      void adminReadProxy.notifyServerInternalMutation({
        key: 'mcp_oauth_clients',
        op: 'remove',
        docId: clientId,
      });
      await mcpStore.appendAuditLog({
        eventType: 'token_revoked',
        adminUid: admin.uid,
        At: admin.campus,
        targetSummary: `Removed OAuth connector client ${clientId}`,
        status: 'ok',
        createdAt: new Date().toISOString(),
      });

      return res.json({ success: true });
    } catch (err: any) {
      return res.status(401).json({ success: false, error: err?.message || 'Failed to revoke client.' });
    }
  });
}
