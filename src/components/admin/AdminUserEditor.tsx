import React, { useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import { collection, doc, getDoc, getDocs, limit, query, updateDoc, where } from 'firebase/firestore';
import { db } from '../../firebase';
import {
  lookupProxiedUser,
  notifyProxiedMutation,
  ProxyAccessDeniedError,
  ProxyBackendUnavailableError,
} from '../../lib/adminProxyClient';
import { DEPARTMENTS } from '../../constants/departments';
import type { PreviewUniversityRecord } from './StudentCoursePreview';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { toast } from 'sonner';
import { AlertCircle, CheckCircle2, RotateCcw, Save, Search, UserCog } from 'lucide-react';

interface LoadedUserRecord {
  id: string;
  uid?: string;
  studentId?: string;
  email?: string;
  username?: string;
  username_lower?: string;
  department?: string;
  academicLevel?: string;
  mobileNumber?: string;
  level?: string;
  At?: string;
  isActivated?: boolean;
  isBanned?: boolean;
  isOnboarded?: boolean;
}

interface AdminUserEditorProps {
  adminUser: User | null;
  adminCampus: string;
  isLevel5: boolean;
  universities: PreviewUniversityRecord[];
}

const ACADEMIC_LEVEL_OPTIONS = [
  { value: '100', label: '100 Level' },
  { value: '200', label: '200 Level' },
  { value: '300', label: '300 Level' },
  { value: '400', label: '400 Level' },
  { value: '500', label: '500 Level' },
];

const CUSTOM_DEPT_VALUE = '__custom_department__';

function normalizeAcademicLevelValue(raw: string | number | undefined | null): string {
  const s = String(raw || '').trim();
  if (!s) return '100';
  if (s.toLowerCase() === 'vendor') return 'vendor';
  const match = s.match(/\d+/);
  if (match && ['100', '200', '300', '400', '500'].includes(match[0])) {
    return match[0];
  }
  return s;
}

export function AdminUserEditor({
  adminUser,
  adminCampus,
  isLevel5,
  universities,
}: AdminUserEditorProps) {
  const normalizedAdminCampus = (adminCampus || 'futo').toLowerCase().trim();

  const [searchTerm, setSearchTerm] = useState('');
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [loadedUser, setLoadedUser] = useState<LoadedUserRecord | null>(null);

  // Form fields
  const [username, setUsername] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [department, setDepartment] = useState('');
  const [customDepartment, setCustomDepartment] = useState('');
  const [useCustomDept, setUseCustomDept] = useState(false);
  const [academicLevel, setAcademicLevel] = useState('100');
  const [campusAt, setCampusAt] = useState(normalizedAdminCampus);
  const [isOnboarded, setIsOnboarded] = useState(true);

  const universityOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; departments: string[] }>();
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
        departments: depts,
      });
    }
    if (!map.has(normalizedAdminCampus)) {
      map.set(normalizedAdminCampus, {
        id: normalizedAdminCampus,
        label: normalizedAdminCampus.toUpperCase(),
        departments: [],
      });
    }
    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [universities, normalizedAdminCampus]);

  const activeCampusRecord = useMemo(() => {
    const target = (campusAt || normalizedAdminCampus).toLowerCase().trim();
    return universityOptions.find((u) => u.id === target);
  }, [universityOptions, campusAt, normalizedAdminCampus]);

  const departmentOptions = useMemo(() => {
    const byLower = new Map<string, string>();
    const add = (raw: string) => {
      const clean = raw.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!byLower.has(key)) byLower.set(key, clean);
    };

    (activeCampusRecord?.departments || []).forEach(add);
    DEPARTMENTS.forEach(add);
    if (loadedUser?.department) {
      add(loadedUser.department);
    }

    return Array.from(byLower.values()).sort((a, b) => a.localeCompare(b));
  }, [activeCampusRecord, loadedUser?.department]);

  const hydrateForm = (record: LoadedUserRecord) => {
    const resolvedCampus = (record.At || normalizedAdminCampus).toLowerCase().trim();
    const resolvedDept = String(record.department || '').trim();
    const resolvedLevel = normalizeAcademicLevelValue(record.academicLevel || '100');

    setUsername(record.username || '');
    setMobileNumber(record.mobileNumber || '');
    setAcademicLevel(resolvedLevel);
    setCampusAt(resolvedCampus);
    setIsOnboarded(record.isOnboarded ?? true);

    if (resolvedDept) {
      setDepartment(resolvedDept);
      setUseCustomDept(false);
      setCustomDepartment('');
    } else {
      setDepartment('');
      setUseCustomDept(false);
      setCustomDepartment('');
    }
  };

  const resolveUserDirect = async (term: string): Promise<LoadedUserRecord | null> => {
    const trimmed = term.trim();
    const lower = trimmed.toLowerCase();

    if (trimmed.includes('@')) {
      const snap = await getDocs(query(collection(db, 'users'), where('email', '==', trimmed), limit(1)));
      if (!snap.empty) {
        const d = snap.docs[0];
        return { id: d.id, ...d.data() } as LoadedUserRecord;
      }
      if (lower !== trimmed) {
        const snapLower = await getDocs(query(collection(db, 'users'), where('email', '==', lower), limit(1)));
        if (!snapLower.empty) {
          const d = snapLower.docs[0];
          return { id: d.id, ...d.data() } as LoadedUserRecord;
        }
      }
      return null;
    }

    if (/^\d{6,}$/.test(trimmed)) {
      const snap = await getDocs(query(collection(db, 'users'), where('studentId', '==', trimmed), limit(1)));
      if (!snap.empty) {
        const d = snap.docs[0];
        return { id: d.id, ...d.data() } as LoadedUserRecord;
      }
      return null;
    }

    // Try username_lower
    const byUsername = await getDocs(
      query(collection(db, 'users'), where('username_lower', '==', lower), limit(1))
    );
    if (!byUsername.empty) {
      const d = byUsername.docs[0];
      return { id: d.id, ...d.data() } as LoadedUserRecord;
    }

    // Try exact UID doc lookup as last resort
    if (trimmed.length >= 20) {
      const docSnap = await getDoc(doc(db, 'users', trimmed));
      if (docSnap.exists()) {
        return { id: docSnap.id, ...docSnap.data() } as LoadedUserRecord;
      }
    }

    return null;
  };

  const handleFindUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchTerm.trim();
    if (!trimmed) {
      toast.error('Enter a Student ID, email, or username.');
      return;
    }

    setSearching(true);
    setLookupError(null);

    try {
      let found: LoadedUserRecord | null = null;

      if (adminUser) {
        try {
          if (trimmed.includes('@')) {
            found = (await lookupProxiedUser(adminUser, { email: trimmed })) as LoadedUserRecord | null;
          } else if (/^\d{6,}$/.test(trimmed)) {
            found = (await lookupProxiedUser(adminUser, { studentId: trimmed })) as LoadedUserRecord | null;
          } else if (trimmed.length >= 20 && !trimmed.includes(' ')) {
            found = (await lookupProxiedUser(adminUser, { uid: trimmed })) as LoadedUserRecord | null;
          }
        } catch (err) {
          if (err instanceof ProxyAccessDeniedError) {
            setLoadedUser(null);
            setLookupError(err.message);
            toast.error(err.message);
            return;
          }
          if (!(err instanceof ProxyBackendUnavailableError)) {
            throw err;
          }
        }
      }

      if (!found) {
        found = await resolveUserDirect(trimmed);
      }

      if (!found) {
        setLoadedUser(null);
        setLookupError('No user matched that Student ID, email, or username.');
        toast.error('User not found.');
        return;
      }

      const targetCampus = (found.At || 'futo').toLowerCase().trim();
      if (!isLevel5 && targetCampus !== normalizedAdminCampus) {
        const msg = `Campus scope restriction: User "${found.studentId || found.email}" belongs to ${targetCampus.toUpperCase()}, outside your ${normalizedAdminCampus.toUpperCase()} campus.`;
        setLoadedUser(null);
        setLookupError(msg);
        toast.error(msg);
        return;
      }

      if (
        !isLevel5 &&
        (String(found.level || '') === '5' ||
          found.email?.toLowerCase() === 'successugochukwuchi@gmail.com')
      ) {
        const msg = 'Level 4 admins cannot edit Level 5 Overseer accounts.';
        setLoadedUser(null);
        setLookupError(msg);
        toast.error(msg);
        return;
      }

      setLoadedUser(found);
      hydrateForm(found);
      setLookupError(null);
    } catch (err: any) {
      const msg = err?.message || 'Failed to look up user.';
      setLookupError(msg);
      toast.error(msg);
    } finally {
      setSearching(false);
    }
  };

  const effectiveDepartment = useCustomDept ? customDepartment.trim() : department.trim();

  const hasChanges = useMemo(() => {
    if (!loadedUser) return false;
    const origUsername = String(loadedUser.username || '').trim();
    const origMobile = String(loadedUser.mobileNumber || '').trim();
    const origDept = String(loadedUser.department || '').trim();
    const origLevel = normalizeAcademicLevelValue(loadedUser.academicLevel || '100');
    const origCampus = (loadedUser.At || normalizedAdminCampus).toLowerCase().trim();
    const origOnboarded = loadedUser.isOnboarded ?? true;

    return (
      username.trim() !== origUsername ||
      mobileNumber.trim() !== origMobile ||
      effectiveDepartment !== origDept ||
      academicLevel !== origLevel ||
      (isLevel5 && campusAt.toLowerCase().trim() !== origCampus) ||
      isOnboarded !== origOnboarded
    );
  }, [
    loadedUser,
    username,
    mobileNumber,
    effectiveDepartment,
    academicLevel,
    isLevel5,
    campusAt,
    normalizedAdminCampus,
    isOnboarded,
  ]);

  const handleSaveChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loadedUser) return;

    const cleanUsername = username.trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 30 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
      toast.error('Username must be 3–30 characters using only letters, numbers, and underscores.');
      return;
    }

    if (!effectiveDepartment) {
      toast.error('Please select or enter a department.');
      return;
    }

    if (!academicLevel) {
      toast.error('Please select an academic level.');
      return;
    }

    const targetCampus = (loadedUser.At || 'futo').toLowerCase().trim();
    if (!isLevel5 && targetCampus !== normalizedAdminCampus) {
      toast.error('Cannot modify a user outside your campus.');
      return;
    }

    setSaving(true);
    try {
      const nextUsernameLower = cleanUsername.toLowerCase();
      const origUsernameLower = String(loadedUser.username_lower || loadedUser.username || '').toLowerCase().trim();

      if (nextUsernameLower !== origUsernameLower) {
        const dupSnap = await getDocs(
          query(collection(db, 'users'), where('username_lower', '==', nextUsernameLower), limit(2))
        );
        const conflict = dupSnap.docs.find((d) => d.id !== loadedUser.id);
        if (conflict) {
          toast.error(`Username "@${cleanUsername}" is already taken by another user.`);
          setSaving(false);
          return;
        }
      }

      const patch: Record<string, any> = {
        username: cleanUsername,
        username_lower: nextUsernameLower,
        mobileNumber: mobileNumber.trim(),
        department: effectiveDepartment,
        academicLevel,
        isOnboarded,
      };

      if (isLevel5 && campusAt.trim()) {
        patch.At = campusAt.toLowerCase().trim();
      }

      await updateDoc(doc(db, 'users', loadedUser.id), patch);

      const updatedUser: LoadedUserRecord = {
        ...loadedUser,
        ...patch,
      };
      setLoadedUser(updatedUser);
      hydrateForm(updatedUser);

      if (adminUser) {
        void notifyProxiedMutation(adminUser, [
          {
            key: 'users',
            op: 'upsert',
            docId: loadedUser.id,
            docData: updatedUser,
          },
        ]);
      }

      toast.success(`Updated profile info for ${cleanUsername}.`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update user details.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="border-border/80">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserCog className="h-5 w-5 text-primary" />
          Edit User Profile & Academic Info
        </CardTitle>
        <CardDescription>
          Look up a user from your campus by Student ID, email, or username to update their department, academic level, username, or contact details.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-6">
        <form onSubmit={handleFindUser} className="flex flex-col gap-3 sm:flex-row sm:items-end max-w-xl">
          <div className="space-y-1.5 flex-1">
            <Label htmlFor="admin-user-editor-search">Find User</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                id="admin-user-editor-search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Student ID, email, or username"
                className="pl-9"
              />
            </div>
          </div>
          <Button type="submit" disabled={searching || !searchTerm.trim()} className="shrink-0">
            {searching ? 'Searching...' : 'Load User'}
          </Button>
        </form>

        {lookupError && (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3.5 text-sm text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{lookupError}</span>
          </div>
        )}

        {loadedUser && (
          <form onSubmit={handleSaveChanges} className="space-y-5 border-t border-border/70 pt-5">
            {/* Unboxed User Identity Header */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-border/60 pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-base font-semibold text-foreground">
                    @{loadedUser.username || 'unnamed'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums">ID: {loadedUser.studentId || 'N/A'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{loadedUser.email || 'No email'}</span>
                  <span aria-hidden="true">·</span>
                  <span>Role Level {loadedUser.level || '1'}</span>
                  <span aria-hidden="true">·</span>
                  <span className="uppercase">{(loadedUser.At || 'futo')}</span>
                  <span aria-hidden="true">·</span>
                  <span>{loadedUser.isActivated ? 'Activated' : 'Unactivated'}</span>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => hydrateForm(loadedUser)}
                disabled={!hasChanges || saving}
                className="self-start sm:self-center gap-1.5 text-xs"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset
              </Button>
            </div>

            {/* Editable Profile Fields */}
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="edit-user-department">Department</Label>
                <Select
                  value={useCustomDept ? CUSTOM_DEPT_VALUE : department}
                  onValueChange={(val) => {
                    if (val === CUSTOM_DEPT_VALUE) {
                      setUseCustomDept(true);
                      setCustomDepartment(department);
                    } else {
                      setUseCustomDept(false);
                      setDepartment(val);
                    }
                  }}
                >
                  <SelectTrigger id="edit-user-department">
                    <SelectValue placeholder="Select Department" />
                  </SelectTrigger>
                  <SelectContent>
                    {departmentOptions.map((dept) => (
                      <SelectItem key={dept} value={dept}>
                        {dept}
                      </SelectItem>
                    ))}
                    <SelectItem value={CUSTOM_DEPT_VALUE}>Custom / Other Department...</SelectItem>
                  </SelectContent>
                </Select>
                {useCustomDept && (
                  <Input
                    value={customDepartment}
                    onChange={(e) => setCustomDepartment(e.target.value)}
                    placeholder="Enter exact department name"
                    className="mt-2"
                    required
                  />
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-user-academic-level">Academic Level</Label>
                <Select value={academicLevel} onValueChange={setAcademicLevel}>
                  <SelectTrigger id="edit-user-academic-level">
                    <SelectValue placeholder="Select Academic Level" />
                  </SelectTrigger>
                  <SelectContent>
                    {ACADEMIC_LEVEL_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                    {(loadedUser.academicLevel === 'vendor' || loadedUser.level === '3') && (
                      <SelectItem value="vendor">Vendor Account</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-user-username">Username</Label>
                <Input
                  id="edit-user-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value.replace(/[^a-zA-Z0-9_]/g, ''))}
                  placeholder="johndoe"
                  minLength={3}
                  maxLength={30}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-user-mobile">Mobile Number</Label>
                <Input
                  id="edit-user-mobile"
                  value={mobileNumber}
                  onChange={(e) => setMobileNumber(e.target.value)}
                  placeholder="+2348012345678"
                />
              </div>

              {isLevel5 && (
                <div className="space-y-1.5">
                  <Label htmlFor="edit-user-campus">University Campus</Label>
                  <Select value={campusAt} onValueChange={setCampusAt}>
                    <SelectTrigger id="edit-user-campus">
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

              <div className="flex items-center space-x-2.5 pt-2 md:col-span-2">
                <input
                  id="edit-user-onboarded"
                  type="checkbox"
                  checked={isOnboarded}
                  onChange={(e) => setIsOnboarded(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
                />
                <Label htmlFor="edit-user-onboarded" className="font-normal cursor-pointer text-sm text-muted-foreground">
                  Onboarding Completed (user bypasses setup screen on login)
                </Label>
              </div>
            </div>

            <CardFooter className="px-0 pt-2 pb-0 flex items-center justify-between gap-4">
              <span className="text-xs text-muted-foreground">
                {hasChanges ? 'Unsaved changes ready to apply.' : 'Profile is up to date.'}
              </span>
              <Button type="submit" disabled={!hasChanges || saving} className="gap-2">
                <Save className="h-4 w-4" />
                {saving ? 'Saving...' : 'Save Changes'}
              </Button>
            </CardFooter>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
