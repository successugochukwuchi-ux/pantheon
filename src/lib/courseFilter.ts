import { collection, getDocs, doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { Course, Discipline, UserProfile } from '../types';

export type StudentCourseExclusionReason =
  | 'university_mismatch'
  | 'disabled'
  | 'no_disciplines'
  | 'department_not_in_discipline'
  | 'departmental_restriction'
  | 'level_mismatch'
  | 'semester_mismatch';

export interface CourseVisibilityEvaluation {
  course: Course;
  visible: boolean;
  reasons: StudentCourseExclusionReason[];
  assignedDisciplines: Discipline[];
  matchedDisciplines: Discipline[];
  lockOrAllowByDiscipline: Record<string, 'allow' | 'lock'>;
}

export interface StudentCourseFilterParams {
  department?: string | null;
  academicLevel?: string | number | null;
  universityId?: string | null;
  currentSemester?: string | null;
  applyLevelFilter?: boolean;
}

export function normalizeDepartmentTarget(dept: string | undefined | null): string {
  const clean = String(dept || '').toLowerCase().trim();
  if (!clean || clean === 'general' || clean === 'all' || clean === 'all departments') {
    return '';
  }
  return clean;
}

export function normalizeAcademicLevel(lvl: string | number | undefined | null): string {
  if (!lvl) return '';
  const s = String(lvl).toLowerCase().replace(/lvl|level/gi, '').trim();
  const m = s.match(/\d+/);
  return m ? m[0] : s;
}

export function normalizeSemesterValue(sem: string | undefined | null): string {
  if (!sem) return '';
  const s = String(sem).toLowerCase().trim();
  if (s.includes('1') || s.includes('first') || s.includes('harmattan')) return '1st';
  if (s.includes('2') || s.includes('second') || s.includes('rain')) return '2nd';
  return s;
}

/**
 * Pure synchronous evaluator that applies the exact Level 1 activated student
 * course visibility rules using pre-loaded courses and disciplines (0 Firestore reads).
 */
export function evaluateCoursesForLevel1StudentSync(
  allCourses: Course[],
  disciplines: Discipline[],
  params: StudentCourseFilterParams
): CourseVisibilityEvaluation[] {
  const userUni = (params.universityId || 'futo').toLowerCase().trim();
  const userDept = (params.department || '').toLowerCase().trim();
  const userLevelNorm = normalizeAcademicLevel(params.academicLevel || '100');
  const activeSemesterNorm = normalizeSemesterValue(params.currentSemester || '1st');
  const applyLevelFilter = params.applyLevelFilter ?? true;

  return allCourses.map((course) => {
    const reasons: StudentCourseExclusionReason[] = [];

    // F. University (At) match
    const courseUni = (course.At || 'futo').toLowerCase().trim();
    if (courseUni !== userUni) {
      reasons.push('university_mismatch');
    }

    // A. The course must be visible i.e. the field "disabled" must be false
    if (course.disabled) {
      reasons.push('disabled');
    }

    // B. The course is assigned to one or more disciplines ('allow' or 'lock')
    const assignedDisciplines = disciplines.filter((d) => {
      const opt = d.courses?.[course.id];
      return opt === 'allow' || opt === 'lock';
    });

    if (assignedDisciplines.length === 0) {
      reasons.push('no_disciplines');
    }

    // C. The user's department is a part of the same discipline as the course
    const matchedDisciplines = userDept
      ? assignedDisciplines.filter((d) =>
          (d.departments || []).some((dept: any) => {
            const deptName = typeof dept === 'string' ? dept : dept?.name || '';
            return deptName.toLowerCase().trim() === userDept;
          })
        )
      : [];

    if (assignedDisciplines.length > 0 && matchedDisciplines.length === 0) {
      reasons.push('department_not_in_discipline');
    }

    // D. Departmental exclusivity: if marked as departmental for a specific department,
    // no other department may see it even within the same discipline.
    const courseTargetDept = normalizeDepartmentTarget(course.department);
    if (courseTargetDept && (!userDept || courseTargetDept !== userDept)) {
      reasons.push('departmental_restriction');
    }

    // E. Academic level match
    const courseLevelNorm = normalizeAcademicLevel(course.level);
    if (applyLevelFilter && userLevelNorm !== courseLevelNorm) {
      reasons.push('level_mismatch');
    }

    // G. Active semester match
    const courseSemesterNorm = normalizeSemesterValue(course.semester);
    if (courseSemesterNorm !== activeSemesterNorm) {
      reasons.push('semester_mismatch');
    }

    const lockOrAllowByDiscipline: Record<string, 'allow' | 'lock'> = {};
    for (const d of matchedDisciplines) {
      const opt = d.courses?.[course.id];
      if (opt === 'allow' || opt === 'lock') {
        lockOrAllowByDiscipline[d.id] = opt;
      }
    }

    return {
      course,
      visible: reasons.length === 0,
      reasons,
      assignedDisciplines,
      matchedDisciplines,
      lockOrAllowByDiscipline,
    };
  });
}

export function filterCoursesForLevel1StudentSync(
  allCourses: Course[],
  disciplines: Discipline[],
  params: StudentCourseFilterParams
): Course[] {
  return evaluateCoursesForLevel1StudentSync(allCourses, disciplines, params)
    .filter((item) => item.visible)
    .map((item) => item.course);
}

/**
 * Filter courses for students according to CCMAS curriculum discipline rules and levels.
 */
export async function getFilteredCoursesForStudent(
  allCourses: Course[],
  profile: UserProfile | null | undefined,
  applyLevelFilter = true,
  currentSemester?: string
): Promise<Course[]> {
  const isLevel5 = profile?.level === '5' || profile?.email?.toLowerCase() === 'successugochukwuchi@gmail.com';
  const isLevel4 = profile?.level === '4' || isLevel5;
  const userUni = (profile?.At || 'futo').toLowerCase().trim();

  // If not Level 5 superadmin, restrict courses to the user's university
  const uniCourses = isLevel5
    ? allCourses
    : allCourses.filter(course => (course.At || 'futo').toLowerCase().trim() === userUni);

  const visibleCourses = uniCourses.filter(course => isLevel4 || !course.disabled);

  if (!profile) return [];

  // Level 5 (superadmin) can see everything
  if (isLevel5) {
    return allCourses;
  }

  // Level 4 (university admin) can see all courses from their own university
  if (profile.level === '4') {
    return visibleCourses;
  }

  // Level 3 (vendors) can see all non-disabled courses from their university
  if (profile.level === '3') {
    return visibleCourses;
  }

  try {
    const disciplineSnap = await getDocs(collection(db, 'disciplines'));
    const disciplines = disciplineSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Discipline));

    // Fetch currentSemester if not passed
    let activeSemester = currentSemester;
    if (!activeSemester) {
      try {
        const configSnap = await getDoc(doc(db, 'system', 'config'));
        if (configSnap.exists()) {
          activeSemester = configSnap.data().currentSemester || '1st';
        }
      } catch (err) {
        console.error("Error fetching system config in courseFilter:", err);
      }
    }
    if (!activeSemester) {
      activeSemester = '1st';
    }

    return filterCoursesForLevel1StudentSync(visibleCourses, disciplines, {
      department: profile.department,
      academicLevel: profile.academicLevel || profile.level || '100',
      universityId: profile.At || 'futo',
      currentSemester: activeSemester,
      applyLevelFilter,
    });
  } catch (error) {
    console.error("Error filtering courses by discipline:", error);
    return [];
  }
}
