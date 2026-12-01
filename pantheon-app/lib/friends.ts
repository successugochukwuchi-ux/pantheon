import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  where,
} from 'firebase/firestore';
import { db } from './firebase';

const PLACEHOLDER_DM_MESSAGES = new Set([
  '',
  'chat started',
  'friendship establish',
  'friendship established',
]);

export function sortedPair(uidA: string, uidB: string): [string, string] {
  return uidA < uidB ? [uidA, uidB] : [uidB, uidA];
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
  const nonDm: T[] = [];
  const dmByOtherUid = new Map<string, T[]>();

  for (const chat of chats) {
    if (chat.type !== 'dm') {
      nonDm.push(chat);
      continue;
    }
    const otherUid = (chat.uids || []).find((id) => id !== currentUid);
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
  const q = query(collection(db, 'chats'), where('uids', 'array-contains', currentUid));
  const snap = await getDocs(q);
  const existingDms = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as any) }))
    .filter((d) => d.type === 'dm' && Array.isArray(d.uids) && d.uids.includes(otherUid));

  const primary = pickPrimaryDmChat(existingDms);
  if (primary) {
    return { id: primary.id, created: false, data: primary };
  }

  const dmId = getDmChatDocId(currentUid, otherUid);
  const dmRef = doc(db, 'chats', dmId);
  const existingDoc = await getDoc(dmRef);
  if (existingDoc.exists()) {
    return {
      id: existingDoc.id,
      created: false,
      data: { id: existingDoc.id, ...existingDoc.data() },
    };
  }

  const now = new Date().toISOString();
  const payload = {
    type: 'dm' as const,
    uids: sortedPair(currentUid, otherUid),
    lastMessage: initialMessage,
    lastSenderId: currentUid,
    createdAt: now,
    lastUpdatedAt: now,
  };
  await setDoc(dmRef, payload);

  return { id: dmId, created: true, data: { id: dmId, ...payload } };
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
  if (!fromUid || !toUid || fromUid === toUid) {
    throw new Error('Invalid friend request target.');
  }

  const fQuery = query(collection(db, 'friendships'), where('uids', 'array-contains', fromUid));
  const fSnap = await getDocs(fQuery);
  const existingFriendship = fSnap.docs.find((d) => (d.data().uids || []).includes(toUid));
  if (existingFriendship) {
    return { status: 'already_friends', requestId: existingFriendship.id };
  }

  const [sentSnap, recvSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', fromUid),
        where('toUid', '==', toUid),
        where('status', '==', 'pending')
      )
    ),
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', toUid),
        where('toUid', '==', fromUid),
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

  const reqId = getFriendRequestDocId(fromUid, toUid);
  const reqRef = doc(db, 'friend_requests', reqId);
  const existingReqDoc = await getDoc(reqRef);

  if (existingReqDoc.exists()) {
    const data = existingReqDoc.data();
    if (data.status === 'pending') {
      return {
        status: data.fromUid === fromUid ? 'already_sent' : 'already_received',
        requestId: reqId,
      };
    }
    if (data.status === 'declined' && data.fromUid === fromUid) {
      return { status: 'declined', requestId: reqId };
    }
    if (data.toUid === fromUid || data.status !== 'declined') {
      await deleteDoc(reqRef).catch(() => {});
    }
  }

  await setDoc(reqRef, {
    fromUid,
    fromName: fromName || 'Student',
    fromPhoto: fromPhoto || '',
    toUid,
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
  const sentSnap = await getDocs(
    query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', currentUid),
      where('toUid', '==', toUid)
    )
  );
  const idsToDelete = new Set<string>();
  if (requestId) idsToDelete.add(requestId);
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
  const now = new Date().toISOString();
  const pair = sortedPair(currentUid, fromUid);

  const fQuery = query(collection(db, 'friendships'), where('uids', 'array-contains', currentUid));
  const fSnap = await getDocs(fQuery);
  const existingFriendship = fSnap.docs.find((d) => (d.data().uids || []).includes(fromUid));

  let friendshipId = existingFriendship?.id;
  if (!friendshipId) {
    friendshipId = getFriendshipDocId(currentUid, fromUid);
    await setDoc(doc(db, 'friendships', friendshipId), {
      uids: pair,
      createdAt: now,
    });
  }

  const { id: chatId } = await getOrCreateDmChat(currentUid, fromUid, 'Friendship established');

  const [inboundSnap, outboundSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', fromUid),
        where('toUid', '==', currentUid)
      )
    ),
    getDocs(
      query(
        collection(db, 'friend_requests'),
        where('fromUid', '==', currentUid),
        where('toUid', '==', fromUid)
      )
    ),
  ]);

  const idsToDelete = new Set<string>();
  if (requestId) idsToDelete.add(requestId);
  inboundSnap.docs.forEach((d) => idsToDelete.add(d.id));
  outboundSnap.docs.forEach((d) => idsToDelete.add(d.id));

  await Promise.all(
    Array.from(idsToDelete).map((id) => deleteDoc(doc(db, 'friend_requests', id)).catch(() => {}))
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
  const inboundSnap = await getDocs(
    query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', fromUid),
      where('toUid', '==', currentUid)
    )
  );
  const idsToDelete = new Set<string>();
  if (requestId) idsToDelete.add(requestId);
  inboundSnap.docs.forEach((d) => idsToDelete.add(d.id));

  await Promise.all(
    Array.from(idsToDelete).map((id) => deleteDoc(doc(db, 'friend_requests', id)).catch(() => {}))
  );
}
