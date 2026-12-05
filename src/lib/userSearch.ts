import { collection, getDocs, limit, query, where } from 'firebase/firestore';
import { auth, db } from '../firebase';
import { UserProfile } from '../types';

const USER_POOL_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
const USER_POOL_LIMIT = 1000;

let cachedUsers: UserProfile[] | null = null;
let cachedAt = 0;
let inFlightPoolPromise: Promise<UserProfile[]> | null = null;

async function getUserPool(): Promise<UserProfile[]> {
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
      const users = snap.docs.map((docSnap) => ({ uid: docSnap.id, ...docSnap.data() } as UserProfile));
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
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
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

  // 1. Direct edit distance against target or sliding windows inside longer target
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

  // 2. Bigram similarity for transposed / partial spellings
  if (qCompact.length >= 4) {
    const dice = bigramSimilarity(qCompact, target);
    if (dice >= 0.48) {
      bestScore = Math.max(bestScore, Math.round(200 + dice * 180));
    }
  }

  // 3. Ordered subsequence for abbreviated queries (e.g. "jdoe" -> "johndoe")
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

export function scoreUserMatch(user: UserProfile, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (q.length < 2) return 0;

  const qCompact = q.replace(/[^a-z0-9]/g, '');
  const tokens = q.split(/\s+/).filter(Boolean);

  const usernameRaw = (user.username || '').trim();
  const usernameLower = (user.username_lower || usernameRaw).toLowerCase().trim();
  const usernameCompact = usernameLower.replace(/[^a-z0-9]/g, '');
  const usernameWords = usernameLower.split(/[\s._-]+/).filter(Boolean);

  const studentId = (user.studentId || '').toLowerCase().trim();
  const emailLocal = (user.email || '').split('@')[0].toLowerCase().trim();
  const department = (user.department || '').toLowerCase().trim();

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

  // 3. Word-boundary prefix matches (e.g., "ugo" in "Success Ugo")
  if (usernameWords.some((word) => word.startsWith(q) || (qCompact.length >= 2 && word.startsWith(qCompact)))) {
    return 740;
  }

  // 4. Substring (contains) matches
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

  // 5. Multi-token match across username / department / studentId
  if (tokens.length > 1) {
    const combinedHaystack = `${usernameLower} ${department} ${studentId} ${emailLocal}`;
    if (tokens.every((t) => combinedHaystack.includes(t))) {
      return 520;
    }
  }

  // 6. Fuzzy / approximate matches (handles typos & non-100% matches)
  let bestFuzzy = fuzzyMatchScore(qCompact, usernameCompact);
  for (const word of usernameWords) {
    const wordCompact = word.replace(/[^a-z0-9]/g, '');
    if (wordCompact.length >= 3) {
      bestFuzzy = Math.max(bestFuzzy, fuzzyMatchScore(qCompact, wordCompact));
    }
  }
  if (emailLocal.length >= 3) {
    bestFuzzy = Math.max(bestFuzzy, Math.round(fuzzyMatchScore(qCompact, emailLocal.replace(/[^a-z0-9]/g, '')) * 0.9));
  }

  // Also check each search token individually if multi-word query had a typo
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

export async function searchUsers(rawQuery: string, maxResults = 10): Promise<UserProfile[]> {
  const trimmed = rawQuery.trim();
  if (trimmed.length < 2) return [];
  if (!auth.currentUser) return [];

  const lower = trimmed.toLowerCase();
  const title = toTitleCaseVariant(trimmed);
  const usersRef = collection(db, 'users');

  // Run targeted Firestore prefix queries + cached pool in parallel so we handle
  // both large collections (exact/prefix via Firestore) and fuzzy/substring matches.
  const prefixQueries = [
    getDocs(
      query(
        usersRef,
        where('username_lower', '>=', lower),
        where('username_lower', '<=', lower + '\uf8ff'),
        limit(25)
      )
    ).catch(() => null),
    getDocs(
      query(
        usersRef,
        where('username', '>=', lower),
        where('username', '<=', lower + '\uf8ff'),
        limit(15)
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
          limit(15)
        )
      ).catch(() => null)
    );
  }

  if (trimmed !== lower && trimmed !== title) {
    prefixQueries.push(
      getDocs(
        query(
          usersRef,
          where('username', '>=', trimmed),
          where('username', '<=', trimmed + '\uf8ff'),
          limit(15)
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

  const candidateMap = new Map<string, UserProfile>();
  for (const user of poolUsers || []) {
    if (user.uid) {
      candidateMap.set(user.uid, user);
    }
  }
  for (const snap of prefixSnapshots) {
    if (!snap) continue;
    for (const docSnap of snap.docs) {
      candidateMap.set(docSnap.id, { uid: docSnap.id, ...docSnap.data() } as UserProfile);
    }
  }

  const scored: Array<{ user: UserProfile; score: number }> = [];
  for (const user of candidateMap.values()) {
    const score = scoreUserMatch(user, trimmed);
    if (score > 0) {
      scored.push({ user, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.user.username || '').localeCompare(b.user.username || '', undefined, {
      sensitivity: 'base',
    });
  });

  return scored.slice(0, maxResults).map((entry) => entry.user);
}
