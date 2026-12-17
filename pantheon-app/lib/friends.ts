import {
  collection,
  deleteDoc,
  doc,
  DocumentReference,
  DocumentSnapshot,
  getDoc,
  getDocFromServer,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db } from './firebase';

const PLACEHOLDER_DM_MESSAGES = new Set([
  '',
  'chat started',
  'friendship establish',
  'friendship established',
]);

function cleanUid(uid: string | undefined | null): string {
  return String(uid || '').trim();
}

async function getDocServerFirst(ref: DocumentReference): Promise<DocumentSnapshot> {
  try {
    return await getDocFromServer(ref);
  } catch (err: any) {
    const code = String(err?.code || '');
    // Fallback to local cache only when offline/unavailable
    if (code === 'unavailable' || code === 'failed-precondition' || !code) {
      return await getDoc(ref);
    }
    throw err;
  }
}

export function sortedPair(uidA: string, uidB: string): [string, string] {
  const a = cleanUid(uidA);
  const b = cleanUid(uidB);
  return a < b ? [a, b] : [b, a];
}

export function getFriendRequestDocId(uidA: string, uidB: string): string {
  const [a, b] = sortedPair(uidA, uidB);
  return `req_${a}_${b}`;
}

export function getFriendshipDocId(uidA: string, uidB: string): string {
  const [a, b] = sortedPair(uidA, uidB);
  return `friend_${a}_${b}`;
}

export function getDmChatDocId(uidA: string, uidB: string): string {
  const [a, b] = sortedPair(uidA, uidB);
  return `dm_${a}_${b}`;
}

export function pickPrimaryDmChat<
  T extends { id: string; lastMessage?: string; lastUpdatedAt?: string; createdAt?: string }
>(chats: T[]): T | null {
  if (!chats || chats.length === 0) return null;
  const sorted = [...chats].sort((a, b) => {
    const aMsg = (a.lastMessage || '').trim().toLowerCase();
    const bMsg = (b.lastMessage || '').trim().toLowerCase();
    const aHasRealMsg = !PLACEHOLDER_DM_MESSAGES.has(aMsg);
    const bHasRealMsg = !PLACEHOLDER_DM_MESSAGES.has(bMsg);
    if (aHasRealMsg !== bHasRealMsg) return aHasRealMsg ? -1 : 1;

    const aTime = new Date(a.lastUpdatedAt || a.createdAt || 0).getTime() || 0;
    const bTime = new Date(b.lastUpdatedAt || b.createdAt || 0).getTime() || 0;
    if (aTime !== bTime) return bTime - aTime;

    const aIsDet = a.id.startsWith('dm_');
    const bIsDet = b.id.startsWith('dm_');
    if (aIsDet !== bIsDet) return aIsDet ? -1 : 1;
    return 0;
  });
  return sorted[0];
}

export function deduplicateDmChats<
  T extends {
    id: string;
    type?: string;
    uids?: string[];
    lastMessage?: string;
    lastUpdatedAt?: string;
    createdAt?: string;
  }
>(chats: T[], currentUid: string): T[] {
  const cleanCurrent = cleanUid(currentUid);
  const nonDm: T[] = [];
  const dmByOtherUid = new Map<string, T[]>();

  for (const chat of chats) {
    if (chat.type !== 'dm') {
      nonDm.push(chat);
      continue;
    }
    const otherUid = (chat.uids || []).find((id) => id !== cleanCurrent);
    if (!otherUid) continue;
    const list = dmByOtherUid.get(otherUid) || [];
    list.push(chat);
    dmByOtherUid.set(otherUid, list);
  }

  const dedupedDms: T[] = [];
  for (const [, group] of dmByOtherUid) {
    const winner = pickPrimaryDmChat(group);
    if (winner) dedupedDms.push(winner);
  }

  return [...nonDm, ...dedupedDms];
}

export async function getOrCreateDmChat(
  currentUid: string,
  otherUid: string,
  initialMessage = 'Chat started'
): Promise<{ id: string; created: boolean; data: any }> {
  const me = cleanUid(currentUid);
  const other = cleanUid(otherUid);
  if (!me || !other || me === other) {
    throw new Error('Invalid DM participant.');
  }

  const dmId = getDmChatDocId(me, other);
  const dmRef = doc(db, 'chats', dmId);

  // Check deterministic doc on server first so persistentLocalCache cannot miss an existing DM
  const existingDoc = await getDocServerFirst(dmRef).catch(() => null);
  if (existingDoc && existingDoc.exists()) {
    return {
      id: existingDoc.id,
      created: false,
      data: { id: existingDoc.id, ...existingDoc.data() },
    };
  }

  const q = query(collection(db, 'chats'), where('uids', 'array-contains', me));
  const snap = await getDocs(q).catch(() => null);
  const existingDms = snap
    ? snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((d) => d.type === 'dm' && Array.isArray(d.uids) && d.uids.includes(other))
    : [];

  const primary = pickPrimaryDmChat(existingDms);
  if (primary) {
    return { id: primary.id, created: false, data: primary };
  }

  const now = new Date().toISOString();
  const payload = {
    type: 'dm' as const,
    uids: sortedPair(me, other),
    lastMessage: initialMessage,
    lastSenderId: me,
    createdAt: now,
    lastUpdatedAt: now,
  };

  try {
    await setDoc(dmRef, payload);
    return { id: dmId, created: true, data: { id: dmId, ...payload } };
  } catch (err) {
    // Recover cleanly if the other participant created the deterministic DM simultaneously
    const retryDoc = await getDocServerFirst(dmRef).catch(() => null);
    if (retryDoc && retryDoc.exists()) {
      return {
        id: retryDoc.id,
        created: false,
        data: { id: retryDoc.id, ...retryDoc.data() },
      };
    }
    throw err;
  }
}

export async function sendFriendRequest({
  fromUid,
  fromName,
  fromPhoto,
  toUid,
}: {
  fromUid: string;
  fromName: string;
  fromPhoto?: string;
  toUid: string;
}): Promise<{
  status: 'sent' | 'already_friends' | 'already_sent' | 'already_received' | 'declined';
  requestId: string;
}> {
  const cleanFrom = cleanUid(fromUid);
  const cleanTo = cleanUid(toUid);
  if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) {
    throw new Error('Invalid friend request target.');
  }

  const detFriendshipId = getFriendshipDocId(cleanFrom, cleanTo);
  const detFriendshipSnap = await getDocServerFirst(doc(db, 'friendships', detFriendshipId)).catch(() => null);
  if (detFriendshipSnap && detFriendshipSnap.exists()) {
    return { status: 'already_friends', requestId: detFriendshipSnap.id };
  }

  const fQuery = query(collection(db, 'friendships'), where('uids', 'array-contains', cleanFrom));
  const fSnap = await getDocs(fQuery);
  const existingFriendship = fSnap.docs.find((d) => (d.data().uids || []).includes(cleanTo));
  if (existingFriendship) {
    return { status: 'already_friends', requestId: existingFriendship.id };
  }

  const [sentSnap, recvSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', cleanFrom),
        where('toUid', '==', cleanTo),
        where('status', '==', 'pending')
      )
    ),
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', cleanTo),
        where('toUid', '==', cleanFrom),
        where('status', '==', 'pending')
      )
    ),
  ]);

  if (!sentSnap.empty) {
    return { status: 'already_sent', requestId: sentSnap.docs[0].id };
  }
  if (!recvSnap.empty) {
    return { status: 'already_received', requestId: recvSnap.docs[0].id };
  }

  const reqId = getFriendRequestDocId(cleanFrom, cleanTo);
  const reqRef = doc(db, 'friend_requests', reqId);
  const existingReqDoc = await getDocServerFirst(reqRef).catch(() => getDoc(reqRef));

  if (existingReqDoc.exists()) {
    const data = existingReqDoc.data();
    if (data.status === 'pending') {
      return {
        status: data.fromUid === cleanFrom ? 'already_sent' : 'already_received',
        requestId: reqId,
      };
    }
    if ((data.status === 'declined' || data.status === 'rejected') && data.fromUid === cleanFrom) {
      return { status: 'declined', requestId: reqId };
    }
    if (data.toUid === cleanFrom) {
      await deleteDoc(reqRef).catch(() => {});
    }
  }

  await setDoc(reqRef, {
    fromUid: cleanFrom,
    fromName: fromName || 'Student',
    fromPhoto: fromPhoto || '',
    toUid: cleanTo,
    status: 'pending',
    createdAt: new Date().toISOString(),
  });

  return { status: 'sent', requestId: reqId };
}

export async function cancelFriendRequest({
  currentUid,
  toUid,
  requestId,
}: {
  currentUid: string;
  toUid: string;
  requestId?: string;
}): Promise<void> {
  const cleanCurrent = cleanUid(currentUid);
  const cleanTo = cleanUid(toUid);
  if (!cleanCurrent || !cleanTo) return;

  const sentSnap = await getDocs(
    query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', cleanCurrent),
      where('toUid', '==', cleanTo)
    )
  );
  const idsToDelete = new Set<string>();
  if (requestId) idsToDelete.add(requestId.trim());
  sentSnap.docs.forEach((d) => idsToDelete.add(d.id));

  await Promise.all(
    Array.from(idsToDelete).map((id) => deleteDoc(doc(db, 'friend_requests', id)).catch(() => {}))
  );
}

export async function acceptFriendRequest({
  currentUid,
  fromUid,
  requestId,
}: {
  currentUid: string;
  fromUid: string;
  requestId?: string;
}): Promise<{ friendshipId: string; chatId: string }> {
  const cleanCurrent = cleanUid(currentUid);
  const cleanFrom = cleanUid(fromUid);
  if (!cleanCurrent || !cleanFrom || cleanCurrent === cleanFrom) {
    throw new Error('Invalid friend request user ID.');
  }

  const now = new Date().toISOString();
  const pair = sortedPair(cleanCurrent, cleanFrom);
  const detFriendshipId = getFriendshipDocId(cleanCurrent, cleanFrom);
  const detFriendshipRef = doc(db, 'friendships', detFriendshipId);

  // Check deterministic friendship on server first to avoid illegal update on persistentLocalCache miss
  let friendshipId: string | undefined;
  const detFriendshipSnap = await getDocServerFirst(detFriendshipRef).catch(() => null);
  if (detFriendshipSnap && detFriendshipSnap.exists()) {
    friendshipId = detFriendshipSnap.id;
  } else {
    const fQuery = query(collection(db, 'friendships'), where('uids', 'array-contains', cleanCurrent));
    const fSnap = await getDocs(fQuery).catch(() => null);
    const existingFriendship = fSnap?.docs.find((d) => (d.data().uids || []).includes(cleanFrom));
    friendshipId = existingFriendship?.id;
  }

  if (!friendshipId) {
    friendshipId = detFriendshipId;
    try {
      await setDoc(detFriendshipRef, {
        uids: pair,
        createdAt: now,
      });
    } catch (err) {
      // Recover if friendship already exists on server due to concurrent accept or stale cache
      const retrySnap = await getDocServerFirst(detFriendshipRef).catch(() => null);
      if (!retrySnap || !retrySnap.exists()) {
        throw err;
      }
    }
  }

  // Ensure DM chat exists (recoverable if another process created it simultaneously)
  let chatId = getDmChatDocId(cleanCurrent, cleanFrom);
  try {
    const dmRes = await getOrCreateDmChat(cleanCurrent, cleanFrom, 'Friendship established');
    chatId = dmRes.id;
  } catch (dmErr) {
    console.warn('DM creation failed after establishing friendship, retrying lookup:', dmErr);
    const fallbackSnap = await getDocServerFirst(doc(db, 'chats', chatId)).catch(() => null);
    if (!fallbackSnap || !fallbackSnap.exists()) {
      // Do not fail accepting the friendship itself if chat setup hit a transient network hiccup;
      // chat-room creates the DM room automatically when opened.
      chatId = '';
    }
  }

  const [inboundSnap, outboundSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', cleanFrom),
        where('toUid', '==', cleanCurrent)
      )
    ).catch(() => null),
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', cleanCurrent),
        where('toUid', '==', cleanFrom)
      )
    ).catch(() => null),
  ]);

  const inboundIds = new Set<string>();
  const allIdsToDelete = new Set<string>();
  const cleanReqId = requestId?.trim();
  if (cleanReqId) {
    inboundIds.add(cleanReqId);
    allIdsToDelete.add(cleanReqId);
  }
  const detReqId = getFriendRequestDocId(cleanCurrent, cleanFrom);
  allIdsToDelete.add(detReqId);

  inboundSnap?.docs.forEach((d) => {
    inboundIds.add(d.id);
    allIdsToDelete.add(d.id);
  });
  outboundSnap?.docs.forEach((d) => allIdsToDelete.add(d.id));

  await Promise.all(
    Array.from(allIdsToDelete).map(async (id) => {
      const ref = doc(db, 'friend_requests', id);
      try {
        await deleteDoc(ref);
      } catch {
        // Fallback: rules allow toUid to update pending request status to 'accepted'
        if (inboundIds.has(id) || id === detReqId) {
          await updateDoc(ref, { status: 'accepted' }).catch(() => {});
        }
      }
    })
  );

  return { friendshipId, chatId };
}

export async function rejectFriendRequest({
  currentUid,
  fromUid,
  requestId,
}: {
  currentUid: string;
  fromUid: string;
  requestId?: string;
}): Promise<void> {
  const cleanCurrent = cleanUid(currentUid);
  const cleanFrom = cleanUid(fromUid);
  if (!cleanCurrent || !cleanFrom) return;

  const inboundSnap = await getDocs(
    query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', cleanFrom),
      where('toUid', '==', cleanCurrent)
    )
  ).catch(() => null);

  const idsToDelete = new Set<string>();
  if (requestId?.trim()) idsToDelete.add(requestId.trim());
  inboundSnap?.docs.forEach((d) => idsToDelete.add(d.id));

  await Promise.all(
    Array.from(idsToDelete).map(async (id) => {
      const ref = doc(db, 'friend_requests', id);
      try {
        await deleteDoc(ref);
      } catch {
        await updateDoc(ref, { status: 'declined' }).catch(() => {});
      }
    })
  );
}

