const LOCAL_ACTIVE_SESSION_ID = Math.random().toString(36).substring(2, 15);
import React, { createContext, useContext, useEffect, useState } from 'react';
import { onAuthStateChanged, User, signOut } from 'firebase/auth';
import { doc, onSnapshot, updateDoc, collection, query, where, getDocs, getDoc, orderBy, limit } from 'firebase/firestore';
import { Alert, AppState, Platform, Modal, View, Text, TouchableOpacity, Linking, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { auth, db } from '../lib/firebase';
import { saveCoursesFromServer, clearUserProfileLocal, clearAllCoursesLocal, getDownloadedCoursesLocal, deleteCourseLocal, saveLastLoggedInStudentId, saveProfileLocal, getUserProfileLocal } from '../lib/db';
import { getFilteredCoursesForStudent } from '../lib/courseFilter';
import { clearAllCourseCachesAsync, clearCourseNotesCache } from '../lib/noteCache';
import { emitAcademicDataUpdated } from '../lib/academicEvents';
import { getDeviceUUID, getUserDeviceUUID, generateNewDeviceUUID, getMobileDeviceName } from '../lib/device';
import { fetchMobileAdminContactForUniversity, MobileAdminContact } from '../lib/support';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

interface UserProfile {
  uid: string;
  studentId: string;
  email: string;
  username: string;
  department: string;
  mobileNumber: string;
  academicLevel: string;
  level: string;
  permissionLevel: string;
  isActivated: boolean;
  remainingsemesters?: number;
  remainingSemesters?: number;
  referralCount: number;
  referredBy: string | null;
  theme: string;
  photoURL: string;
  createdAt: string;
  isBanned?: boolean;
  banReason?: string;
  At?: string;
  currentSessionId?: string;
  canTakeScreenshots?: boolean;
  screenshotAllowed?: boolean;
}

interface SystemConfig {
  currentSemester: '1st' | '2nd' | 'none';
  maintenanceMode: boolean;
  deviceLimit?: number;
  referralThresholdForLevel2?: number;
  lastAcademicUpdate?: number;
}

export interface PromoConfig {
  isActive: boolean;
  quota: number;
  count: number;
}

interface AuthContextType {
  user: User | null;
  profile: UserProfile | null;
  systemConfig: SystemConfig | null;
  promoConfig: PromoConfig | null;
  loading: boolean;
  isOffline: boolean;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  profile: null,
  systemConfig: null,
  promoConfig: null,
  loading: true,
  isOffline: false,
  logout: async () => {},
});

export const useAuth = () => useContext(AuthContext);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [systemConfig, setSystemConfig] = useState<SystemConfig | null>(null);
  const [promoConfig, setPromoConfig] = useState<PromoConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [isOffline, setIsOffline] = useState(false);

  const [deviceLimitModalInfo, setDeviceLimitModalInfo] = useState<{
    visible: boolean;
    admin: MobileAdminContact | null;
    email: string;
    studentId: string;
    semester: string;
    deviceLimit: number;
  }>({
    visible: false,
    admin: null,
    email: '',
    studentId: '',
    semester: '1st',
    deviceLimit: 2,
  });

  // Persist and monitor full student academic scope (uid | At | department | academicLevel | semester).
  // Any change (including remote admin updates while the app was closed) prunes incompatible courses
  // from SQLite and wipes stale course/note caches so old-department courses never linger.
  useEffect(() => {
    if (!profile?.uid || !systemConfig?.currentSemester) return;
    const activeSem = systemConfig.currentSemester === 'none' ? '1st' : systemConfig.currentSemester;
    const normAt = String(profile.At || 'futo').toLowerCase().trim();
    const normDept = String(profile.department || '').toLowerCase().trim();
    const normLvl = String(profile.academicLevel || profile.level || '100').toLowerCase().trim();
    const currentScope = `${profile.uid}|${normAt}|${normDept}|${normLvl}|${activeSem}`;

    let cancelled = false;
    (async () => {
      try {
        const lastScope = await AsyncStorage.getItem('colearn_last_student_scope').catch(() => null);
        if (cancelled) return;

        if (lastScope && lastScope !== currentScope) {
          const [prevUid, prevAt, , prevLvl, prevSem] = lastScope.split('|');
          console.log(`[Academic Scope Change] "${lastScope}" -> "${currentScope}". Pruning incompatible local courses...`);

          await clearAllCourseCachesAsync();
          await AsyncStorage.multiRemove([
            'colearn_last_downloaded_uid',
            'colearn_academic_scope_sig',
            'colearn_last_academic_update_stamp',
          ]).catch(() => {});

          if (prevSem !== activeSem || prevLvl !== normLvl || prevAt !== normAt || prevUid !== profile.uid) {
            clearAllCoursesLocal();
          } else {
            // Department changed: immediately prune any downloaded course that fails the new department filter
            const localCourses = getDownloadedCoursesLocal();
            if (localCourses.length > 0) {
              const validCourses = await getFilteredCoursesForStudent(localCourses, profile, true, activeSem);
              const validIds = new Set(validCourses.map((c: any) => c.id));
              for (const lc of localCourses) {
                if (!validIds.has(lc.id)) {
                  deleteCourseLocal(lc.id);
                  clearCourseNotesCache(lc.id);
                }
              }
            }
          }
          emitAcademicDataUpdated();
        }

        if (!cancelled && lastScope !== currentScope) {
          await AsyncStorage.setItem('colearn_last_student_scope', currentScope).catch(() => {});
        }
      } catch (e) {
        console.error('Failed to prune local courses on academic scope switch:', e);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    profile?.uid,
    profile?.At,
    profile?.department,
    profile?.academicLevel,
    profile?.level,
    systemConfig?.currentSemester,
  ]);

  useEffect(() => {
    async function initAuth() {
      try {
        const cachedProfile = await AsyncStorage.getItem('colearn_profile');
        if (cachedProfile) {
          setProfile(JSON.parse(cachedProfile));
        }
      } catch (err) {
        console.log('Failed to load cached profile:', err);
      }
      try {
        const cachedConfig = await AsyncStorage.getItem('colearn_system_config');
        if (cachedConfig) {
          setSystemConfig(JSON.parse(cachedConfig));
        }
      } catch (err) {
        console.log('Failed to load cached system config:', err);
      }
      try {
        const cachedPromo = await AsyncStorage.getItem('colearn_promo_config');
        if (cachedPromo) {
          setPromoConfig(JSON.parse(cachedPromo));
        }
      } catch (err) {
        console.log('Failed to load cached promo config:', err);
      }

      // Fetch system config and save locally
      const unsubscribeConfig = onSnapshot(doc(db, 'system', 'config'), (snapshot) => {
        if (snapshot.exists()) {
          const config = snapshot.data() as SystemConfig;
          setSystemConfig(config);
          AsyncStorage.setItem('colearn_system_config', JSON.stringify(config)).catch(() => {});
        }
      }, (err) => {
        console.log('Offline: Using local copy for system config:', err);
      });

      // Fetch promo config and save locally
      const unsubscribePromo = onSnapshot(doc(db, 'system', 'promo'), (snapshot) => {
        if (snapshot.exists()) {
          const pConfig = snapshot.data() as PromoConfig;
          setPromoConfig(pConfig);
          AsyncStorage.setItem('colearn_promo_config', JSON.stringify(pConfig)).catch(() => {});
        }
      }, (err) => {
        console.log('Offline: Using local copy for promo config:', err);
      });

      const unsubscribeAuth = onAuthStateChanged(auth, async (u) => {
        setUser(u);
        if (!u) {
          setProfile(null);
          setLoading(false);
          await AsyncStorage.removeItem('colearn_profile').catch(() => {});
          await AsyncStorage.removeItem('colearn_system_config').catch(() => {});
          try {
            clearUserProfileLocal();
          } catch (e) {
            console.log('Error clearing local user profile:', e);
          }
        } else {
          try {
            const cachedProfile = await AsyncStorage.getItem('colearn_profile');
            if (cachedProfile) {
              setLoading(false);
            }
          } catch (e) {
            console.log(e);
          }
        }
      });

      return () => {
        unsubscribeAuth();
        unsubscribeConfig();
        unsubscribePromo();
      };
    }

    const loadingGuard = setTimeout(() => {
      setLoading(false);
    }, 2500);

    const unsubPromise = initAuth();
    return () => {
      clearTimeout(loadingGuard);
      unsubPromise.then((unsub) => unsub?.()).catch((err) => console.log(err));
    };
  }, []);

  useEffect(() => {
    let unsubscribeProfile: () => void = () => {};

    if (user) {
      const setupProfileAndSession = async () => {
        // 0. Instantly hydrate profile from local SQLite (0 delay, 0 reads)
        try {
          const cachedLocal = getUserProfileLocal(user.uid);
          if (cachedLocal) {
            const isCachedVendor = cachedLocal.level === '3' || 
                                   String(cachedLocal.level) === '3' || 
                                   cachedLocal.academicLevel?.toLowerCase() === 'vendor' || 
                                   cachedLocal.department?.toLowerCase() === 'vendor';
            if (isCachedVendor) {
              try { clearUserProfileLocal(); } catch (e) {}
              await AsyncStorage.removeItem('colearn_profile').catch(() => {});
              await signOut(auth).catch(() => {});
              setProfile(null);
              setLoading(false);
              Alert.alert(
                'Access Denied',
                'Vendor accounts cannot access the CoLearn mobile app. Vendors have no access to mobile features; please use the web portal to access your vendor dashboard.'
              );
              return;
            }
            setProfile(cachedLocal);
            setLoading(false);
          }
        } catch (e) {}

        // Get current semester and configured student device limit
        let currentSemester = '1st';
        let studentDeviceLimit = 2;
        try {
          const cachedCfgStr = await AsyncStorage.getItem('colearn_system_config');
          if (cachedCfgStr) {
            const cachedCfg = JSON.parse(cachedCfgStr);
            if (cachedCfg.currentSemester) currentSemester = cachedCfg.currentSemester;
            const parsedCached = Number(cachedCfg.deviceLimit);
            if (Number.isFinite(parsedCached) && parsedCached >= 1) {
              studentDeviceLimit = Math.floor(parsedCached);
            }
          }
        } catch (e) {}
        try {
          const configSnap = await getDoc(doc(db, 'system', 'config'));
          if (configSnap.exists()) {
            const cfgData = configSnap.data();
            currentSemester = cfgData.currentSemester || currentSemester || '1st';
            const parsedLimit = Number(cfgData.deviceLimit);
            if (Number.isFinite(parsedLimit) && parsedLimit >= 1) {
              studentDeviceLimit = Math.floor(parsedLimit);
            }
          }
        } catch (e) {}

        // Fetch user document once to verify device slot before starting listener
        let userSnap;
        try {
          userSnap = await getDoc(doc(db, 'users', user.uid));
        } catch (e) {
          console.error("Failed to fetch user doc for device verification:", e);
        }

        const userData = userSnap?.exists() ? userSnap.data() : {};
        const isLevel3Vendor = userData.level === '3' || 
                               String(userData.level) === '3' || 
                               userData.academicLevel?.toLowerCase() === 'vendor' || 
                               userData.department?.toLowerCase() === 'vendor';
        if (isLevel3Vendor) {
          setProfile(null);
          await AsyncStorage.removeItem('colearn_profile').catch(() => {});
          try { clearUserProfileLocal(); } catch (e) {}
          await signOut(auth).catch(() => {});
          setLoading(false);
          Alert.alert(
            'Access Denied',
            'Vendor accounts cannot access the CoLearn mobile app. Vendors have no access to mobile features; please use the web portal to access your vendor dashboard.'
          );
          return;
        }

        const isLevel5 = userData.level === '5' || String(userData.level) === '5' || (user.email || '').toLowerCase().trim() === 'successugochukwuchi@gmail.com';
        const isExemptFromDeviceLimit = isLevel5 || isLevel3Vendor;
        let devices = Array.isArray(userData.devices) ? userData.devices : [];
        const currentDevices = devices.filter((d: any) => d.semester === currentSemester);
        const otherSemesterDevices = devices.filter((d: any) => d.semester !== currentSemester);
        const deviceWord = studentDeviceLimit === 1 ? 'device' : 'devices';

        let deviceId = await getUserDeviceUUID(user.uid);
        const deviceName = getMobileDeviceName();

        if (!isExemptFromDeviceLimit) {
          if (deviceId) {
            // Device has stored UUID for this user account
            const matched = currentDevices.find((d: any) => d.id === deviceId);
            if (!matched) {
              if (currentDevices.length >= studentDeviceLimit) {
                const adminContact = await fetchMobileAdminContactForUniversity(userData.At);
                setDeviceLimitModalInfo({
                  visible: true,
                  admin: adminContact,
                  email: user.email || userData.email || '',
                  studentId: userData.studentId || '',
                  semester: currentSemester,
                  deviceLimit: studentDeviceLimit,
                });
                await AsyncStorage.removeItem('colearn_profile').catch(() => {});
                setProfile(null);
                signOut(auth).catch(() => {});
                Alert.alert(
                  "Device Limit Reached",
                  `This account has reached the maximum of ${studentDeviceLimit} ${deviceWord} for this semester.\n\nAvailable Administrator for ${(userData.At || 'futo').toUpperCase()}:\n• Name: ${adminContact.name}\n• WhatsApp: +${adminContact.whatsapp}`,
                  [
                    { text: "Dismiss", style: "cancel" },
                    {
                      text: "Chat on WhatsApp",
                      onPress: () => {
                        const msg = encodeURIComponent(`Hello ${adminContact.name}, I reached the ${studentDeviceLimit}-device limit on my CoLearn account (${user.email || userData.email || ''}${userData.studentId ? `, Student ID: ${userData.studentId}` : ''}) for ${currentSemester} semester. Please help reset or unlink my device.`);
                        Linking.openURL(`https://wa.me/${adminContact.whatsapp}?text=${msg}`).catch(() => {});
                      }
                    },
                    {
                      text: "Call Admin",
                      onPress: () => {
                        Linking.openURL(`tel:${adminContact.phone.replace(/\s+/g, '')}`).catch(() => {});
                      }
                    }
                  ]
                );
                return;
              } else {
                // Re-register device
                const newDevice = {
                  id: deviceId,
                  name: deviceName,
                  semester: currentSemester,
                  os: Platform.OS,
                  addedAt: new Date().toISOString()
                };
                currentDevices.push(newDevice);
                await updateDoc(doc(db, 'users', user.uid), { devices: [...otherSemesterDevices, ...currentDevices] }).catch(() => {});
              }
            } else if (matched.name !== deviceName) {
              matched.name = deviceName;
              await updateDoc(doc(db, 'users', user.uid), { devices: [...otherSemesterDevices, ...currentDevices] }).catch(() => {});
            }
          } else {
            // First time on this device for this user account
            if (currentDevices.length >= studentDeviceLimit) {
              const adminContact = await fetchMobileAdminContactForUniversity(userData.At);
              setDeviceLimitModalInfo({
                visible: true,
                admin: adminContact,
                email: user.email || userData.email || '',
                studentId: userData.studentId || '',
                semester: currentSemester,
                deviceLimit: studentDeviceLimit,
              });
              await AsyncStorage.removeItem('colearn_profile').catch(() => {});
              setProfile(null);
              signOut(auth).catch(() => {});
              Alert.alert(
                  "Device Limit Reached",
                  `This account has reached the maximum of ${studentDeviceLimit} ${deviceWord} for this semester.\n\nAvailable Administrator for ${(userData.At || 'futo').toUpperCase()}:\n• Name: ${adminContact.name}\n• WhatsApp: +${adminContact.whatsapp}`,
                  [
                    { text: "Dismiss", style: "cancel" },
                    {
                      text: "Chat on WhatsApp",
                      onPress: () => {
                        const msg = encodeURIComponent(`Hello ${adminContact.name}, I reached the ${studentDeviceLimit}-device limit on my CoLearn account (${user.email || userData.email || ''}${userData.studentId ? `, Student ID: ${userData.studentId}` : ''}) for ${currentSemester} semester. Please help reset or unlink my device.`);
                        Linking.openURL(`https://wa.me/${adminContact.whatsapp}?text=${msg}`).catch(() => {});
                      }
                    },
                    {
                      text: "Call Admin",
                      onPress: () => {
                        Linking.openURL(`tel:${adminContact.phone.replace(/\s+/g, '')}`).catch(() => {});
                      }
                    }
                  ]
                );
              return;
            } else {
              deviceId = await generateNewDeviceUUID(user.uid);
              const newDevice = {
                id: deviceId,
                name: deviceName,
                semester: currentSemester,
                os: Platform.OS,
                addedAt: new Date().toISOString()
              };
              currentDevices.push(newDevice);
              await updateDoc(doc(db, 'users', user.uid), { devices: [...otherSemesterDevices, ...currentDevices] }).catch(() => {});
            }
          }
        }

        const activeDeviceId = deviceId;

        unsubscribeProfile = onSnapshot(doc(db, 'users', user.uid), async (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data();
            const isUserVendor = data.level === '3' || 
                                 String(data.level) === '3' || 
                                 data.academicLevel?.toLowerCase() === 'vendor' || 
                                 data.department?.toLowerCase() === 'vendor';
            if (isUserVendor) {
              setProfile(null);
              await AsyncStorage.removeItem('colearn_profile').catch(() => {});
              try { clearUserProfileLocal(); } catch (e) {}
              await signOut(auth).catch(err => console.log('Sign out error:', err));
              Alert.alert(
                'Access Denied',
                'Vendor accounts cannot access the CoLearn mobile app. Vendors have no access to mobile features; please use the web portal to access your vendor dashboard.'
              );
              return;
            }

            const isUserLevel5 = data.level === '5' || String(data.level) === '5' || (user.email || '').toLowerCase().trim() === 'successugochukwuchi@gmail.com';
            const liveDevices = (data.devices || []).filter((d: any) => d.semester === currentSemester);
            
            // Disconnect ONLY if activeDeviceId was explicitly removed from liveDevices (exempt L5 & Vendors)
            const stillRegistered = isUserLevel5 || isUserVendor || liveDevices.some((d: any) => d.id === activeDeviceId);

            if (!stillRegistered) {
              setProfile(null);
              signOut(auth).catch(err => console.log('Sign out error:', err));
              Alert.alert(
                "Device Disconnected",
                "Your device has been forcefully disconnected by an administrator."
              );
              return;
            }

            // Removed old session ID checks to allow two devices to stay online
            
            const normalizedProfile: UserProfile = {
              uid: user.uid,
              studentId: data.studentId || '', 
              email: data.email || user.email || '',
              username: data.username || data.name || 'Student',
              department: data.department || 'Student',
              mobileNumber: data.mobileNumber || data.phone || '',
              // Match web app: level is permission, academicLevel is the study level
              academicLevel: data.academicLevel || '100',
              level: data.level || '1',
              permissionLevel: data.level || '1',
              isActivated: data.isActivated ?? false,
              remainingsemesters: data.remainingsemesters ?? data.remainingSemesters ?? (data.level === '3' ? (data.isActivated ? 1 : 0) : undefined),
              remainingSemesters: data.remainingsemesters ?? data.remainingSemesters ?? (data.level === '3' ? (data.isActivated ? 1 : 0) : undefined),
              referralCount: data.referralCount || 0,
              referredBy: data.referredBy || null,
              theme: data.theme || 'light',
              photoURL: data.photoURL || `https://api.dicebear.com/7.x/avataaars/svg?seed=${user.uid}`,
              createdAt: data.createdAt ? (typeof data.createdAt === 'string' ? data.createdAt : data.createdAt.toDate?.().toISOString() || new Date().toISOString()) : new Date().toISOString(),
              isBanned: data.isBanned ?? false,
              banReason: data?.banReason || '',
              At: data.At || 'futo',
              canTakeScreenshots: data.canTakeScreenshots ?? data.screenshotAllowed ?? false,
              screenshotAllowed: data.canTakeScreenshots ?? data.screenshotAllowed ?? false,
            };

            // If studentId is missing, generate a pretty placeholder
            if (!normalizedProfile.studentId) {
               normalizedProfile.studentId = `CLN-${user.uid.slice(0, 4).toUpperCase()}-${user.uid.slice(-4).toUpperCase()}`;
            }

            saveLastLoggedInStudentId(normalizedProfile.studentId);
            saveProfileLocal(normalizedProfile);
            setProfile(normalizedProfile);
            AsyncStorage.setItem('colearn_profile', JSON.stringify(normalizedProfile)).catch(() => {});

            // Lightweight background check: if a Level 1 user already has enough activated referrals, promote to Level 2
            if (normalizedProfile.level === '1' && normalizedProfile.referralCount > 0) {
              (async () => {
                try {
                  let threshold = 5;
                  const cfgStr = await AsyncStorage.getItem('colearn_system_config').catch(() => null);
                  if (cfgStr) {
                    const parsedCfg = JSON.parse(cfgStr);
                    const n = Number(parsedCfg?.referralThresholdForLevel2);
                    if (Number.isFinite(n) && n >= 1) threshold = Math.floor(n);
                  }
                  if (normalizedProfile.referralCount >= threshold) {
                    const refSnap = await getDocs(
                      query(
                        collection(db, 'users'),
                        where('referredBy', '==', user.uid)
                      )
                    );
                    const activatedRefCount = refSnap.docs.filter((d) => d.data().isActivated === true).length;
                    if (activatedRefCount >= threshold) {
                      await updateDoc(doc(db, 'users', user.uid), { level: '2' });
                    }
                  }
                } catch {}
              })();
            }
          } else {
            setProfile(null);
          }
          setLoading(false);
        }, (error) => {
          console.error('Error listening to session (offline fallback used):', error);
          setLoading(false);
        });
      };
      setupProfileAndSession();
    }

    return () => unsubscribeProfile();
  }, [user]);



  // Keep track of connection status periodically while app is active
  useEffect(() => {
    async function verifyConnection() {
      if (AppState.currentState !== 'active') return;
      try {
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(), 3000);
        await fetch('https://www.google.com', {
          method: 'HEAD',
          mode: 'no-cors',
          signal: controller.signal,
        });
        clearTimeout(id);
        setIsOffline(false);
      } catch {
        setIsOffline(true);
      }
    }

    verifyConnection();
    const interval = setInterval(verifyConnection, 15000);
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') verifyConnection();
    });
    return () => {
      clearInterval(interval);
      appStateSub.remove();
    };
  }, []);

  // Real-time Background Notification Dispatcher
  useEffect(() => {
    if (!profile || isOffline) return;

    // A. Environment and Permission Setup via expo-notifications & Web APIs
    const requestPermissions = async () => {
      try {
        const { status: existingStatus } = await Notifications.getPermissionsAsync();
        if (existingStatus !== 'granted') {
          await Notifications.requestPermissionsAsync();
        }
      } catch (e) {
        console.log('Background expo-notification permission check/request failed:', e);
      }

      // Web Notification permission
      if (typeof window !== 'undefined' && 'Notification' in window) {
        if (Notification.permission === 'default') {
          try {
            await Notification.requestPermission();
          } catch (e) {
            console.log('Web Notification permission request failed:', e);
          }
        }
      }
    };
    requestPermissions();

    const showLocalNotify = async (title: string, body: string) => {
      // 1. Mobile (Expo) Notification
      try {
        await Notifications.scheduleNotificationAsync({
          content: {
            title,
            body,
            sound: true,
          },
          trigger: null, // deliver immediately
        });
      } catch (e) {
        console.warn("Failed scheduling local mobile notification:", e);
      }

      // 2. Web/Desktop Notification
      if (typeof window !== 'undefined' && 'Notification' in window) {
        if (Notification.permission === 'granted') {
          try {
            new Notification(title, { body });
          } catch (e) {
            console.warn("Failed standard web Notification instantiation:", e);
          }
        }
      }
    };

    const unsubscribes: (() => void)[] = [];

    // Track processed IDs to prevent duplicate alerts on initial loading/snapshot fires
    const knownNotificationIds = new Set<string>();
    const knownAnnouncementIds = new Set<string>();
    const knownFriendRequestIds = new Set<string>();
    const knownDiscussionIds = new Set<string>();
    const seenChatUpdates = new Set<string>();
    const knownNewsIds = new Set<string>();

    let isNotificationsInitial = true;
    let isAnnouncementsInitial = true;
    let isFriendRequestsInitial = true;
    let isDiscussionsInitial = true;
    let isChatsInitial = true;
    let isNewsInitial = true;

    // 1. Friend Requests Listener
    try {
      const qFriendReq = query(
        collection(db, 'friend_requests'),
        where('toUid', '==', profile.uid),
        where('status', '==', 'pending')
      );
      const unsub = onSnapshot(qFriendReq, (snap) => {
        if (isFriendRequestsInitial) {
          snap.docs.forEach(doc => knownFriendRequestIds.add(doc.id));
          isFriendRequestsInitial = false;
          return;
        }
        snap.docChanges().forEach(change => {
          if (change.type === 'added' && !knownFriendRequestIds.has(change.doc.id)) {
            const data = change.doc.data();
            knownFriendRequestIds.add(change.doc.id);
            showLocalNotify(
              "New Friend Request",
              `${data.fromName || data.fromUsername || 'Someone'} passed you a friend request!`
            );
          }
        });
      }, (err) => console.log("Bg Notify: Friend Requests error:", err));
      unsubscribes.push(unsub);
    } catch (e) {
      console.log("Bg Notify: Friend requests subscriber failed:", e);
    }

    // 2. Direct Messages and Group Chat (chats)
    try {
      const qChats = query(
        collection(db, 'chats'),
        where('uids', 'array-contains', profile.uid)
      );
      const unsub = onSnapshot(qChats, (snap) => {
        if (isChatsInitial) {
          snap.docs.forEach(doc => {
            const d = doc.data();
            if (d.lastUpdatedAt) {
              seenChatUpdates.add(`${doc.id}_${d.lastUpdatedAt}`);
            }
          });
          isChatsInitial = false;
          return;
        }
        snap.docChanges().forEach(change => {
          if (change.type === 'added' || change.type === 'modified') {
            const data = change.doc.data();
            if (data.lastSenderId && data.lastSenderId !== profile.uid) {
              const signature = `${change.doc.id}_${data.lastUpdatedAt}`;
              if (!seenChatUpdates.has(signature)) {
                seenChatUpdates.add(signature);
                const title = data.type === 'dm' ? "Direct Message" : (data.name || "Study Alliance Chat");
                showLocalNotify(title, data.lastMessage || "New message received!");
              }
            }
          }
        });
      }, (err) => console.log("Bg Notify: Chats error:", err));
      unsubscribes.push(unsub);
    } catch (e) {
      console.log("Bg Notify: Chats subscription failed:", e);
    }

    // 3. User Notifications
    try {
      const qNotif = query(
        collection(db, 'notifications'),
        where('userId', '==', profile.uid)
      );
      const unsub = onSnapshot(qNotif, (snap) => {
        if (isNotificationsInitial) {
          snap.docs.forEach(doc => knownNotificationIds.add(doc.id));
          isNotificationsInitial = false;
          return;
        }
        snap.docChanges().forEach(change => {
          if (change.type === 'added' && !knownNotificationIds.has(change.doc.id)) {
            const data = change.doc.data();
            knownNotificationIds.add(change.doc.id);
            if (!data.isRead) {
              showLocalNotify(
                data.title || "New Notification",
                data.desc || data.message || "An update occurred."
              );
            }
          }
        });
      }, (err) => console.log("Bg Notify: Notifications error:", err));
      unsubscribes.push(unsub);
    } catch (e) {
      console.log("Bg Notify: Notifications trigger failed:", e);
    }

    // 4. Institutional Announcements (limited to last 15 to save reads)
    try {
      const qAnn = query(
        collection(db, 'announcements'),
        orderBy('createdAt', 'desc'),
        limit(15)
      );
      const unsub = onSnapshot(qAnn, (snap) => {
        if (isAnnouncementsInitial) {
          snap.docs.forEach(doc => knownAnnouncementIds.add(doc.id));
          isAnnouncementsInitial = false;
          return;
        }
        snap.docChanges().forEach(change => {
          if (change.type === 'added' && !knownAnnouncementIds.has(change.doc.id)) {
            const data = change.doc.data();
            knownAnnouncementIds.add(change.doc.id);
            
            // Check university filter
            if (data.At && profile.At && String(data.At).toLowerCase().trim() !== String(profile.At).toLowerCase().trim()) {
              return;
            }
            
            // Check if announcement targets us
            const userDept = (profile.department || '').toLowerCase();
            const userLevel = (profile.academicLevel || '100').replace('LVL', '').replace('lvl', '');
            
            let isTarget = false;
            if (data.targetType === 'all') isTarget = true;
            else if (data.targetType === 'uid' && data.targetValue === profile.uid) isTarget = true;
            else if (data.targetType === 'department' && (profile.department || '').toLowerCase().includes((data.targetValue || '').toLowerCase())) isTarget = true;
            else if (data.targetType === 'academicLevel' && (data.targetValue || '').replace('LVL', '').replace('lvl', '') === userLevel) isTarget = true;

            if (isTarget) {
              showLocalNotify(
                "New Announcement: " + (data.title || "Campus Bulletin"),
                data.desc || data.detail || "Academic board published an alert."
              );
            }
          }
        });
      }, (err) => console.log("Bg Notify: Announcements error:", err));
      unsubscribes.push(unsub);
    } catch (e) {
      console.log("Bg Notify: Announcements subscription failed:", e);
    }

    // 5. Discussion board listener removed to save Firestore reads (study groups notifications are disabled)

    // 6. News Board (news, limited to last 10 to save reads)
    try {
      const qNews = query(
        collection(db, 'news'),
        orderBy('createdAt', 'desc'),
        limit(10)
      );
      const unsub = onSnapshot(qNews, (snap) => {
        if (isNewsInitial) {
          snap.docs.forEach(doc => knownNewsIds.add(doc.id));
          isNewsInitial = false;
          return;
        }
        snap.docChanges().forEach(change => {
          if (change.type === 'added' && !knownNewsIds.has(change.doc.id)) {
            const data = change.doc.data();
            knownNewsIds.add(change.doc.id);
            if (data.At && profile.At && String(data.At).toLowerCase().trim() !== String(profile.At).toLowerCase().trim()) {
              return;
            }
            showLocalNotify(
              "News Board: " + (data.title || "Latest Update"),
              data.content || data.body || "New campus update posted"
            );
          }
        });
      }, (err) => console.log("Bg Notify: News Board error:", err));
      unsubscribes.push(unsub);
    } catch (e) {
      console.log("Bg Notify: News Board subscription failed:", e);
    }

    // Unsubscribe all trackers on cleanup or profile change
    return () => {
      unsubscribes.forEach(fn => {
        try {
          fn();
        } catch (e) {}
      });
    };
  }, [profile, isOffline]);

  const logout = async () => {
    try {
      setLoading(true);
      if (profile?.studentId) {
        saveLastLoggedInStudentId(profile.studentId);
      }
      await signOut(auth);
      setUser(null);
      setProfile(null);
      await AsyncStorage.removeItem('colearn_profile').catch(() => {});
      await AsyncStorage.removeItem('colearn_system_config').catch(() => {});
      await AsyncStorage.removeItem('colearn_promo_config').catch(() => {});
      // Note: We retain downloaded offline courses and student ID in SQLite
      // so if the same user or another user with identical courses logs in,
      // redundant re-syncing is completely skipped.
      try {
        clearUserProfileLocal();
      } catch (e) {
        console.log('Error clearing local user profile cache:', e);
      }
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthContext.Provider value={{ user, profile, systemConfig, promoConfig, loading, isOffline, logout }}>
      {children}

      {deviceLimitModalInfo.visible && deviceLimitModalInfo.admin && (
        <Modal
          visible={deviceLimitModalInfo.visible}
          transparent={true}
          animationType="fade"
          onRequestClose={() => setDeviceLimitModalInfo(prev => ({ ...prev, visible: false }))}
        >
          <View style={mobileDeviceLimitStyles.overlay}>
            <View style={mobileDeviceLimitStyles.card}>
              <View style={mobileDeviceLimitStyles.badge}>
                <Text style={mobileDeviceLimitStyles.badgeText}>
                  {deviceLimitModalInfo.admin.university} CAMPUS DESK
                </Text>
              </View>

              <Text style={mobileDeviceLimitStyles.title}>Device Limit Reached</Text>
              <Text style={mobileDeviceLimitStyles.description}>
                This account has reached the maximum of {deviceLimitModalInfo.deviceLimit} active {deviceLimitModalInfo.deviceLimit === 1 ? 'device' : 'devices'} for the current semester ({deviceLimitModalInfo.semester}).
              </Text>

              <View style={mobileDeviceLimitStyles.adminBox}>
                <Text style={mobileDeviceLimitStyles.adminRole}>Available Administrator</Text>
                <Text style={mobileDeviceLimitStyles.adminName}>{deviceLimitModalInfo.admin.name}</Text>
                <Text style={mobileDeviceLimitStyles.adminPhone}>{deviceLimitModalInfo.admin.phone}</Text>
              </View>

              <TouchableOpacity
                style={mobileDeviceLimitStyles.whatsappButton}
                activeOpacity={0.8}
                onPress={() => {
                  const msg = encodeURIComponent(
                    `Hello ${deviceLimitModalInfo.admin?.name}, I reached the ${deviceLimitModalInfo.deviceLimit}-device limit on my CoLearn account (${deviceLimitModalInfo.email}${deviceLimitModalInfo.studentId ? `, Student ID: ${deviceLimitModalInfo.studentId}` : ''}) for ${deviceLimitModalInfo.semester} semester. Please help reset or unlink my device.`
                  );
                  Linking.openURL(`https://wa.me/${deviceLimitModalInfo.admin?.whatsapp}?text=${msg}`).catch(() => {});
                }}
              >
                <Text style={mobileDeviceLimitStyles.whatsappButtonText}>💬 Chat on WhatsApp</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={mobileDeviceLimitStyles.callButton}
                activeOpacity={0.8}
                onPress={() => {
                  if (deviceLimitModalInfo.admin?.phone) {
                    Linking.openURL(`tel:${deviceLimitModalInfo.admin.phone.replace(/\s+/g, '')}`).catch(() => {});
                  }
                }}
              >
                <Text style={mobileDeviceLimitStyles.callButtonText}>📞 Call Administrator</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={mobileDeviceLimitStyles.dismissButton}
                activeOpacity={0.7}
                onPress={() => setDeviceLimitModalInfo(prev => ({ ...prev, visible: false }))}
              >
                <Text style={mobileDeviceLimitStyles.dismissButtonText}>Close</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>
      )}
    </AuthContext.Provider>
  );
}

const mobileDeviceLimitStyles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 24,
    width: '100%',
    maxWidth: 380,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.25,
    shadowRadius: 20,
    elevation: 10,
  },
  badge: {
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    marginBottom: 12,
  },
  badgeText: {
    color: '#D97706',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  title: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#111827',
    marginBottom: 8,
    textAlign: 'center',
  },
  description: {
    fontSize: 13,
    color: '#6B7280',
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 18,
  },
  adminBox: {
    backgroundColor: '#F3F4F6',
    borderRadius: 16,
    padding: 14,
    width: '100%',
    alignItems: 'center',
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  adminRole: {
    fontSize: 10,
    fontWeight: '700',
    color: '#9CA3AF',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 2,
  },
  adminName: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#1F2937',
    marginBottom: 2,
  },
  adminPhone: {
    fontSize: 13,
    color: '#4B5563',
    fontWeight: '500',
  },
  whatsappButton: {
    backgroundColor: '#10B981',
    borderRadius: 14,
    height: 48,
    width: '100%',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 8,
  },
  whatsappButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  callButton: {
    backgroundColor: '#F9FAFB',
    borderWidth: 1,
    borderColor: '#E5E7EB',
    borderRadius: 14,
    height: 44,
    width: '100%',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 8,
  },
  callButtonText: {
    color: '#374151',
    fontSize: 13,
    fontWeight: '600',
  },
  dismissButton: {
    paddingVertical: 8,
    width: '100%',
    alignItems: 'center',
  },
  dismissButtonText: {
    color: '#9CA3AF',
    fontSize: 13,
    fontWeight: '600',
  },
});

