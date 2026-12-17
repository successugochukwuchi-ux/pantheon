import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ActivityIndicator,
  Dimensions,
  TouchableOpacity,
  AppState,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import {
  getAllDownloadedCourseIdsLocal,
  saveLastLoggedInStudentId,
  getLastLoggedInStudentId,
} from '../lib/db';
import {
  checkAndApplyAcademicUpdates,
  buildAcademicScopeSignature,
} from '../lib/academicSync';

const { width } = Dimensions.get('window');
const FOREGROUND_COOLDOWN_MS = 60 * 1000;

export function AutoDownloader() {
  const { user, profile, systemConfig, isOffline } = useAuth();
  const { colors: C } = useTheme();

  const [downloading, setDownloading] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState(0);
  const [downloadStatus, setDownloadStatus] = useState('');
  const [courseName, setCourseName] = useState('');

  const syncingRef = useRef(false);
  const lastCheckAtRef = useRef(0);

  const checkAndSyncCourses = useCallback(async (fromForeground = false) => {
    if (!user || !profile || !profile.isActivated || !systemConfig || isOffline) {
      return;
    }
    if (syncingRef.current) return;

    if (fromForeground && Date.now() - lastCheckAtRef.current < FOREGROUND_COOLDOWN_MS) {
      return;
    }

    try {
      const currentStudentId = (profile.studentId || profile.uid || '').trim();
      const lastStudentId = (getLastLoggedInStudentId() || '').trim();
      const activeSemester =
        !systemConfig.currentSemester || systemConfig.currentSemester === 'none'
          ? '1st'
          : systemConfig.currentSemester;

      const localDownloadedIds = getAllDownloadedCourseIdsLocal();
      const currentScopeSig = buildAcademicScopeSignature(profile, activeSemester);

      const [lastDownloadedSemester, lastSeenScopeSig, lastSeenUpdateStampRaw] =
        await Promise.all([
          AsyncStorage.getItem('colearn_last_downloaded_semester').catch(() => null),
          AsyncStorage.getItem('colearn_academic_scope_sig').catch(() => null),
          AsyncStorage.getItem('colearn_last_academic_update_stamp').catch(() => null),
        ]);

      const isDifferentUser = lastStudentId !== '' && lastStudentId !== currentStudentId;
      const scopeChanged = lastSeenScopeSig !== null && lastSeenScopeSig !== currentScopeSig;
      const isInitialOrEmpty = localDownloadedIds.length === 0 || lastDownloadedSemester !== activeSemester;

      const lastAcademicUpdateStamp = systemConfig?.lastAcademicUpdate
        ? Number(systemConfig.lastAcademicUpdate)
        : 0;
      const lastSeenUpdateStamp = lastSeenUpdateStampRaw ? Number(lastSeenUpdateStampRaw) : 0;
      const hasPendingAcademicUpdate =
        lastAcademicUpdateStamp > 0 && lastAcademicUpdateStamp > lastSeenUpdateStamp;

      // Zero-waste fast exit: nothing changed in student scope or academic update stamp
      if (
        !isDifferentUser &&
        !scopeChanged &&
        !isInitialOrEmpty &&
        !hasPendingAcademicUpdate &&
        lastSeenScopeSig === currentScopeSig
      ) {
        saveLastLoggedInStudentId(currentStudentId);
        return;
      }

      lastCheckAtRef.current = Date.now();
      syncingRef.current = true;

      const showFullModal = isDifferentUser || scopeChanged || isInitialOrEmpty;
      setDownloading(true);
      setIsMinimized(!showFullModal);
      setDownloadPercent(15);
      setCourseName(
        showFullModal
          ? `${profile.department || 'Academic'} (${profile.academicLevel || '100'}L)`
          : 'Academic Sync'
      );
      setDownloadStatus('Checking academic updates...');

      const result = await checkAndApplyAcademicUpdates(
        profile,
        systemConfig,
        (msg) => {
          setDownloadStatus(msg);
          setDownloadPercent((prev) => Math.min(92, prev + 8));
        },
        { forceFull: showFullModal }
      );

      setDownloadPercent(100);
      setDownloadStatus(
        result.hasUpdates ? 'Academic materials updated!' : 'All courses up to date.'
      );

      saveLastLoggedInStudentId(currentStudentId);
      await AsyncStorage.setItem('colearn_last_downloaded_uid', user.uid).catch(() => {});
      await AsyncStorage.setItem('colearn_last_downloaded_semester', activeSemester).catch(() => {});
      await AsyncStorage.setItem('colearn_academic_scope_sig', currentScopeSig).catch(() => {});
      if (lastAcademicUpdateStamp > 0) {
        await AsyncStorage.setItem(
          'colearn_last_academic_update_stamp',
          String(lastAcademicUpdateStamp)
        ).catch(() => {});
      }
    } catch (err) {
      console.error('[AutoDownloader] Course sync error:', err);
    } finally {
      setDownloading(false);
      setIsMinimized(false);
      syncingRef.current = false;
    }
  }, [
    user,
    profile?.uid,
    profile?.studentId,
    profile?.isActivated,
    profile?.department,
    profile?.academicLevel,
    profile?.level,
    profile?.At,
    systemConfig?.currentSemester,
    systemConfig?.lastAcademicUpdate,
    isOffline,
  ]);

  useEffect(() => {
    checkAndSyncCourses(false);
  }, [checkAndSyncCourses]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        checkAndSyncCourses(true);
      }
    });
    return () => sub.remove();
  }, [checkAndSyncCourses]);

  if (!downloading) return null;

  if (isMinimized) {
    return (
      <TouchableOpacity
        style={[styles.minimizedPill, { backgroundColor: C.ink }]}
        onPress={() => setIsMinimized(false)}
        activeOpacity={0.8}
      >
        <ActivityIndicator size="small" color={C.surface} style={{ marginRight: 8 }} />
        <Text style={[styles.minimizedText, { color: C.surface }]}>Syncing {downloadPercent}%</Text>
      </TouchableOpacity>
    );
  }

  return (
    <View style={[styles.overlay, { backgroundColor: 'rgba(0,0,0,0.7)' }]}>
      <View style={[styles.modal, { backgroundColor: C.surface }]}>
        <ActivityIndicator size="large" color={C.ink} style={{ marginBottom: 16 }} />
        <Text style={[styles.title, { color: C.ink }]}>Syncing Courses</Text>
        <Text style={[styles.subtitle, { color: C.inkMid }]}>{courseName}</Text>
        <Text style={[styles.status, { color: C.inkLight }]}>{downloadStatus}</Text>

        <View style={[styles.progressTrack, { backgroundColor: C.border }]}>
          <View style={[styles.progressFill, { backgroundColor: C.ink, width: `${downloadPercent}%` }]} />
        </View>
        <Text style={[styles.percent, { color: C.ink }]}>{downloadPercent}%</Text>

        <TouchableOpacity
          style={[styles.hideButton, { backgroundColor: C.bgAlt }]}
          onPress={() => setIsMinimized(true)}
          activeOpacity={0.8}
        >
          <Text style={[styles.hideButtonText, { color: C.ink }]}>Hide to Background</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 9999,
  },
  modal: {
    width: width * 0.85,
    padding: 24,
    borderRadius: 16,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.1,
    shadowRadius: 12,
    elevation: 8,
  },
  title: {
    fontFamily: 'DMSans_700Bold',
    fontSize: 18,
    marginBottom: 4,
  },
  subtitle: {
    fontFamily: 'DMSans_500Medium',
    fontSize: 16,
    marginBottom: 8,
    textAlign: 'center',
  },
  status: {
    fontFamily: 'DMSans_400Regular',
    fontSize: 14,
    marginBottom: 16,
    textAlign: 'center',
  },
  progressTrack: {
    width: '100%',
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
    marginBottom: 8,
  },
  progressFill: {
    height: '100%',
  },
  percent: {
    fontFamily: 'DMSans_700Bold',
    fontSize: 14,
  },
  minimizedPill: {
    position: 'absolute',
    bottom: 90,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 6,
    zIndex: 9999,
  },
  minimizedText: {
    color: '#FFF',
    fontFamily: 'DMSans_700Bold',
    fontSize: 13,
  },
  hideButton: {
    marginTop: 16,
    paddingVertical: 10,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
  },
  hideButtonText: {
    fontFamily: 'DMSans_700Bold',
    fontSize: 14,
  },
});
