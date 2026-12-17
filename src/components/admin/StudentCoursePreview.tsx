import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Eye,
  EyeOff,
  Filter,
  Search,
  Sparkles,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { DEPARTMENTS } from '../../constants/departments';
import {
  evaluateCoursesForLevel1StudentSync,
  normalizeAcademicLevel,
  normalizeDepartmentTarget,
  normalizeSemesterValue,
  type CourseVisibilityEvaluation,
  type StudentCourseExclusionReason,
} from '../../lib/courseFilter';
import type { Course, Discipline } from '../../types';

export interface PreviewUniversityRecord {
  id: string;
  name?: string;
  shortName?: string;
  currentSemester?: string;
  departments?: Array<string | { name?: string }>;
}

interface StudentCoursePreviewProps {
  courses: Course[];
  disciplines: Discipline[];
  universities: PreviewUniversityRecord[];
  globalSemester?: string;
  adminUniversityId: string;
  isLevel5: boolean;
  loadingDisciplines?: boolean;
}

const REASON_LABELS: Record<StudentCourseExclusionReason, string> = {
  disabled: 'Course is disabled',
  no_disciplines: 'Not assigned to any discipline',
  department_not_in_discipline: 'Department not in course discipline',
  departmental_restriction: 'Departmental course for another department',
  level_mismatch: 'Academic level mismatch',
  semester_mismatch: 'Different semester',
  university_mismatch: 'Different university',
};

export function StudentCoursePreview({
  courses,
  disciplines,
  universities,
  globalSemester,
  adminUniversityId,
  isLevel5,
  loadingDisciplines = false,
}: StudentCoursePreviewProps) {
  const normalizedAdminUni = (adminUniversityId || 'futo').toLowerCase().trim();

  const universityOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; currentSemester?: string; departments: string[] }>();

    for (const u of universities) {
      const id = String(u.id || '').toLowerCase().trim();
      if (!id) continue;
      const depts = Array.isArray(u.departments)
        ? u.departments
            .map((d) => (typeof d === 'string' ? d : d?.name || '').trim())
            .filter(Boolean)
        : [];
      map.set(id, {
        id,
        label: u.shortName || u.name || id.toUpperCase(),
        currentSemester: u.currentSemester,
        departments: depts,
      });
    }

    for (const c of courses) {
      const id = String(c.At || 'futo').toLowerCase().trim();
      if (!id) continue;
      if (!map.has(id)) {
        map.set(id, {
          id,
          label: id.toUpperCase(),
          departments: [],
        });
      }
    }

    if (!map.has(normalizedAdminUni)) {
      map.set(normalizedAdminUni, {
        id: normalizedAdminUni,
        label: normalizedAdminUni.toUpperCase(),
        departments: [],
      });
    }

    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [universities, courses, normalizedAdminUni]);

  const [selectedUni, setSelectedUni] = useState<string>(normalizedAdminUni);

  useEffect(() => {
    if (!isLevel5) {
      setSelectedUni(normalizedAdminUni);
    }
  }, [isLevel5, normalizedAdminUni]);

  const activeUniRecord = useMemo(
    () => universityOptions.find((u) => u.id === selectedUni) || universityOptions[0],
    [universityOptions, selectedUni]
  );

  // Build deduplicated sorted department list from university config, canonical list, and disciplines
  const departmentOptions = useMemo(() => {
    const byLower = new Map<string, string>();
    const addDept = (raw: string) => {
      const clean = raw.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!byLower.has(key)) {
        byLower.set(key, clean);
      }
    };

    (activeUniRecord?.departments || []).forEach(addDept);
    DEPARTMENTS.forEach(addDept);
    for (const d of disciplines) {
      for (const dept of d.departments || []) {
        const name = typeof dept === 'string' ? dept : (dept as any)?.name || '';
        addDept(name);
      }
    }

    return Array.from(byLower.values()).sort((a, b) => a.localeCompare(b));
  }, [activeUniRecord, disciplines]);

  const [selectedDepartment, setSelectedDepartment] = useState<string>('');
  const [selectedLevel, setSelectedLevel] = useState<string>('100');
  const [semesterMode, setSemesterMode] = useState<'live' | '1st' | '2nd'>('live');
  const [viewMode, setViewMode] = useState<'visible' | 'hidden'>('visible');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Pick a helpful default department once options load
  useEffect(() => {
    if (departmentOptions.length === 0) return;
    if (selectedDepartment && departmentOptions.some((d) => d.toLowerCase() === selectedDepartment.toLowerCase())) {
      return;
    }
    const preferred =
      departmentOptions.find((d) => d.toLowerCase() === 'computer science') ||
      departmentOptions[0];
    setSelectedDepartment(preferred);
  }, [departmentOptions, selectedDepartment]);

  const levelOptions = useMemo(() => {
    const levels = new Set<string>(['100', '200']);
    for (const c of courses) {
      const uni = (c.At || 'futo').toLowerCase().trim();
      if (uni !== (selectedUni || normalizedAdminUni)) continue;
      const norm = normalizeAcademicLevel(c.level);
      if (norm && /^\d+$/.test(norm)) {
        levels.add(norm);
      }
    }
    return Array.from(levels).sort((a, b) => Number(a) - Number(b));
  }, [courses, selectedUni, normalizedAdminUni]);

  const liveCampusSemester = useMemo(() => {
    // Mirrors AuthContext effectiveSystemConfig: university currentSemester takes precedence over global systemConfig
    return activeUniRecord?.currentSemester || globalSemester || '1st';
  }, [activeUniRecord, globalSemester]);

  const effectiveSemester = semesterMode === 'live' ? liveCampusSemester : semesterMode;
  const effectiveSemesterNorm = normalizeSemesterValue(effectiveSemester);
  const isHolidayLive = semesterMode === 'live' && effectiveSemesterNorm === 'none';

  const evaluations = useMemo<CourseVisibilityEvaluation[]>(() => {
    if (!selectedDepartment) return [];
    const results = evaluateCoursesForLevel1StudentSync(courses, disciplines, {
      department: selectedDepartment,
      academicLevel: selectedLevel,
      universityId: selectedUni || normalizedAdminUni,
      currentSemester: effectiveSemester,
      applyLevelFilter: true,
    });
    return results.sort((a, b) => String(a.course.code || '').localeCompare(String(b.course.code || '')));
  }, [courses, disciplines, selectedDepartment, selectedLevel, selectedUni, normalizedAdminUni, effectiveSemester]);

  const visibleCourses = useMemo(
    () => evaluations.filter((e) => e.visible),
    [evaluations]
  );

  // Courses in the selected campus and academic level that are hidden to this Level 1 student
  const hiddenSameLevelCourses = useMemo(
    () =>
      evaluations.filter(
        (e) =>
          !e.visible &&
          !e.reasons.includes('university_mismatch') &&
          !e.reasons.includes('level_mismatch')
      ),
    [evaluations]
  );

  const matchedDisciplineNames = useMemo(() => {
    const deptLower = selectedDepartment.toLowerCase().trim();
    if (!deptLower) return [];
    return disciplines
      .filter((d) =>
        (d.departments || []).some((dept: any) => {
          const name = typeof dept === 'string' ? dept : dept?.name || '';
          return name.toLowerCase().trim() === deptLower;
        })
      )
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  }, [disciplines, selectedDepartment]);

  const totalVisibleUnits = useMemo(
    () => visibleCourses.reduce((sum, item) => sum + (Number(item.course.units) || 3), 0),
    [visibleCourses]
  );

  const activeList = viewMode === 'visible' ? visibleCourses : hiddenSameLevelCourses;

  const filteredList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeList;
    return activeList.filter(({ course }) => {
      return (
        String(course.code || '').toLowerCase().includes(q) ||
        String(course.title || '').toLowerCase().includes(q)
      );
    });
  }, [activeList, searchQuery]);

  const describeExclusion = (item: CourseVisibilityEvaluation): string => {
    const parts: string[] = [];
    for (const reason of item.reasons) {
      if (reason === 'semester_mismatch') {
        if (effectiveSemesterNorm === 'none') {
          parts.push('Campus is in Holiday mode (none)');
        } else {
          parts.push(`Course is ${item.course.semester} semester (previewing ${effectiveSemesterNorm})`);
        }
      } else if (reason === 'department_not_in_discipline') {
        const names = item.assignedDisciplines.map((d) => d.name).filter(Boolean);
        parts.push(
          names.length > 0
            ? `Department not in course discipline (${names.join(', ')})`
            : REASON_LABELS[reason]
        );
      } else if (reason === 'departmental_restriction') {
        parts.push(
          item.course.department
            ? `Departmental course (${item.course.department} only)`
            : REASON_LABELS[reason]
        );
      } else {
        parts.push(REASON_LABELS[reason]);
      }
    }
    return parts.join(' • ');
  };

  return (
    <Card className="border-border/80">
      <CardHeader className="pb-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-lg">
              <Eye className="h-5 w-5 text-primary" />
              Student Course Visibility Preview
            </CardTitle>
            <CardDescription>
              Simulates the exact courses a Level 1 activated student sees using active CCMAS discipline rules, level, and semester filters.
            </CardDescription>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 p-1 self-start">
            <button
              type="button"
              onClick={() => setViewMode('visible')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                viewMode === 'visible'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Visible ({visibleCourses.length})
            </button>
            <button
              type="button"
              onClick={() => setViewMode('hidden')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                viewMode === 'hidden'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Hidden in {selectedLevel}L ({hiddenSameLevelCourses.length})
            </button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {/* Filter Controls */}
        <div className={`grid gap-4 ${isLevel5 ? 'md:grid-cols-4' : 'md:grid-cols-3'}`}>
          {isLevel5 && (
            <div className="space-y-1.5">
              <Label className="text-xs font-medium text-muted-foreground">University Campus</Label>
              <Select value={selectedUni} onValueChange={setSelectedUni}>
                <SelectTrigger>
                  <SelectValue placeholder="Select Campus" />
                </SelectTrigger>
                <SelectContent>
                  {universityOptions.map((u) => (
                    <SelectItem key={u.id} value={u.id}>
                      {u.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-muted-foreground">Student Department</Label>
            <Select value={selectedDepartment} onValueChange={setSelectedDepartment}>
              <SelectTrigger>
                <SelectValue placeholder="Select Department" />
              </SelectTrigger>
              <SelectContent>
                {departmentOptions.map((dept) => (
                  <SelectItem key={dept} value={dept}>
                    {dept}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-muted-foreground">Academic Level</Label>
            <Select value={selectedLevel} onValueChange={setSelectedLevel}>
              <SelectTrigger>
                <SelectValue placeholder="Select Level" />
              </SelectTrigger>
              <SelectContent>
                {levelOptions.map((lvl) => (
                  <SelectItem key={lvl} value={lvl}>
                    {lvl} Level
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-muted-foreground">Semester Filter</Label>
            <Select value={semesterMode} onValueChange={(v) => setSemesterMode(v as 'live' | '1st' | '2nd')}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="live">
                  Live Active ({liveCampusSemester === 'none' ? 'Holiday / None' : `${liveCampusSemester} Sem`})
                </SelectItem>
                <SelectItem value="1st">Override: 1st Semester</SelectItem>
                <SelectItem value="2nd">Override: 2nd Semester</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Summary Strip */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-y border-border/70 py-3 text-sm">
          <div className="flex flex-wrap items-center gap-6">
            <div>
              <div className="text-xs text-muted-foreground">Visible Courses</div>
              <div className="text-lg font-semibold tabular-nums">{visibleCourses.length}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">Credit Load</div>
              <div className="text-lg font-semibold tabular-nums">{totalVisibleUnits} units</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">Matched Disciplines</div>
              <div className="text-sm font-medium text-foreground">
                {loadingDisciplines
                  ? 'Loading...'
                  : matchedDisciplineNames.length > 0
                  ? matchedDisciplineNames.join(', ')
                  : 'None assigned'}
              </div>
            </div>
            {!isLevel5 && (
              <div>
                <div className="text-xs text-muted-foreground">Campus</div>
                <div className="text-sm font-medium uppercase">{activeUniRecord?.label || normalizedAdminUni}</div>
              </div>
            )}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter course code or title..."
              className="pl-8 h-9 text-sm"
            />
          </div>
        </div>

        {/* Contextual Warnings */}
        {isHolidayLive && (
          <div className="flex flex-col gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-medium text-amber-900 dark:text-amber-200">
                  Holiday Mode Active ({activeUniRecord?.label || selectedUni.toUpperCase()})
                </p>
                <p className="text-xs text-amber-800/80 dark:text-amber-300/80">
                  The active semester is currently set to &ldquo;none&rdquo;, so Level 1 students see 0 courses across student pages.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button type="button" size="sm" variant="outline" onClick={() => setSemesterMode('1st')}>
                Preview 1st Sem
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setSemesterMode('2nd')}>
                Preview 2nd Sem
              </Button>
            </div>
          </div>
        )}

        {!loadingDisciplines && selectedDepartment && matchedDisciplineNames.length === 0 && (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3.5 text-sm">
            <Filter className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div>
              <p className="font-medium text-destructive">
                No discipline includes &ldquo;{selectedDepartment}&rdquo;
              </p>
              <p className="text-xs text-muted-foreground">
                Level 1 students in this department will see 0 courses until the department is added to at least one discipline in Discipline Management.
              </p>
            </div>
          </div>
        )}

        {/* Course Results List */}
        {loadingDisciplines ? (
          <div className="py-10 text-center text-sm text-muted-foreground">
            Loading discipline mappings...
          </div>
        ) : filteredList.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border py-10 px-4 text-center">
            {viewMode === 'visible' ? (
              <div className="space-y-1">
                <BookOpen className="mx-auto h-6 w-6 text-muted-foreground/60" />
                <p className="text-sm font-medium">
                  {searchQuery
                    ? 'No visible courses match your search'
                    : `No courses visible to a Level 1 ${selectedLevel}L ${selectedDepartment} student`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {hiddenSameLevelCourses.length > 0 && !searchQuery ? (
                    <button
                      type="button"
                      onClick={() => setViewMode('hidden')}
                      className="text-primary underline underline-offset-4 hover:text-primary/80"
                    >
                      Inspect {hiddenSameLevelCourses.length} hidden {selectedLevel}L course{hiddenSameLevelCourses.length === 1 ? '' : 's'} to see why
                    </button>
                  ) : (
                    'Check discipline assignments, active semester, or disabled flags.'
                  )}
                </p>
              </div>
            ) : (
              <div className="space-y-1">
                <Sparkles className="mx-auto h-6 w-6 text-emerald-600/70" />
                <p className="text-sm font-medium">
                  {searchQuery
                    ? 'No hidden courses match your search'
                    : `All ${selectedLevel}L courses in this campus are visible to ${selectedDepartment}`}
                </p>
              </div>
            )}
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border overflow-hidden">
            {filteredList.map((item) => {
              const { course, matchedDisciplines, lockOrAllowByDiscipline } = item;
              const units = Number(course.units) || 3;

              return (
                <div
                  key={course.id}
                  className="flex flex-col gap-2 bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between hover:bg-muted/30 transition-colors"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      {viewMode === 'visible' ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <EyeOff className="h-4 w-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="font-mono text-sm font-semibold tracking-tight text-foreground">
                        {course.code}
                      </span>
                      <span className="truncate text-sm text-foreground/90">{course.title}</span>
                    </div>

                    {viewMode === 'visible' ? (
                      <p className="pl-6 text-xs text-muted-foreground">
                        Via{' '}
                        {matchedDisciplines
                          .map((d) => {
                            const mode = lockOrAllowByDiscipline[d.id];
                            return mode === 'lock' ? `${d.name} (Locked)` : d.name;
                          })
                          .join(', ')}
                        {normalizeDepartmentTarget(course.department)
                          ? ` • Departmental (${course.department})`
                          : ''}
                      </p>
                    ) : (
                      <p className="pl-6 text-xs text-amber-700 dark:text-amber-400">
                        {describeExclusion(item)}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-4 pl-6 sm:pl-0 shrink-0 text-xs text-muted-foreground tabular-nums">
                    <span>{course.level}L</span>
                    <span>{course.semester} Sem</span>
                    <span className="font-medium text-foreground">{units}u</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
