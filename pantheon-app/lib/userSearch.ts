import { collection, getDocs, limit, query, where } from 'firebase/firestore';
import { auth, db } from './firebase';

const USER_POOL_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
const USER_POOL_LIMIT = 1000;

export interface SearchableUser {
  id: string;
  uid: string;
  username?: string;
  username_lower?: string;
  name?: string;
  studentId?: string;
  email?: string;
  department?: string;
  academicLevel?: string;
  photoURL?: string;
  At?: string;
  [key: string]: any;
}

let cachedUsers: SearchableUser[] | null = null;
let cachedAt = 0;
let inFlightPoolPromise: Promise<SearchableUser[]> | null = null;

async function getUserPool(): Promise<SearchableUser[]> {
  const now = Date.now();
  if (cachedUsers && now - cachedAt < USER_POOL_CACHE_TTL_MS) {
    return cachedUsers;
  }

  if (inFlightPoolPromise) {
    return inFlightPoolPromise;
  }

  inFlightPoolPromise = (async () => {
    try {
      const snap = await getDocs(query(collection(db, 'users'), limit(USER_POOL_LIMIT)));
      const users = snap.docs.map((docSnap) => {
        const data = docSnap.data() as Record<string, any>;
        return {
          ...data,
          id: docSnap.id,
          uid: data.uid || docSnap.id,
        } as SearchableUser;
      });
      cachedUsers = users;
      cachedAt = Date.now();
      return users;
    } finally {
      inFlightPoolPromise = null;
    }
  })();

  return inFlightPoolPromise;
}

export function clearUserSearchCache() {
  cachedUsers = null;
  cachedAt = 0;
}

function matchesCampus(user: SearchableUser, campus?: string): boolean {
  const normalizedCampus = (campus || '').trim().toLowerCase();
  if (!normalizedCampus) return true;
  const userCampus = String(user.At || '').trim().toLowerCase();
  // Preserve visibility for legacy user records missing the At field while filtering strictly when At is set
  return !userCampus || userCampus === normalizedCampus;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const charA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const temp = prev;
    prev = curr;
    curr = temp;
  }

  return prev[n];
}

function bigramSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }

  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      matches++;
      bigramsA.set(bg, count - 1);
    }
  }

  return (2 * matches) / (a.length - 1 + (b.length - 1));
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (needle[i] === haystack[j]) {
      i++;
    }
  }
  return i === needle.length;
}

function maxAllowedEditDistance(len: number): number {
  if (len <= 2) return 0;
  if (len <= 4) return 1;
  if (len <= 7) return 2;
  return Math.min(3, Math.floor(len * 0.35));
}

function fuzzyMatchScore(qCompact: string, target: string): number {
  if (!qCompact || qCompact.length < 3 || !target) return 0;

  const maxDist = maxAllowedEditDistance(qCompact.length);
  let bestScore = 0;

  if (Math.abs(target.length - qCompact.length) <= maxDist) {
    const dist = levenshteinDistance(qCompact, target);
    if (dist <= maxDist) {
      const sim = 1 - dist / Math.max(qCompact.length, target.length);
      if (sim >= 0.55) {
        bestScore = Math.max(bestScore, Math.round(300 + sim * 150));
      }
    }
  }

  if (target.length > qCompact.length) {
    const minWin = Math.max(3, qCompact.length - 1);
    const maxWin = Math.min(target.length, qCompact.length + 1);
    for (let winLen = minWin; winLen <= maxWin; winLen++) {
      for (let start = 0; start <= target.length - winLen; start++) {
        const sub = target.slice(start, start + winLen);
        const dist = levenshteinDistance(qCompact, sub);
        if (dist <= maxDist) {
          const sim = 1 - dist / Math.max(qCompact.length, sub.length);
          if (sim >= 0.6) {
            const startBonus = start === 0 ? 40 : 0;
            bestScore = Math.max(bestScore, Math.round(280 + sim * 140 + startBonus));
          }
        }
      }
    }
  }

  if (qCompact.length >= 4) {
    const dice = bigramSimilarity(qCompact, target);
    if (dice >= 0.48) {
      bestScore = Math.max(bestScore, Math.round(200 + dice * 180));
    }
  }

  if (
    qCompact.length >= 3 &&
    target.length <= qCompact.length * 2.5 &&
    qCompact[0] === target[0] &&
    isOrderedSubsequence(qCompact, target)
  ) {
    const ratio = qCompact.length / target.length;
    bestScore = Math.max(bestScore, Math.round(180 + ratio * 140));
  }

  return bestScore;
}

export function scoreUserMatch(user: SearchableUser, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 0;

  const qCompact = q.replace(/[^a-z0-9]/g, '');
  const tokens = q.split(/\s+/).filter(Boolean);

  const usernameRaw = (user.username || user.name || '').trim();
  const usernameLower = (user.username_lower || usernameRaw).toLowerCase().trim();
  const usernameCompact = usernameLower.replace(/[^a-z0-9]/g, '');
  const usernameWords = usernameLower.split(/[\s._-]+/).filter(Boolean);

  const studentId = (user.studentId || '').toLowerCase().trim();
  const emailLocal = (user.email || '').split('@')[0].toLowerCase().trim();
  const department = (user.department || '').toLowerCase().trim();

  // Single-character queries only check prefix/word-start to keep results clean
  if (q.length === 1) {
    if (usernameLower.startsWith(q)) return 820;
    if (usernameWords.some((w) => w.startsWith(q))) return 700;
    if (studentId.startsWith(q)) return 600;
    if (department.startsWith(q)) return 400;
    return 0;
  }

  // 1. Exact matches
  if (usernameLower === q || (qCompact && usernameCompact === qCompact) || studentId === q) {
    return 1000;
  }

  // 2. Prefix matches (case-insensitive)
  if (usernameLower.startsWith(q) || (qCompact.length >= 2 && usernameCompact.startsWith(qCompact))) {
    return 860 - Math.min(usernameLower.length, 40);
  }
  if (studentId.startsWith(q)) {
    return 840;
  }

  // 3. Word-boundary prefix matches (e.g. "ugo" in "Success Ugo")
  if (usernameWords.some((word) => word.startsWith(q) || (qCompact.length >= 2 && word.startsWith(qCompact)))) {
    return 740;
  }

  // 4. Substring (contains) matches on username / studentId / email
  const idx = usernameLower.indexOf(q);
  if (idx !== -1) {
    return 640 - Math.min(idx * 2, 60);
  }
  if (qCompact.length >= 2) {
    const compactIdx = usernameCompact.indexOf(qCompact);
    if (compactIdx !== -1) {
      return 610 - Math.min(compactIdx * 2, 60);
    }
  }
  if (studentId.includes(q)) {
    return 580;
  }
  if (emailLocal && emailLocal.includes(q)) {
    return 500;
  }

  // 5. Multi-token match across username / department / studentId / email
  if (tokens.length > 1) {
    const combinedHaystack = `${usernameLower} ${department} ${studentId} ${emailLocal}`;
    if (tokens.every((t) => combinedHaystack.includes(t))) {
      return 520;
    }
  }

  // 6. Department match (prefix or substring)
  if (department) {
    if (department.startsWith(q)) return 420;
    if (department.includes(q)) return 350;
  }

  // 7. Fuzzy / approximate matches (handles typos & partial spellings)
  let bestFuzzy = fuzzyMatchScore(qCompact, usernameCompact);
  for (const word of usernameWords) {
    const wordCompact = word.replace(/[^a-z0-9]/g, '');
    if (wordCompact.length >= 3) {
      bestFuzzy = Math.max(bestFuzzy, fuzzyMatchScore(qCompact, wordCompact));
    }
  }
  if (emailLocal.length >= 3) {
    bestFuzzy = Math.max(
      bestFuzzy,
      Math.round(fuzzyMatchScore(qCompact, emailLocal.replace(/[^a-z0-9]/g, '')) * 0.9)
    );
  }

  if (bestFuzzy === 0 && tokens.length > 1) {
    let tokenSum = 0;
    let matchedTokens = 0;
    for (const token of tokens) {
      const tokenCompact = token.replace(/[^a-z0-9]/g, '');
      if (tokenCompact.length < 2) continue;
      if (usernameCompact.includes(tokenCompact) || studentId.includes(tokenCompact)) {
        tokenSum += 320;
        matchedTokens++;
      } else {
        const fScore = fuzzyMatchScore(tokenCompact, usernameCompact);
        if (fScore > 0) {
          tokenSum += fScore;
          matchedTokens++;
        }
      }
    }
    if (matchedTokens === tokens.length && matchedTokens > 0) {
      bestFuzzy = Math.round(tokenSum / matchedTokens);
    }
  }

  return bestFuzzy;
}

function toTitleCaseVariant(term: string): string {
  return term
    .split(/\s+/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1).toLowerCase() : ''))
    .join(' ');
}

export async function getInitialStudentDirectory(options?: {
  campus?: string;
  excludeUids?: Set<string>;
  limitCount?: number;
}): Promise<SearchableUser[]> {
  if (!auth.currentUser) return [];
  const exclude = options?.excludeUids;
  const maxItems = options?.limitCount ?? 60;

  const pool = await getUserPool();
  const filtered = pool.filter(
    (u) => (!exclude || !exclude.has(u.id)) && matchesCampus(u, options?.campus)
  );

  filtered.sort((a, b) =>
    (a.username || a.name || '').localeCompare(b.username || b.name || '', undefined, {
      sensitivity: 'base',
    })
  );

  return filtered.slice(0, maxItems);
}

export async function searchUsers(
  rawQuery: string,
  options?: {
    campus?: string;
    excludeUids?: Set<string>;
    maxResults?: number;
  }
): Promise<SearchableUser[]> {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  if (!auth.currentUser) return [];

  const maxResults = options?.maxResults ?? 40;
  const exclude = options?.excludeUids;
  const lower = trimmed.toLowerCase();
  const title = toTitleCaseVariant(trimmed);
  const upper = trimmed.toUpperCase();
  const usersRef = collection(db, 'users');

  // Run targeted Firestore prefix queries + cached pool in parallel so we handle
  // both large userbases (>1000 accounts via exact/prefix queries) and fuzzy/substring matches.
  const prefixQueries = [
    getDocs(
      query(
        usersRef,
        where('username_lower', '>=', lower),
        where('username_lower', '<=', lower + '\uf8ff'),
        limit(30)
      )
    ).catch(() => null),
    getDocs(
      query(
        usersRef,
        where('username', '>=', lower),
        where('username', '<=', lower + '\uf8ff'),
        limit(20)
      )
    ).catch(() => null),
    getDocs(
      query(
        usersRef,
        where('studentId', '>=', trimmed),
        where('studentId', '<=', trimmed + '\uf8ff'),
        limit(15)
      )
    ).catch(() => null),
  ];

  if (title !== lower) {
    prefixQueries.push(
      getDocs(
        query(
          usersRef,
          where('username', '>=', title),
          where('username', '<=', title + '\uf8ff'),
          limit(20)
        )
      ).catch(() => null)
    );
  }

  if (upper !== lower && upper !== title) {
    prefixQueries.push(
      getDocs(
        query(
          usersRef,
          where('username', '>=', upper),
          where('username', '<=', upper + '\uf8ff'),
          limit(15)
        )
      ).catch(() => null)
    );
  }

  if (trimmed !== lower && trimmed !== title && trimmed !== upper) {
    prefixQueries.push(
      getDocs(
        query(
          usersRef,
          where('username', '>=', trimmed),
          where('username', '<=', trimmed + '\uf8ff'),
          limit(20)
        )
      ).catch(() => null)
    );
  }

  if (trimmed.length >= 2) {
    prefixQueries.push(
      getDocs(
        query(
          usersRef,
          where('department', '>=', title),
          where('department', '<=', title + '\uf8ff'),
          limit(20)
        )
      ).catch(() => null)
    );
  }

  let poolError: unknown = null;
  const [poolUsers, ...prefixSnapshots] = await Promise.all([
    getUserPool().catch((err) => {
      poolError = err;
      return null;
    }),
    ...prefixQueries,
  ]);

  if (poolUsers === null && prefixSnapshots.every((snap) => snap === null)) {
    throw poolError || new Error('Unable to search users');
  }

  const candidateMap = new Map<string, SearchableUser>();
  for (const user of poolUsers || []) {
    if (user.id) {
      candidateMap.set(user.id, user);
    }
  }
  for (const snap of prefixSnapshots) {
    if (!snap) continue;
    for (const docSnap of snap.docs) {
      const data = docSnap.data() as Record<string, any>;
      candidateMap.set(docSnap.id, {
        ...data,
        id: docSnap.id,
        uid: data.uid || docSnap.id,
      } as SearchableUser);
    }
  }

  const scored: Array<{ user: SearchableUser; score: number }> = [];
  for (const user of candidateMap.values()) {
    if (exclude && exclude.has(user.id)) continue;
    if (!matchesCampus(user, options?.campus)) continue;

    const score = scoreUserMatch(user, trimmed);
    if (score > 0) {
      scored.push({ user, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.user.username || a.user.name || '').localeCompare(
      b.user.username || b.user.name || '',
      undefined,
      { sensitivity: 'base' }
    );
  });

  return scored.slice(0, maxResults).map((entry) => entry.user);
}
