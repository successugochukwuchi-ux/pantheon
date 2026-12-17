import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  TextInput,
  Image,
  ActivityIndicator,
  Alert,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { BottomNav } from '../components/BottomNav';
import { Sidebar } from '../components/Sidebar';
import { KeyboardSafeContainer, useKeyboardHeight } from '../components/KeyboardSafeWrapper';
import { HamburgerIcon, BellIcon, SearchIcon } from '../components/Icons';
import { F } from '../components/Theme';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { getOrFetchUserProfile } from '../lib/userCache';
import { acceptFriendRequest, rejectFriendRequest, pickPrimaryDmChat } from '../lib/friends';

function TrashIcon() {
  return <Text style={{ fontSize: 18, color: '#E74C3C' }}>✕</Text>;
}

const RequestCard = React.memo(function RequestCard({
  req,
  C,
  s,
  onAccept,
  onDecline,
}: {
  req: any;
  C: any;
  s: any;
  onAccept: (r: any) => void;
  onDecline: (r: any) => void;
}) {
  return (
    <View style={[s.pendingCard, { backgroundColor: C.surface, borderColor: C.border }]}>
      <Image
        source={{ uri: req.fromPhoto || req.fromPhotoURL || `https://api.dicebear.com/7.x/avataaars/svg?seed=${req.fromUid || 'Student'}` }}
        style={s.pendingAvatar}
      />
      <View style={s.requestInfo}>
        <Text style={[s.requestName, { color: C.ink }]}>{req.fromName || 'Student'}</Text>
        <Text style={[s.requestDept, { color: C.inkMid }]}>{req.fromDept || 'CoLearn Student'}</Text>
      </View>
      <View style={s.requestActions}>
        <TouchableOpacity style={[s.acceptBtn, { backgroundColor: C.ink }]} onPress={() => onAccept(req)}>
          <Text style={[s.btnIcon, { color: C.bg }]}>✓</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[s.declineBtn, { backgroundColor: C.surface, borderColor: C.border }]} onPress={() => onDecline(req)}>
          <TrashIcon />
        </TouchableOpacity>
      </View>
    </View>
  );
});

const FriendCard = React.memo(function FriendCard({
  friend,
  C,
  s,
  onChat,
}: {
  friend: any;
  C: any;
  s: any;
  onChat: (friend: any) => void;
}) {
  return (
    <View style={[s.friendCard, { backgroundColor: C.surface, borderColor: C.border }]}>
      <View style={s.friendTop}>
        <View style={s.friendAvatarBox}>
          {friend.photoURL ? (
            <Image source={{ uri: friend.photoURL }} style={s.friendAvatar} />
          ) : (
            <View style={[s.avatarPlaceholder, { backgroundColor: C.tagBg || C.bgAlt, borderColor: C.border }]}>
              <Text style={[s.initials, { color: C.inkMid }]}>{friend.name.charAt(0).toUpperCase()}</Text>
            </View>
          )}
        </View>
        <View style={s.friendDetails}>
          <Text style={[s.friendName, { color: C.ink }]}>{friend.name}</Text>
          <Text style={[s.friendDept, { color: C.inkMid }]}>{friend.dept} • {friend.level}</Text>
        </View>
      </View>

      <View style={s.friendBtnRow}>
        <TouchableOpacity style={[s.chatBtn, { backgroundColor: C.ink }]} onPress={() => onChat(friend)}>
          <Text style={[s.chatBtnText, { color: C.bg }]}>SEND DM</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

const GroupCard = React.memo(function GroupCard({
  group,
  C,
  s,
  onOpen,
}: {
  group: any;
  C: any;
  s: any;
  onOpen: (groupId: string) => void;
}) {
  return (
    <View style={[s.friendCard, { backgroundColor: C.surface, borderColor: C.border }]}>
      <View style={s.friendTop}>
        <View style={s.friendAvatarBox}>
          <View style={[s.groupPlaceholderBox, { backgroundColor: C.tagBg || C.bgAlt, borderColor: C.border }]}>
            <Text style={[s.initials, { color: C.inkMid }]}>👥</Text>
          </View>
        </View>
        <View style={s.friendDetails}>
          <Text style={[s.friendName, { color: C.ink }]}>{group.name || 'Study Group'}</Text>
          <Text style={[s.friendDept, { color: C.inkMid }]}>{(group.uids || []).length} Allies joined</Text>
        </View>
      </View>

      <View style={s.friendBtnRow}>
        <TouchableOpacity style={[s.chatBtn, { backgroundColor: C.ink }]} onPress={() => onOpen(group.id)}>
          <Text style={[s.chatBtnText, { color: C.bg }]}>ENTER COMPANION CHAT</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

export default function SocialHubScreen() {
  const router = useRouter();
  const { profile } = useAuth();
  const { colors: C } = useTheme();
  const s = useMemo(() => createStyles(C), [C]);
  const { isKeyboardVisible } = useKeyboardHeight();
  const scrollRef = useRef<ScrollView>(null);

  const isUnactivatedStudent =
    (!profile || !profile.isActivated) &&
    profile?.level !== '3' &&
    profile?.level !== '4' &&
    profile?.level !== '5' &&
    profile?.permissionLevel !== '5';

  const [activeTab, setActiveTab] = useState<'Friends' | 'Requests' | 'Groups'>('Friends');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [loading, setLoading] = useState(true);

  // Lists
  const [friendsList, setFriendsList] = useState<any[]>([]);
  const [groupsList, setGroupsList] = useState<any[]>([]);
  const [requestsList, setRequestsList] = useState<any[]>([]);

  // Search local list inputs
  const [searchQuery, setSearchQuery] = useState('');
  const processingReqRef = useRef<Set<string>>(new Set());

  // 1. Instant AsyncStorage hydration + live Firestore observers
  useEffect(() => {
    if (!profile || isUnactivatedStudent) return;

    const cacheKey = `colearn_social_${profile.uid}`;
    let cancelled = false;
    let liveLoaded = false;

    AsyncStorage.getItem(cacheKey)
      .then((raw) => {
        if (!raw || cancelled || liveLoaded) return;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.friends)) setFriendsList(parsed.friends);
          if (Array.isArray(parsed.groups)) setGroupsList(parsed.groups);
          if (Array.isArray(parsed.requests)) setRequestsList(parsed.requests);
          setLoading(false);
        }
      })
      .catch(() => {});

    const latestCache = { friends: [] as any[], groups: [] as any[], requests: [] as any[] };
    const persistCache = () => {
      AsyncStorage.setItem(cacheKey, JSON.stringify(latestCache)).catch(() => {});
    };

    let latestFriendships: any[] = [];
    let latestDmRooms: any[] = [];

    const syncFriendsList = async () => {
      const dmMap = new Map<string, any[]>();
      for (const room of latestDmRooms) {
        const otherUid = (room.uids || []).find((id: string) => id !== profile.uid);
        if (!otherUid) continue;
        const list = dmMap.get(otherUid) || [];
        list.push(room);
        dmMap.set(otherUid, list);
      }

      const seenFriendUids = new Set<string>();
      const friendUids: string[] = [];
      for (const f of latestFriendships) {
        const otherUid = (f.uids || []).find((id: string) => id !== profile.uid);
        if (!otherUid || seenFriendUids.has(otherUid)) continue;
        seenFriendUids.add(otherUid);
        friendUids.push(otherUid);
      }

      const resolvedFriends = await Promise.all(
        friendUids.map(async (otherUid) => {
          const uData = await getOrFetchUserProfile(otherUid).catch(() => null);
          const primaryDm = pickPrimaryDmChat(dmMap.get(otherUid) || []);
          return {
            chatId: primaryDm?.id || '',
            uid: otherUid,
            name: uData?.name || uData?.username || 'Classmate',
            dept: uData?.dept || uData?.department || 'CoLearn Student',
            level: uData?.level || uData?.academicLevel || '100 Level',
            photoURL: uData?.photoURL || null,
          };
        })
      );

      latestCache.friends = resolvedFriends;
      setFriendsList(resolvedFriends);
      setLoading(false);
      persistCache();
    };

    // Live groups observer
    const qGroups = query(
      collection(db, 'chats'),
      where('type', '==', 'group'),
      where('uids', 'array-contains', profile.uid)
    );
    const unsubGroups = onSnapshot(qGroups, (snapshot) => {
      if (cancelled) return;
      liveLoaded = true;
      const list = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      latestCache.groups = list;
      setGroupsList(list);
      persistCache();
    }, (err) => console.warn('Groups listener error:', err));

    // Live friendships observer
    const qFriendships = query(
      collection(db, 'friendships'),
      where('uids', 'array-contains', profile.uid)
    );
    const unsubFriendships = onSnapshot(qFriendships, (snapshot) => {
      if (cancelled) return;
      liveLoaded = true;
      latestFriendships = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      syncFriendsList();
    }, (err) => console.warn('Friendships listener error:', err));

    // Live DM rooms observer (used only to attach primary chatId)
    const qDMs = query(
      collection(db, 'chats'),
      where('type', '==', 'dm'),
      where('uids', 'array-contains', profile.uid)
    );
    const unsubDMs = onSnapshot(qDMs, (snapshot) => {
      if (cancelled) return;
      liveLoaded = true;
      latestDmRooms = snapshot.docs.map(d => ({ id: d.id, ...d.data() as any }));
      syncFriendsList();
    }, (err) => console.warn('DMs listener error:', err));

    // Live pending friend request observer (deduplicated by sender)
    const qRequests = query(
      collection(db, 'friend_requests'),
      where('toUid', '==', profile.uid),
      where('status', '==', 'pending')
    );
    const unsubRequests = onSnapshot(qRequests, (snapshot) => {
      if (cancelled) return;
      liveLoaded = true;
      const seenSenders = new Set<string>();
      const list: any[] = [];
      for (const d of snapshot.docs) {
        const data = { id: d.id, ...(d.data() as any) };
        if (data.fromUid && !seenSenders.has(data.fromUid)) {
          seenSenders.add(data.fromUid);
          list.push(data);
        }
      }
      latestCache.requests = list;
      setRequestsList(list);
      persistCache();
    }, (err) => console.warn('Friend requests listener error:', err));

    return () => {
      cancelled = true;
      unsubGroups();
      unsubFriendships();
      unsubDMs();
      unsubRequests();
    };
  }, [profile, isUnactivatedStudent]);

  // 2. Request Actions
  const handleAcceptRequest = useCallback(async (request: any) => {
    const reqKey = request?.id || request?.fromUid;
    if (!profile || !reqKey || processingReqRef.current.has(reqKey)) return;
    if (!request?.fromUid) {
      Alert.alert('Error', 'This friend request is missing sender details.');
      return;
    }

    processingReqRef.current.add(reqKey);
    try {
      await acceptFriendRequest({
        currentUid: profile.uid,
        fromUid: String(request.fromUid).trim(),
        requestId: request.id,
      });

      setRequestsList((prev) =>
        prev.filter((r) => r.id !== request.id && r.fromUid !== request.fromUid)
      );
      Alert.alert('Request Accepted', `You are now friends with ${request.fromName || 'Student'}!`);
    } catch (e: any) {
      console.error('Accept friend request error:', e);
      Alert.alert('Error', e?.message || 'Failed to approve request. Please try again.');
    } finally {
      processingReqRef.current.delete(reqKey);
    }
  }, [profile]);

  const handleDeclineRequest = useCallback(async (request: any) => {
    const reqKey = request?.id || request?.fromUid;
    if (!profile || !reqKey || processingReqRef.current.has(reqKey)) return;
    processingReqRef.current.add(reqKey);
    try {
      await rejectFriendRequest({
        currentUid: profile.uid,
        fromUid: String(request.fromUid || '').trim(),
        requestId: request.id,
      });
      setRequestsList((prev) =>
        prev.filter((r) => r.id !== request.id && r.fromUid !== request.fromUid)
      );
      Alert.alert('Declined', 'Friend request has been ignored.');
    } catch (e: any) {
      console.error('Decline friend request error:', e);
      Alert.alert('Error', e?.message || 'Failed to decline request.');
    } finally {
      processingReqRef.current.delete(reqKey);
    }
  }, [profile]);

  const handleOpenFriendChat = useCallback((friend: any) => {
    router.push({
      pathname: '/chat-room',
      params: {
        id: friend.chatId || '',
        otherUid: friend.uid,
        name: friend.name || 'Student',
        isGroup: 'false',
      },
    });
  }, [router]);

  const handleOpenGroupChat = useCallback((groupId: string) => {
    router.push({ pathname: '/chat-room', params: { id: groupId, isGroup: 'true' } });
  }, [router]);

  const handleSearchFocus = useCallback((tab: 'Friends' | 'Groups') => {
    setTimeout(() => {
      scrollRef.current?.scrollTo({ y: tab === 'Groups' ? 240 : 140, animated: true });
    }, 120);
  }, []);

  const displayedFriends = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return friendsList;
    return friendsList.filter(f => f.name.toLowerCase().includes(q));
  }, [friendsList, searchQuery]);

  const displayedGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return groupsList;
    return groupsList.filter(g => (g.name || 'Study Group').toLowerCase().includes(q));
  }, [groupsList, searchQuery]);

  if (isUnactivatedStudent) {
    return (
      <SafeAreaView style={[s.root, { backgroundColor: C.bg }]} edges={['top']}>
        {/* Simple Header */}
        <View style={[s.header, { backgroundColor: C.surface, borderBottomColor: C.border }]}>
          <TouchableOpacity onPress={() => router.push('/dashboard')} activeOpacity={0.7} style={s.iconBtn}>
            <Text style={{ fontSize: 28, color: C.ink, marginLeft: 8 }}>‹</Text>
          </TouchableOpacity>
          <Text style={[s.headerBrand, { color: C.ink, flex: 1, textAlign: 'center', marginRight: 36 }]}>
            SOCIAL HUB
          </Text>
        </View>

        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, paddingBottom: 60 }}>
          <View style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: '#FEF3C7', justifyContent: 'center', alignItems: 'center', marginBottom: 24 }}>
            <Text style={{ fontSize: 40 }}>💬</Text>
          </View>
          <Text style={{ fontFamily: F.bold, fontSize: 24, color: C.ink, textAlign: 'center', marginBottom: 12 }}>
            Social Hub Locked
          </Text>
          <Text style={{ fontFamily: F.medium, fontSize: 15, color: C.inkMid, textAlign: 'center', lineHeight: 22, marginBottom: 32, maxWidth: 320 }}>
            Social Hub and peer-to-peer chat are premium features reserved for activated accounts. Activate your student profile using an activation pin to connect with friends, join study groups, and discuss course topics!
          </Text>

          <TouchableOpacity
            style={{ width: '100%', height: 56, backgroundColor: C.ink, borderRadius: 14, justifyContent: 'center', alignItems: 'center', marginBottom: 16 }}
            onPress={() => router.push('/dashboard')}
            activeOpacity={0.8}
          >
            <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.bg }}>ACTIVATE ACCOUNT</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={{ width: '100%', height: 56, borderWidth: 1, borderColor: C.border, borderRadius: 14, justifyContent: 'center', alignItems: 'center' }}
            onPress={() => router.push('/dashboard')}
            activeOpacity={0.8}
          >
            <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.inkMid }}>BACK TO DASHBOARD</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[s.root, { backgroundColor: C.bg }]} edges={['top']}>
      {/* Sidebar navigation */}
      <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      {/* Header */}
      <View style={[s.header, { backgroundColor: C.surface, borderBottomColor: C.border }]}>
        <TouchableOpacity style={s.iconBtn} onPress={() => setSidebarOpen(true)}>
          <HamburgerIcon />
        </TouchableOpacity>
        <Text style={[s.headerBrand, { color: C.ink }]}>COLEARN</Text>
        <TouchableOpacity style={s.iconBtn} onPress={() => router.push('/notifications')}>
          <BellIcon />
        </TouchableOpacity>
      </View>

      <KeyboardSafeContainer>
        <ScrollView
          ref={scrollRef}
          style={s.scroll}
          contentContainerStyle={[s.scrollContent, { paddingBottom: isKeyboardVisible ? 36 : 110 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {/* Welcome */}
          <Text style={[s.pageTitle, { color: C.ink }]}>Social Hub</Text>
          <Text style={[s.pageSubtitle, { color: C.inkMid }]}>
            Build study alliances, manage comrades, and discuss lecture blocks in real-time.
          </Text>

          {/* Tab Controls */}
          <View style={[s.tabContainer, { backgroundColor: C.tabBg }]}>
            {(['Friends', 'Requests', 'Groups'] as const).map(tab => {
              const isSel = activeTab === tab;
              return (
                <TouchableOpacity
                  key={tab}
                  style={[s.tab, isSel && [s.tabActive, { backgroundColor: C.surface }]]}
                  onPress={() => { setActiveTab(tab); setSearchQuery(''); }}
                >
                  <Text style={[s.tabText, isSel && [s.tabTextActive, { color: C.ink }]]}>{tab}</Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* CREATE STUDY GROUP (Groups tab only) */}
          {activeTab === 'Groups' && (
            <TouchableOpacity
              style={[s.createGroupCard, { backgroundColor: C.surfaceDark }]}
              onPress={() => router.push('/create-group')}
              activeOpacity={0.9}
            >
              <View style={[s.plusCircle, { backgroundColor: C.surface }]}>
                <Text style={[s.plusText, { color: C.ink }]}>+</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.createTitle}>Establish Group</Text>
                <Text style={s.createSubtitle}>Create an academic alliance & share resources.</Text>
              </View>
            </TouchableOpacity>
          )}

          {/* PENDING REGISTER REQUESTS (Requests tab only) */}
          {activeTab === 'Requests' && (
            <View style={{ marginBottom: 24 }}>
              <Text style={[s.sectionLabel, { color: C.inkMid }]}>PENDING FRIEND REQUESTS</Text>
              {loading ? (
                <ActivityIndicator color={C.activeText} style={{ marginVertical: 12 }} />
              ) : requestsList.length === 0 ? (
                <View style={[s.emptyCard, { borderColor: C.border }]}>
                  <Text style={[s.emptyText, { color: C.inkLight }]}>No new pending requests at this time.</Text>
                  <TouchableOpacity style={[s.lookupBtn, { backgroundColor: C.ink }]} onPress={() => router.push('/search')}>
                    <Text style={[s.lookupBtnText, { color: C.bg }]}>LOOKUP COMRADES</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                requestsList.map((req) => (
                  <RequestCard
                    key={req.id}
                    req={req}
                    C={C}
                    s={s}
                    onAccept={handleAcceptRequest}
                    onDecline={handleDeclineRequest}
                  />
                ))
              )}
            </View>
          )}

          {/* MAIN LISTINGS */}
          {activeTab === 'Friends' && (
            <>
              <View style={s.friendsHeaderRow}>
                <Text style={[s.sectionLabel, { color: C.inkMid, marginBottom: 0 }]}>YOUR COMRADES ({displayedFriends.length})</Text>
                <View style={[s.searchRow, { backgroundColor: C.bgAlt }]}>
                  <SearchIcon color={C.inkLight} />
                  <TextInput
                    style={[s.searchInput, { color: C.ink }]}
                    placeholder="Search..."
                    placeholderTextColor={C.inkLight}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    onFocus={() => handleSearchFocus('Friends')}
                  />
                </View>
              </View>

              {loading ? (
                <ActivityIndicator color={C.activeText} style={{ marginTop: 40 }} />
              ) : displayedFriends.length === 0 ? (
                <View style={[s.emptyCard, { borderColor: C.border }]}>
                  <Text style={[s.emptyText, { color: C.inkLight }]}>
                    {searchQuery ? "No comrades match your filters." : "You have not established any partnerships yet."}
                  </Text>
                  <TouchableOpacity style={[s.lookupBtn, { backgroundColor: C.ink }]} onPress={() => router.push('/search')}>
                    <Text style={[s.lookupBtnText, { color: C.bg }]}>LOOKUP COMRADES</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                displayedFriends.map((friend) => (
                  <FriendCard
                    key={friend.uid}
                    friend={friend}
                    C={C}
                    s={s}
                    onChat={handleOpenFriendChat}
                  />
                ))
              )}
            </>
          )}

          {activeTab === 'Groups' && (
            <>
              <View style={s.friendsHeaderRow}>
                <Text style={[s.sectionLabel, { color: C.inkMid, marginBottom: 0 }]}>STUDY ALLIANCES ({displayedGroups.length})</Text>
                <View style={[s.searchRow, { backgroundColor: C.bgAlt }]}>
                  <SearchIcon color={C.inkLight} />
                  <TextInput
                    style={[s.searchInput, { color: C.ink }]}
                    placeholder="Search..."
                    placeholderTextColor={C.inkLight}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    onFocus={() => handleSearchFocus('Groups')}
                  />
                </View>
              </View>

              {loading ? (
                <ActivityIndicator color={C.activeText} style={{ marginTop: 40 }} />
              ) : displayedGroups.length === 0 ? (
                <View style={[s.emptyCard, { borderColor: C.border }]}>
                  <Text style={[s.emptyText, { color: C.inkLight }]}>
                    {searchQuery ? "No study groups found." : "You are not a member of any study groups yet."}
                  </Text>
                </View>
              ) : (
                displayedGroups.map((group) => (
                  <GroupCard
                    key={group.id}
                    group={group}
                    C={C}
                    s={s}
                    onOpen={handleOpenGroupChat}
                  />
                ))
              )}
            </>
          )}
        </ScrollView>
      </KeyboardSafeContainer>

      <BottomNav active="social" />
    </SafeAreaView>
  );
}

const createStyles = (C: any) => StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
  },
  headerBrand: { fontFamily: F.bold, fontSize: 20, letterSpacing: 1 },
  iconBtn: { width: 36, height: 36, justifyContent: 'center', alignItems: 'center' },
  
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingTop: 20 },

  pageTitle: { fontFamily: F.bold, fontSize: 32, marginBottom: 8 },
  pageSubtitle: { fontFamily: F.body, fontSize: 16, lineHeight: 22, marginBottom: 24 },

  // Tabs
  tabContainer: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 4,
    marginBottom: 32,
  },
  tab: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: 8 },
  tabActive: { },
  tabText: { fontFamily: F.bold, fontSize: 14 },
  tabTextActive: { },
  
  createGroupCard: {
    borderRadius: 20,
    padding: 20,
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 32,
  },
  plusCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 16,
  },
  plusText: { fontSize: 24, fontWeight: 'bold' },
  createTitle: { fontFamily: F.bold, fontSize: 18, color: '#fff', marginBottom: 4 },
  createSubtitle: { fontFamily: F.medium, fontSize: 13, color: 'rgba(255,255,255,0.8)', lineHeight: 18 },

  sectionLabel: { fontFamily: F.bold, fontSize: 12, letterSpacing: 1, marginBottom: 12 },

  // Pending Requests
  pendingCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  pendingAvatar: { width: 56, height: 56, borderRadius: 28, marginRight: 12 },
  requestInfo: { flex: 1 },
  requestName: { fontFamily: F.bold, fontSize: 16, marginBottom: 4 },
  requestDept: { fontFamily: F.semibold, fontSize: 13, opacity: 0.8 },
  requestActions: { flexDirection: 'row', gap: 8 },
  acceptBtn: {
    width: 36, height: 36, borderRadius: 8,
    justifyContent: 'center', alignItems: 'center',
  },
  declineBtn: {
    width: 36, height: 36, borderRadius: 8,
    justifyContent: 'center', alignItems: 'center',
  },
  btnIcon: { fontSize: 16, fontWeight: 'bold' },

  // Friends Section
  friendsHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
    marginBottom: 16,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 40,
    width: 160,
  },
  searchInput: { flex: 1, marginLeft: 8, fontFamily: F.bold, fontSize: 13 },

  // Friend Card
  friendCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    marginBottom: 12,
  },
  friendTop: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  friendAvatarBox: { marginRight: 14 },
  friendAvatar: { width: 64, height: 64, borderRadius: 12 },
  groupPlaceholderBox: { borderRadius: 12, width: 64, height: 64, justifyContent: 'center', alignItems: 'center', borderWidth: 1 },
  avatarPlaceholder: { borderRadius: 12, width: 64, height: 64, justifyContent: 'center', alignItems: 'center', borderWidth: 1 },
  initials: { fontFamily: F.bold, fontSize: 18 },
  friendDetails: { flex: 1 },
  friendName: { fontFamily: F.bold, fontSize: 17, marginBottom: 4 },
  friendDept: { fontFamily: F.bold, fontSize: 12, opacity: 0.7 },
  
  friendBtnRow: { flexDirection: 'row', gap: 10 },
  chatBtn: {
    flex: 1, borderRadius: 10, height: 48,
    justifyContent: 'center', alignItems: 'center',
  },
  chatBtnText: { fontFamily: F.bold, fontSize: 14 },

  lookupBtn: {
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: 'center',
    marginTop: 12,
  },
  lookupBtnText: { fontFamily: F.bold, fontSize: 13 },

  emptyCard: {
    padding: 24,
    borderWidth: 1,
    borderRadius: 16,
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.01)',
  },
  emptyText: { fontFamily: F.semibold, fontSize: 13, textAlign: 'center', lineHeight: 18 },
});
