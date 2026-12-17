import { collection, getDocs, doc, getDoc } from 'firebase/firestore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { db } from './firebase';
import { sortCoursesAlphabetically } from './noteCache';

let memoryDisciplines: any[] | null = null;
let memoryDisciplinesTime = 0;
let memorySemester: string | null = null;
let inFlightDisciplinesPromise: Promise<any[]> | null = null;
const MEMORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DISCIPLINES_FETCH_TIMEOUT_MS = 12000; // 12 seconds so fresh logins after data wipe don't prematurely fail

export function normalizeDepartmentTarget(dept: string | undefined | null): string {
  const clean = String(dept || '').toLowerCase().trim();
  if (!clean || clean === 'general' || clean === 'all' || clean === 'all departments') {
    return '';
  }
  return clean;
}

function normalizeLvl(lvl: string | number | undefined | null): string {
  if (!lvl) return '';
  const s = String(lvl).toLowerCase().replace(/lvl|level/gi, '').trim();
  const m = s.match(/\d+/);
  return m ? m[0] : s;
}

function normalizeSemester(sem: string | undefined | null): string {
  if (!sem) return '';
  const s = String(sem).toLowerCase().trim();
  if (s.includes('1') || s.includes('first') || s.includes('harmattan')) return '1st';
  if (s.includes('2') || s.includes('second') || s.includes('rain')) return '2nd';
  return s;
}

export function setDisciplinesCache(disciplines: any[]): void {
  if (!Array.isArray(disciplines) || disciplines.length === 0) return;
  const now = Date.now();
  memoryDisciplines = disciplines;
  memoryDisciplinesTime = now;
  AsyncStorage.setItem('colearn_disciplines_cache', JSON.stringify(disciplines)).catch(() => {});
  AsyncStorage.setItem('colearn_disciplines_cache_ts', String(now)).catch(() => {});
}

export function invalidateDisciplinesCache(): void {
  memoryDisciplines = null;
  memoryDisciplinesTime = 0;
  AsyncStorage.multiRemove(['colearn_disciplines_cache', 'colearn_disciplines_cache_ts']).catch(() => {});
}

async function fetchFreshDisciplines(): Promise<any[]> {
  if (inFlightDisciplinesPromise) {
    return inFlightDisciplinesPromise;
  }

  inFlightDisciplinesPromise = (async () => {
    try {
      const disciplineSnap = await Promise.race([
        getDocs(collection(db, 'disciplines')),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Disciplines fetch timeout')), DISCIPLINES_FETCH_TIMEOUT_MS)
        ),
      ]);
      const fresh = (disciplineSnap as any).docs.map((d: any) => ({ id: d.id, ...d.data() }));
      if (fresh.length > 0) {
        setDisciplinesCache(fresh);
        return fresh;
      }
      return memoryDisciplines || [];
    } catch {
      return memoryDisciplines || [];
    } finally {
      inFlightDisciplinesPromise = null;
    }
  })();

  return inFlightDisciplinesPromise;
}

async function getDisciplinesCached(): Promise<any[]> {
  const now = Date.now();
  if (memoryDisciplines && memoryDisciplines.length > 0 && now - memoryDisciplinesTime < MEMORY_CACHE_TTL_MS) {
    return memoryDisciplines;
  }

  // Try AsyncStorage first so warm cold-starts consume 0 Firestore reads
  if (!memoryDisciplines || memoryDisciplines.length === 0) {
    try {
      const [cached, tsRaw] = await Promise.all([
        AsyncStorage.getItem('colearn_disciplines_cache'),
        AsyncStorage.getItem('colearn_disciplines_cache_ts'),
      ]);
      if (cached) {
        const parsed = JSON.parse(cached);
        const cachedTs = tsRaw ? Number(tsRaw) : 0;
        if (Array.isArray(parsed) && parsed.length > 0) {
          memoryDisciplines = parsed;
          memoryDisciplinesTime = cachedTs > 0 ? cachedTs : now;
          // Refresh quietly only if cache is older than 24h
          if (!cachedTs || now - cachedTs >= MEMORY_CACHE_TTL_MS) {
            void fetchFreshDisciplines();
          }
          return memoryDisciplines;
        }
      }
    } catch {}
  }

  return await fetchFreshDisciplines();
}

export async function ensureDisciplinesCached(): Promise<any[]> {
  const cached = await getDisciplinesCached();
  if (cached.length > 0) return cached;
  return await fetchFreshDisciplines();
}

/**
 * Pure synchronous filter applying exact CCMAS discipline + departmental exclusivity rules:
 * - Course must match campus, enabled status, academic level (when enabled), and active semester.
 * - Course must belong ('allow' or 'lock') to a discipline that contains the student's department.
 * - If a course is marked as departmental for a specific department, ONLY that department sees it
 *   (and it still must belong to the student's discipline).
 */
export function filterCoursesForLevel1StudentSync(
  visibleCourses: any[],
  disciplines: any[],
  params: {
    department?: string | null;
    academicLevel?: string | number | null;
    universityId?: string | null;
    activeSemester: string;
    applyLevelFilter?: boolean;
  }
): any[] {
  if (!Array.isArray(disciplines) || disciplines.length === 0) {
    return [];
  }

  const userDept = (params.department || '').toLowerCase().trim();
  if (!userDept) return [];

  const userUni = (params.universityId || 'futo').toLowerCase().trim();
  const userLevelNorm = normalizeLvl(params.academicLevel || '100');
  const activeSemesterNorm = normalizeSemester(params.activeSemester);
  const applyLevelFilter = params.applyLevelFilter ?? true;

  const filtered = visibleCourses.filter((course) => {
    if (course.disabled === 1 || course.disabled === true) {
      return false;
    }

    const courseUni = (course.At || 'futo').toLowerCase().trim();
    if (userUni !== courseUni) {
      return false;
    }

    // 1. Course must be assigned to at least one discipline that contains the student's department
    const courseDisciplines = disciplines.filter((d) => {
      const opt = d.courses?.[course.id];
      return opt === 'allow' || opt === 'lock';
    });

    const hasSharedDiscipline = courseDisciplines.some((d) =>
      (d.departments || []).some((dept: any) => {
        const deptName = typeof dept === 'string' ? dept : dept?.name || '';
        return deptName.toLowerCase().trim() === userDept;
      })
    );

    if (!hasSharedDiscipline) {
      return false;
    }

    // 2. Departmental exclusivity: if targeted at a specific department, hide from all other departments
    // even within the same discipline.
    const courseTargetDept = normalizeDepartmentTarget(course.department);
    if (courseTargetDept && courseTargetDept !== userDept) {
      return false;
    }

    // 3. Level and semester checks
    if (applyLevelFilter) {
      const courseLevelNorm = normalizeLvl(course.level);
      if (userLevelNorm !== courseLevelNorm) {
        return false;
      }
    }

    const courseSemesterNorm = normalizeSemester(course.semester);
    if (courseSemesterNorm !== activeSemesterNorm) {
      return false;
    }

    return true;
  });

  return sortCoursesAlphabetically(filtered);
}

/**
 * Filter courses for students according to CCMAS curriculum discipline rules and levels (Mobile Version).
 * Always returns courses sorted alphabetically by course code.
 */
export async function getFilteredCoursesForStudent(
  allCourses: any[],
  profile: any,
  applyLevelFilter = true,
  currentSemester?: string
): Promise<any[]> {
  const isLevel5 =
    profile?.level === '5' ||
    profile?.permissionLevel === '5' ||
    profile?.email?.toLowerCase() === 'successugochukwuchi@gmail.com';
  const isLevel4 = profile?.level === '4' || profile?.permissionLevel === '4' || isLevel5;
  const userUni = (profile?.At || 'futo').toLowerCase().trim();

  // If not Level 5 superadmin, restrict courses to user's university
  const uniCourses = isLevel5
    ? allCourses
    : allCourses.filter((course) => (course.At || 'futo').toLowerCase().trim() === userUni);

  const visibleCourses = uniCourses.filter(
    (course) => isLevel4 || !(course.disabled === 1 || course.disabled === true)
  );

  if (!profile) return [];

  if (isLevel5) {
    return sortCoursesAlphabetically(allCourses);
  }

  if (profile.level === '4' || profile.permissionLevel === '4') {
    return sortCoursesAlphabetically(visibleCourses);
  }

  if (profile.level === '3' || profile.permissionLevel === '3') {
    return sortCoursesAlphabetically(visibleCourses);
  }

  try {
    const disciplines = await getDisciplinesCached();

    let activeSemester = currentSemester || memorySemester || undefined;
    if (!activeSemester) {
      try {
        const cached = await AsyncStorage.getItem('colearn_system_config_cache');
        if (cached) {
          activeSemester = JSON.parse(cached).currentSemester || '1st';
          memorySemester = activeSemester || null;
        }
      } catch {}

      if (!activeSemester) {
        try {
          const configSnap = await Promise.race([
            getDoc(doc(db, 'system', 'config')),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Network timeout')), 4000)),
          ]);
          if ((configSnap as any).exists()) {
            activeSemester = (configSnap as any).data().currentSemester || '1st';
            memorySemester = activeSemester || null;
            AsyncStorage.setItem(
              'colearn_system_config_cache',
              JSON.stringify({ currentSemester: activeSemester })
            ).catch(() => {});
          }
        } catch {}
      }
    } else {
      memorySemester = activeSemester;
    }

    if (!activeSemester || activeSemester === 'none') {
      activeSemester = '1st';
    }

    return filterCoursesForLevel1StudentSync(visibleCourses, disciplines, {
      department: profile.department,
      academicLevel: profile.academicLevel || profile.level || '100',
      universityId: profile.At || 'futo',
      activeSemester,
      applyLevelFilter,
    });
  } catch (error) {
    console.error('Error filtering courses by discipline:', error);
    return [];
  }
}
