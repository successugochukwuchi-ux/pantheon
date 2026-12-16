import crypto from 'crypto';
import { getFirebaseProjectConfig } from './firebaseServer.js';
import { normalizeCampus } from './mcpStore.js';

export interface ScopeFeedAdminActor {
  uid: string;
  level: '4' | '5';
  isOverseer: boolean;
  campus: string;
}

export interface SyncedFeedResult {
  campusFeedHash: string;
  campusFeedMap?: Record<string, string>;
  backfilledProposalsCount: number;
  updatedTokenVerifiersCount: number;
}

function sanitizeFeedCampusId(campus?: string | null): string {
  const normalized = normalizeCampus(campus).replace(/[^a-z0-9_-]/g, '_');
  return normalized.length >= 2 ? normalized.slice(0, 40) : 'futo';
}

export function toFirestoreValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFirestoreValue(v: any): any {
  if (!v || typeof v !== 'object') return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) {
    return Array.isArray(v.arrayValue?.values)
      ? v.arrayValue.values.map((item: any) => fromFirestoreValue(item))
      : [];
  }
  if ('mapValue' in v) {
    return fromFirestoreFields(v.mapValue?.fields || {});
  }
  return undefined;
}

export function fromFirestoreFields(fields: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

function getFirestoreDocRoot(): string {
  const cfg = getFirebaseProjectConfig();
  const projectId = cfg.projectId || 'pantheon-study';
  const dbId = cfg.firestoreDatabaseId || '(default)';
  return `projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents`;
}

export function getFirestoreRestBase(): string {
  return `https://firestore.googleapis.com/v1/${getFirestoreDocRoot()}`;
}

export async function firestoreRestGetDoc(
  collectionName: string,
  docId: string,
  firebaseIdToken: string
): Promise<(Record<string, any> & { id: string }) | null> {
  const base = getFirestoreRestBase();
  const url = `${base}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${firebaseIdToken}`,
    },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(
      `Firestore read failed (${collectionName}/${docId}): ${resp.status} ${errBody.slice(0, 180)}`
    );
  }
  const docJson: any = await resp.json();
  return {
    id: docId,
    ...fromFirestoreFields(docJson.fields || {}),
  };
}

export async function firestoreRestSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  firebaseIdToken: string,
  updateMaskFields?: string[]
): Promise<void> {
  const base = getFirestoreRestBase();
  const params = new URLSearchParams();
  if (Array.isArray(updateMaskFields) && updateMaskFields.length > 0) {
    for (const f of updateMaskFields) {
      params.append('updateMask.fieldPaths', f);
    }
  }
  const qs = params.toString();
  const url = `${base}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}${qs ? `?${qs}` : ''}`;
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${firebaseIdToken}`,
    },
    body: JSON.stringify({ fields }),
  });
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(
      `Firestore write failed (${collectionName}/${docId}): ${resp.status} ${errBody.slice(0, 180)}`
    );
  }
}

export async function firestoreRestRunQuery(
  collectionId: string,
  firebaseIdToken: string,
  campusFilter?: string,
  limit = 100
): Promise<Array<Record<string, any> & { id: string }>> {
  const base = getFirestoreRestBase();
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId }],
    limit,
  };
  if (campusFilter) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: 'At' },
        op: 'EQUAL',
        value: { stringValue: campusFilter },
      },
    };
  }
  const resp = await fetch(`${base}:runQuery`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${firebaseIdToken}`,
    },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(
      `Firestore query failed (${collectionId}): ${resp.status} ${errBody.slice(0, 180)}`
    );
  }
  const rows: any[] = await resp.json();
  const docs: Array<Record<string, any> & { id: string }> = [];
  for (const row of rows) {
    if (!row?.document?.name) continue;
    const nameParts = String(row.document.name).split('/');
    const id = nameParts[nameParts.length - 1] || '';
    docs.push({
      id,
      ...fromFirestoreFields(row.document.fields || {}),
    });
  }
  return docs;
}

export async function firestoreRestDeleteDoc(
  collectionName: string,
  docId: string,
  firebaseIdToken: string
): Promise<void> {
  const base = getFirestoreRestBase();
  const url = `${base}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const resp = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${firebaseIdToken}`,
    },
  });
  if (!resp.ok && resp.status !== 404) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(
      `Firestore delete failed (${collectionName}/${docId}): ${resp.status} ${errBody.slice(0, 180)}`
    );
  }
}

async function queryAllProposalsAsAdmin(
  admin: ScopeFeedAdminActor,
  idToken: string
): Promise<Array<Record<string, any> & { id: string }>> {
  const base = getFirestoreRestBase();

  if (!admin.isOverseer) {
    const cleanCampus = sanitizeFeedCampusId(admin.campus);
    const campusVariants = Array.from(
      new Set([cleanCampus, cleanCampus.toUpperCase(), normalizeCampus(admin.campus)])
    ).filter(Boolean);

    const runQueryBody = async (structuredQuery: Record<string, any>) => {
      const resp = await fetch(`${base}:runQuery`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ structuredQuery }),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`Level 4 proposal query failed: ${resp.status} ${errBody.slice(0, 200)}`);
      }
      const rows: any[] = await resp.json();
      const docs: Array<Record<string, any> & { id: string }> = [];
      for (const row of rows) {
        if (!row?.document?.name) continue;
        const parts = String(row.document.name).split('/');
        const id = parts[parts.length - 1] || '';
        docs.push({ id, ...fromFirestoreFields(row.document.fields || {}) });
      }
      return docs;
    };

    try {
      return await runQueryBody({
        from: [{ collectionId: 'mcp_proposals' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'At' },
            op: 'IN',
            value: {
              arrayValue: {
                values: campusVariants.map((c) => ({ stringValue: c })),
              },
            },
          },
        },
        limit: 2500,
      });
    } catch {
      return runQueryBody({
        from: [{ collectionId: 'mcp_proposals' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'At' },
            op: 'EQUAL',
            value: { stringValue: cleanCampus },
          },
        },
        limit: 2500,
      });
    }
  }

  // Level 5 Overseer: paginate across ALL campuses in deterministic __name__ order
  const allDocs: Array<Record<string, any> & { id: string }> = [];
  let cursorDocName: string | null = null;
  const pageSize = 400;

  for (let page = 0; page < 20; page++) {
    const structuredQuery: Record<string, any> = {
      from: [{ collectionId: 'mcp_proposals' }],
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: pageSize,
    };
    if (cursorDocName) {
      structuredQuery.startAt = {
        values: [{ referenceValue: cursorDocName }],
        before: false,
      };
    }

    const resp = await fetch(`${base}:runQuery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ structuredQuery }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`Level 5 proposal query failed: ${resp.status} ${errBody.slice(0, 200)}`);
    }
    const rows: any[] = await resp.json();
    let batchCount = 0;
    let lastName: string | null = null;
    for (const row of rows) {
      if (!row?.document?.name) continue;
      lastName = String(row.document.name);
      const parts = lastName.split('/');
      const id = parts[parts.length - 1] || '';
      allDocs.push({ id, ...fromFirestoreFields(row.document.fields || {}) });
      batchCount++;
    }
    if (batchCount < pageSize || !lastName) {
      break;
    }
    cursorDocName = lastName;
  }

  return allDocs;
}

async function batchCommitStagedProposals(
  feedHash: string,
  proposals: Array<Record<string, any> & { id: string }>,
  fallbackCampus: string,
  idToken: string
): Promise<number> {
  if (proposals.length === 0) return 0;

  const docRoot = getFirestoreDocRoot();
  const commitUrl = `https://firestore.googleapis.com/v1/${docRoot}:commit`;
  const MAX_WRITES_PER_COMMIT = 120;
  const MAX_BYTES_PER_COMMIT = 2_600_000;

  let currentWrites: any[] = [];
  let currentBytes = 0;
  let committed = 0;

  const flush = async () => {
    if (currentWrites.length === 0) return;
    const resp = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ writes: currentWrites }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(
        `Batch mirror commit failed (${feedHash.slice(0, 8)}): ${resp.status} ${errBody.slice(0, 220)}`
      );
    }
    committed += currentWrites.length;
    currentWrites = [];
    currentBytes = 0;
  };

  for (const raw of proposals) {
    const cleanId = String(raw.id || '').trim();
    if (!cleanId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanId)) continue;

    const status =
      raw.status === 'pending' || raw.status === 'approved' || raw.status === 'rejected'
        ? raw.status
        : 'pending';
    const campus = sanitizeFeedCampusId(raw.At || fallbackCampus);
    const courseId = String(raw.courseId || raw.proposedPayload?.courseId || '').trim() || 'unknown';

    const sanitized: Record<string, any> = {
      ...raw,
      id: cleanId,
      courseId,
      At: campus,
      status,
    };
    delete sanitized.lastEditedByTokenHash;

    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(sanitized)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }

    const writeOp = {
      update: {
        name: `${docRoot}/mcp_token_verifiers/${feedHash}/staged/${cleanId}`,
        fields,
      },
    };
    const opBytes = Buffer.byteLength(JSON.stringify(writeOp), 'utf8');

    if (
      currentWrites.length > 0 &&
      (currentWrites.length >= MAX_WRITES_PER_COMMIT ||
        currentBytes + opBytes > MAX_BYTES_PER_COMMIT)
    ) {
      await flush();
    }

    currentWrites.push(writeOp);
    currentBytes += opBytes;
  }

  await flush();
  return committed;
}

async function ensureCampusFeedRecord(
  campus: string,
  admin: ScopeFeedAdminActor,
  idToken: string,
  existingDoc?: (Record<string, any> & { id: string }) | null
): Promise<{
  campus: string;
  feedHash: string;
  createdNow: boolean;
  lastBackfilledAt?: string;
  lastBackfilledCount?: number;
}> {
  const cleanCampus = sanitizeFeedCampusId(campus);
  const existing =
    existingDoc !== undefined
      ? existingDoc
      : await firestoreRestGetDoc('mcp_scope_feeds', cleanCampus, idToken);

  if (existing && typeof existing.feedHash === 'string' && /^[a-f0-9]{64}$/.test(existing.feedHash)) {
    return {
      campus: cleanCampus,
      feedHash: existing.feedHash,
      createdNow: false,
      lastBackfilledAt: existing.lastBackfilledAt ? String(existing.lastBackfilledAt) : undefined,
      lastBackfilledCount:
        typeof existing.lastBackfilledCount === 'number' ? existing.lastBackfilledCount : undefined,
    };
  }

  const nowIso = new Date().toISOString();
  const feedHash = crypto.randomBytes(32).toString('hex');
  await firestoreRestSetDoc(
    'mcp_token_verifiers',
    feedHash,
    {
      tokenId: `feed_${cleanCampus}`,
      adminUid: admin.uid,
      adminLevel: admin.isOverseer ? '5' : '4',
      At: cleanCampus,
      isRevoked: false,
      isScopeFeed: true,
      createdAt: nowIso,
    },
    idToken
  );

  await firestoreRestSetDoc(
    'mcp_scope_feeds',
    cleanCampus,
    {
      campus: cleanCampus,
      feedHash,
      createdByUid: admin.uid,
      createdAt: nowIso,
    },
    idToken
  );

  return {
    campus: cleanCampus,
    feedHash,
    createdNow: true,
  };
}

// Track recently synced scopes/tokens in memory to keep repeated status polls near-zero reads/writes
const recentFeedSyncAtByScope = new Map<string, number>();
const lastFeedResultByScope = new Map<string, { result: SyncedFeedResult; expiresAt: number }>();
const stampedTokenSignatureCache = new Map<string, string>();
const syncInFlightByScope = new Map<string, Promise<SyncedFeedResult>>();

export async function ensureScopeFeedsSyncedForAdmin(
  admin: ScopeFeedAdminActor,
  idToken: string,
  options?: {
    forceBackfill?: boolean;
    skipTokenBackfill?: boolean;
    freshnessWindowMs?: number;
    newlyMintedTokenHash?: string;
  }
): Promise<SyncedFeedResult> {
  const cleanCampus = sanitizeFeedCampusId(admin.campus);
  const scopeKey = admin.isOverseer ? 'overseer:all' : `campus:${cleanCampus}`;
  const freshnessMs = options?.freshnessWindowMs ?? 15 * 60 * 1000;

  if (options?.forceBackfill) {
    recentFeedSyncAtByScope.delete(scopeKey);
    lastFeedResultByScope.delete(scopeKey);
    stampedTokenSignatureCache.clear();
  } else {
    const cachedResult = lastFeedResultByScope.get(scopeKey);
    if (cachedResult && cachedResult.expiresAt > Date.now()) {
      return cachedResult.result;
    }
  }

  const inFlight = syncInFlightByScope.get(scopeKey);
  if (inFlight && !options?.newlyMintedTokenHash) {
    return inFlight;
  }

  const run = async (): Promise<SyncedFeedResult> => {
    const existingFeedsByCampus = new Map<string, Record<string, any> & { id: string }>();

    if (admin.isOverseer) {
      const feedDocs = await firestoreRestRunQuery('mcp_scope_feeds', idToken, undefined, 200);
      for (const f of feedDocs) {
        existingFeedsByCampus.set(sanitizeFeedCampusId(f.campus || f.id), f);
      }
    } else {
      const single = await firestoreRestGetDoc('mcp_scope_feeds', cleanCampus, idToken);
      if (single) {
        existingFeedsByCampus.set(cleanCampus, single);
      }
    }

    const homeFeed = await ensureCampusFeedRecord(
      cleanCampus,
      admin,
      idToken,
      existingFeedsByCampus.get(cleanCampus) || null
    );
    if (homeFeed.createdNow) {
      existingFeedsByCampus.set(cleanCampus, {
        id: cleanCampus,
        campus: cleanCampus,
        feedHash: homeFeed.feedHash,
      });
    }

    const feedMap: Record<string, string> = {};
    for (const [c, docData] of existingFeedsByCampus.entries()) {
      if (typeof docData.feedHash === 'string' && /^[a-f0-9]{64}$/.test(docData.feedHash)) {
        feedMap[c] = docData.feedHash;
      }
    }
    feedMap[cleanCampus] = homeFeed.feedHash;

    const nowMs = Date.now();
    const lastMemorySync = recentFeedSyncAtByScope.get(scopeKey) || 0;
    const anyFeedNeedsInitialBackfill =
      homeFeed.createdNow ||
      Array.from(existingFeedsByCampus.values()).some((f) => !f.lastBackfilledAt);

    // Only run full proposal scan on initial setup or explicit admin forceBackfill
    const shouldRunBackfill = Boolean(options?.forceBackfill) || anyFeedNeedsInitialBackfill;

    let backfilledProposalsCount = 0;

    if (shouldRunBackfill) {
      const proposals = await queryAllProposalsAsAdmin(admin, idToken);
      const grouped = new Map<string, Array<Record<string, any> & { id: string }>>();
      grouped.set(cleanCampus, []);

      for (const p of proposals) {
        const c = sanitizeFeedCampusId(p.At || cleanCampus);
        const list = grouped.get(c) || [];
        list.push(p);
        grouped.set(c, list);
      }

      const nowIso = new Date().toISOString();
      for (const [c, list] of grouped.entries()) {
        const existingFeedDoc = existingFeedsByCampus.get(c) || null;
        const ensured = await ensureCampusFeedRecord(c, admin, idToken, existingFeedDoc);
        feedMap[c] = ensured.feedHash;

        // Commit if never backfilled, forced, or proposal count changed since last backfill
        const shouldCommitCampus =
          Boolean(options?.forceBackfill) ||
          ensured.createdNow ||
          !ensured.lastBackfilledAt ||
          ensured.lastBackfilledCount !== list.length;

        if (shouldCommitCampus && list.length > 0) {
          backfilledProposalsCount += await batchCommitStagedProposals(
            ensured.feedHash,
            list,
            c,
            idToken
          );
        }

        if (shouldCommitCampus || ensured.createdNow || !ensured.lastBackfilledAt) {
          await firestoreRestSetDoc(
            'mcp_scope_feeds',
            c,
            {
              lastBackfilledAt: nowIso,
              lastBackfilledCount: list.length,
              updatedAt: nowIso,
            },
            idToken,
            ['lastBackfilledAt', 'lastBackfilledCount', 'updatedAt']
          );
        }
      }

      recentFeedSyncAtByScope.set(scopeKey, Date.now());
    }

    let updatedTokenVerifiersCount = 0;
    const shouldCheckTokens =
      !options?.skipTokenBackfill &&
      (Boolean(options?.forceBackfill) ||
        Boolean(options?.newlyMintedTokenHash) ||
        nowMs - lastMemorySync > freshnessMs);

    if (shouldCheckTokens) {
      recentFeedSyncAtByScope.set(scopeKey, nowMs);
      const tokens = await firestoreRestRunQuery(
        'mcp_tokens',
        idToken,
        admin.isOverseer ? undefined : cleanCampus,
        250
      ).catch(() => []);

      const sortedMapEntries = Object.entries(feedMap).sort((a, b) => a[0].localeCompare(b[0]));
      const feedMapSignature = JSON.stringify(sortedMapEntries);

      for (const tok of tokens) {
        if (tok.isRevoked) continue;
        if (tok.expiresAt && new Date(String(tok.expiresAt)).getTime() <= Date.now()) continue;
        const tHash = String(tok.tokenHash || '').trim();
        if (!/^[a-f0-9]{64}$/.test(tHash)) continue;
        if (options?.newlyMintedTokenHash && tHash === options.newlyMintedTokenHash) continue;

        const tokCampus = sanitizeFeedCampusId(tok.At || cleanCampus);
        const tokCampusFeedHash = feedMap[tokCampus] || homeFeed.feedHash;
        const tokIsOverseer = String(tok.adminLevel || '4') === '5';

        // Level 4 admin cannot update a Level 5 token's campusFeedMap, and shouldn't downgrade it
        if (!admin.isOverseer && tokIsOverseer) continue;

        const desiredSig = tokIsOverseer
          ? `${tokCampusFeedHash}|${feedMapSignature}`
          : tokCampusFeedHash;

        if (stampedTokenSignatureCache.get(tHash) === desiredSig && !options?.forceBackfill) {
          continue;
        }

        const verifierDoc = await firestoreRestGetDoc('mcp_token_verifiers', tHash, idToken).catch(
          () => null
        );
        if (!verifierDoc || verifierDoc.isRevoked) continue;

        const currentHash = String(verifierDoc.campusFeedHash || '');
        const currentMapSig = verifierDoc.campusFeedMap
          ? JSON.stringify(
              Object.entries(verifierDoc.campusFeedMap).sort((a, b) => a[0].localeCompare(b[0]))
            )
          : '';

        const needsUpdate =
          currentHash !== tokCampusFeedHash || (tokIsOverseer && currentMapSig !== feedMapSignature);

        if (needsUpdate) {
          const patchPayload: Record<string, any> = {
            campusFeedHash: tokCampusFeedHash,
          };
          const maskFields = ['campusFeedHash'];
          if (tokIsOverseer) {
            patchPayload.campusFeedMap = feedMap;
            maskFields.push('campusFeedMap');
          }
          await firestoreRestSetDoc('mcp_token_verifiers', tHash, patchPayload, idToken, maskFields);
          updatedTokenVerifiersCount++;
        }

        stampedTokenSignatureCache.set(tHash, desiredSig);
      }
    }

    const result: SyncedFeedResult = {
      campusFeedHash: homeFeed.feedHash,
      ...(admin.isOverseer ? { campusFeedMap: feedMap } : {}),
      backfilledProposalsCount,
      updatedTokenVerifiersCount,
    };
    lastFeedResultByScope.set(scopeKey, {
      result: {
        campusFeedHash: result.campusFeedHash,
        ...(result.campusFeedMap ? { campusFeedMap: result.campusFeedMap } : {}),
        backfilledProposalsCount: 0,
        updatedTokenVerifiersCount: 0,
      },
      expiresAt: Date.now() + freshnessMs,
    });
    return result;
  };

  const promise = run().finally(() => {
    if (syncInFlightByScope.get(scopeKey) === promise) {
      syncInFlightByScope.delete(scopeKey);
    }
  });
  syncInFlightByScope.set(scopeKey, promise);
  return promise;
}
