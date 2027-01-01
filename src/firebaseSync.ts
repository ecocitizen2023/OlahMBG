import {
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { auth, db, googleProvider, TEACHER_EMAIL, OperationType, handleFirestoreError } from './firebase';

const STORAGE_KEY = 'olahmbg_smpn8_v4_data';
const MIGRATION_KEY = 'olahmbg_smpn8_v4_cloud_migrated_v1';

const VALID_REPORT_STATUSES = ['Belum dipilih', 'Sedang dikerjakan', 'Selesai'] as const;
const VALID_SOLUTION_STATUSES = ['Belum diajukan', 'Menunggu', 'Perlu revisi', 'Disetujui'] as const;
const VALID_HELP_FILE_KINDS = ['pdf', 'image', 'doc', 'ppt', 'other'] as const;
const ALLOWED_HELP_MIMES = new Set<string>([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
]);
const STAGE_IDS = [1, 2, 3, 4] as const;

type Dict = Record<string, any>;

interface OlahMBGAppBridge {
  onCloudData: (payload: { reports: Dict[]; groups: Dict[]; ready: boolean }) => void;
  onHelpFiles?: (files: Dict[]) => void;
  onSyncError?: (message: string) => void;
  onSyncStatus?: (status: 'connecting' | 'synced' | 'error') => void;
  onTeacherAuthChange?: (info: { signedIn: boolean; email: string; authReady: boolean }) => void;
}

declare global {
  interface Window {
    OlahMBGAppBridge?: OlahMBGAppBridge;
    OlahMBGCloud?: typeof cloudApi;
  }
}

function clampStr(value: unknown, maxLen: number): string {
  const s = typeof value === 'string' ? value : String(value ?? '');
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanId(value: unknown, fallbackPrefix = 'id'): string {
  const raw = String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return raw || `${fallbackPrefix}_${Date.now().toString(36)}`;
}

function sanitizeScore(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (Number.isNaN(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function sanitizeStageAssessment(raw: unknown): { score: number | null; comment: string; gradedAt: string } {
  const obj = raw && typeof raw === 'object' ? (raw as Dict) : {};
  return {
    score: sanitizeScore(obj.score),
    comment: clampStr(obj.comment, 2000),
    gradedAt: clampStr(obj.gradedAt, 64),
  };
}

function sanitizeReport(raw: Dict): Dict {
  const id = cleanId(raw.id, 'rep');
  const status = (VALID_REPORT_STATUSES as readonly string[]).includes(raw.status)
    ? raw.status
    : 'Belum dipilih';
  const chosenIdsRaw = Array.isArray(raw.chosenByGroupIds) ? raw.chosenByGroupIds : [];
  const chosenByGroupIds = chosenIdsRaw
    .map((gid) => String(gid ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128))
    .filter(Boolean)
    .slice(0, 30);
  const rawChosen = typeof raw.chosenByGroupId === 'string'
    ? raw.chosenByGroupId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128)
    : '';
  const chosenByGroupId = rawChosen || chosenByGroupIds[0] || '';
  const foto = clampStr(raw.foto, 200000);
  return {
    id,
    namaPelapor: clampStr(raw.namaPelapor || 'Warga Sekolah', 120).trim() || 'Warga Sekolah',
    lokasi: clampStr(raw.lokasi || '-', 200).trim() || '-',
    jenis: clampStr(raw.jenis || 'Sisa makanan MBG', 120).trim() || 'Sisa makanan MBG',
    tanggal: clampStr(raw.tanggal || new Date().toISOString().slice(0, 10), 30),
    keterangan: clampStr(raw.keterangan || '-', 3000).trim() || '-',
    foto,
    status,
    chosenByGroupId,
    chosenByGroupIds,
    createdAt: clampStr(raw.createdAt || new Date().toISOString(), 64),
  };
}

function sanitizeGroup(raw: Dict): Dict {
  const id = cleanId(raw.id, 'grp');
  const rawSol = raw.solution && typeof raw.solution === 'object' ? (raw.solution as Dict) : {};
  const solStatus = (VALID_SOLUTION_STATUSES as readonly string[]).includes(rawSol.status)
    ? rawSol.status
    : 'Belum diajukan';
  const rawSa = raw.stageAssessments && typeof raw.stageAssessments === 'object'
    ? (raw.stageAssessments as Dict)
    : {};
  const reportIdRaw = typeof raw.reportId === 'string'
    ? raw.reportId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128)
    : '';
  return {
    id,
    name: clampStr(raw.name || 'Kelompok', 120).trim() || 'Kelompok',
    kelas: clampStr(raw.kelas || 'IX', 60).trim() || 'IX',
    members: clampStr(raw.members || '-', 600).trim() || '-',
    reportId: reportIdRaw,
    solution: {
      title: clampStr(rawSol.title, 160),
      microorganism: clampStr(rawSol.microorganism, 160),
      description: clampStr(rawSol.description, 3000),
      status: solStatus,
      teacherNote: clampStr(rawSol.teacherNote, 2000),
      submittedAt: clampStr(rawSol.submittedAt, 64),
      reviewedAt: clampStr(rawSol.reviewedAt, 64),
    },
    stageAssessments: {
      '1': sanitizeStageAssessment(rawSa['1'] ?? rawSa[1]),
      '2': sanitizeStageAssessment(rawSa['2'] ?? rawSa[2]),
      '3': sanitizeStageAssessment(rawSa['3'] ?? rawSa[3]),
      '4': sanitizeStageAssessment(rawSa['4'] ?? rawSa[4]),
    },
    teacherAssessment: sanitizeStageAssessment(raw.teacherAssessment),
    createdAt: clampStr(raw.createdAt || new Date().toISOString(), 64),
  };
}

function sanitizeStage(stageId: number, raw: Dict | undefined): Dict {
  const s = raw && typeof raw === 'object' ? raw : {};
  const validStageId = STAGE_IDS.includes(stageId as (typeof STAGE_IDS)[number]) ? stageId : 1;
  const timelineRaw = Array.isArray(s.timeline) ? s.timeline : [];
  const timeline = timelineRaw.slice(0, 30).map((row) => {
    const r = row && typeof row === 'object' ? (row as Dict) : {};
    return {
      waktu: clampStr(r.waktu, 120),
      kegiatan: clampStr(r.kegiatan, 500),
      pj: clampStr(r.pj, 160),
    };
  });
  const obsRaw = Array.isArray(s.observations) ? s.observations : [];
  const observations = obsRaw.slice(0, 30).map((row) => {
    const r = row && typeof row === 'object' ? (row as Dict) : {};
    return {
      hari: clampStr(r.hari, 120),
      perubahan: clampStr(r.perubahan, 600),
      catatan: clampStr(r.catatan, 600),
    };
  });
  const photosRaw = Array.isArray(s.photos) ? s.photos : [];
  const photos = photosRaw
    .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 200000)
    .slice(0, 3);

  return {
    stageId: validStageId,
    orientasi: clampStr(s.orientasi, 4000),
    tools: clampStr(s.tools, 4000),
    steps: clampStr(s.steps, 4000),
    notes: clampStr(s.notes, 4000),
    timeline,
    execution: clampStr(s.execution, 4000),
    posterTitle: clampStr(s.posterTitle, 200),
    posterSummary: clampStr(s.posterSummary, 4000),
    observations,
    presentationTitle: clampStr(s.presentationTitle, 200),
    presentationLink: clampStr(s.presentationLink, 500),
    bentuk: clampStr(s.bentuk, 2000),
    bau: clampStr(s.bau, 2000),
    manfaat: clampStr(s.manfaat, 2000),
    kesesuaian: clampStr(s.kesesuaian, 2000),
    berhasil: clampStr(s.berhasil, 3000),
    perbaiki: clampStr(s.perbaiki, 3000),
    pelajaran: clampStr(s.pelajaran, 3000),
    photos,
    completed: Boolean(s.completed),
    updatedAt: clampStr(s.updatedAt, 64),
  };
}

function sanitizeReview(raw: Dict): Dict {
  const id = cleanId(raw.id, 'rev');
  const stageNum = Math.max(1, Math.min(4, Math.round(Number(raw.stageId) || 1)));
  const ratingNum = Math.max(1, Math.min(5, Math.round(Number(raw.rating) || 1)));
  return {
    id,
    stageId: stageNum,
    reviewer: clampStr(raw.reviewer || 'Masyarakat', 120).trim() || 'Masyarakat',
    role: clampStr(raw.role || 'Masyarakat Sekolah', 80).trim() || 'Masyarakat Sekolah',
    rating: ratingNum,
    comment: clampStr(raw.comment || '-', 2000).trim() || '-',
    createdAt: clampStr(raw.createdAt || new Date().toISOString().slice(0, 10), 64),
  };
}

function sanitizeHelpFile(raw: Dict): Dict {
  const id = cleanId(raw.id, 'hf');
  const mimeType = ALLOWED_HELP_MIMES.has(String(raw.mimeType || ''))
    ? String(raw.mimeType)
    : 'application/pdf';
  const kind = (VALID_HELP_FILE_KINDS as readonly string[]).includes(String(raw.kind || ''))
    ? String(raw.kind)
    : mimeType === 'application/pdf'
      ? 'pdf'
      : mimeType.startsWith('image/')
        ? 'image'
        : mimeType.includes('presentation') || mimeType.includes('powerpoint')
          ? 'ppt'
          : mimeType.includes('word')
            ? 'doc'
            : 'other';
  const sizeNum = Math.max(1, Math.min(716800, Math.round(Number(raw.size) || 1)));
  return {
    id,
    name: clampStr(raw.name || 'Materi', 180).trim() || 'Materi',
    mimeType,
    kind,
    size: sizeNum,
    dataUrl: clampStr(raw.dataUrl, 960000),
    createdAt: clampStr(raw.createdAt || new Date().toISOString(), 64),
  };
}

function reportError(err: unknown, fallbackMessage: string): void {
  console.error('OlahMBG Cloud Sync:', err);
  window.OlahMBGAppBridge?.onSyncStatus?.('error');
  window.OlahMBGAppBridge?.onSyncError?.(fallbackMessage);
}

// ============ REAL-TIME CLOUD STATE ============
const reportsMap = new Map<string, Dict>();
const groupsMap = new Map<string, Dict>();
const helpFilesMap = new Map<string, Dict>();
const stagesByGroup = new Map<string, Dict>();
const reviewsByGroup = new Map<string, Dict[]>();
const groupUnsubs = new Map<string, { stages: Unsubscribe; reviews: Unsubscribe }>();

let reportsLoaded = false;
let groupsLoaded = false;
let migrationDone = false;
let emitTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let currentUser: User | null = null;
let authReady = false;

function isVerifiedTeacher(user: User | null): boolean {
  return Boolean(
    user &&
      user.emailVerified &&
      user.email &&
      user.email.toLowerCase() === TEACHER_EMAIL.toLowerCase()
  );
}

function notifyAuthState(): void {
  const signedIn = isVerifiedTeacher(currentUser);
  window.OlahMBGAppBridge?.onTeacherAuthChange?.({
    signedIn,
    email: signedIn && currentUser?.email ? currentUser.email : '',
    authReady,
  });
}

function scheduleEmit(): void {
  if (!reportsLoaded || !groupsLoaded) return;
  if (emitTimer) clearTimeout(emitTimer);
  emitTimer = setTimeout(() => {
    emitTimer = null;
    const reports = Array.from(reportsMap.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
    const groups = Array.from(groupsMap.values())
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .map((g) => ({
        ...g,
        stages: stagesByGroup.get(g.id) || {},
        communityReviews: reviewsByGroup.get(g.id) || [],
      }));
    window.OlahMBGAppBridge?.onSyncStatus?.('synced');
    window.OlahMBGAppBridge?.onCloudData?.({ reports, groups, ready: true });
  }, 40);
}

function attachGroupSubListeners(groupId: string): void {
  if (groupUnsubs.has(groupId)) return;

  const stagesPath = `groups/${groupId}/stages`;
  const stagesQuery = query(
    collection(db, 'groups', groupId, 'stages'),
    where('stageId', 'in', [1, 2, 3, 4]),
    limit(10)
  );
  const stagesUnsub = onSnapshot(
    stagesQuery,
    (snap) => {
      const stageObj: Dict = {};
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const sid = Number(d.stageId || docSnap.id);
        if (sid >= 1 && sid <= 4) {
          stageObj[sid] = d;
        }
      });
      stagesByGroup.set(groupId, stageObj);
      scheduleEmit();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, stagesPath);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menyinkronkan progres tahap kelompok.');
      }
    }
  );

  const reviewsPath = `groups/${groupId}/reviews`;
  const reviewsQuery = query(
    collection(db, 'groups', groupId, 'reviews'),
    where('rating', 'in', [1, 2, 3, 4, 5]),
    limit(100)
  );
  const reviewsUnsub = onSnapshot(
    reviewsQuery,
    (snap) => {
      const list: Dict[] = [];
      snap.forEach((docSnap) => {
        list.push(docSnap.data());
      });
      list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      reviewsByGroup.set(groupId, list);
      scheduleEmit();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, reviewsPath);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menyinkronkan ulasan masyarakat.');
      }
    }
  );

  groupUnsubs.set(groupId, { stages: stagesUnsub, reviews: reviewsUnsub });
}

function detachGroupSubListeners(groupId: string): void {
  const subs = groupUnsubs.get(groupId);
  if (subs) {
    subs.stages();
    subs.reviews();
    groupUnsubs.delete(groupId);
  }
  stagesByGroup.delete(groupId);
  reviewsByGroup.delete(groupId);
}

async function migrateLocalDataOnce(): Promise<void> {
  if (migrationDone || !reportsLoaded || !groupsLoaded) return;
  migrationDone = true;

  try {
    if (localStorage.getItem(MIGRATION_KEY) === '1') return;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(MIGRATION_KEY, '1');
      return;
    }
    const parsed = JSON.parse(raw) as { reports?: Dict[]; groups?: Dict[] };
    const localReports = Array.isArray(parsed?.reports) ? parsed.reports : [];
    const localGroups = Array.isArray(parsed?.groups) ? parsed.groups : [];

    for (const rep of localReports) {
      const clean = sanitizeReport(rep);
      if (!reportsMap.has(clean.id)) {
        await setDoc(doc(db, 'reports', clean.id), clean);
      }
    }
    for (const grp of localGroups) {
      const clean = sanitizeGroup(grp);
      if (!groupsMap.has(clean.id)) {
        await setDoc(doc(db, 'groups', clean.id), clean);
        const rawStages = grp.stages && typeof grp.stages === 'object' ? (grp.stages as Dict) : {};
        for (const sid of STAGE_IDS) {
          const stClean = sanitizeStage(sid, rawStages[sid] ?? rawStages[String(sid)]);
          await setDoc(doc(db, 'groups', clean.id, 'stages', String(sid)), stClean);
        }
        const rawRevs = Array.isArray(grp.communityReviews) ? grp.communityReviews : [];
        for (const rv of rawRevs) {
          const revClean = sanitizeReview(rv);
          await setDoc(doc(db, 'groups', clean.id, 'reviews', revClean.id), revClean);
        }
      }
    }
    localStorage.setItem(MIGRATION_KEY, '1');
  } catch (err) {
    console.warn('Migrasi data lokal ke cloud ditunda:', err);
  }
}

function startListeners(): void {
  if (started) {
    notifyAuthState();
    return;
  }
  started = true;
  window.OlahMBGAppBridge?.onSyncStatus?.('connecting');

  onAuthStateChanged(auth, (user) => {
    currentUser = user;
    authReady = true;
    notifyAuthState();
  });

  const reportsQuery = query(
    collection(db, 'reports'),
    where('status', 'in', [...VALID_REPORT_STATUSES]),
    limit(200)
  );
  onSnapshot(
    reportsQuery,
    (snap) => {
      reportsMap.clear();
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d?.id) reportsMap.set(d.id, d);
      });
      reportsLoaded = true;
      void migrateLocalDataOnce();
      scheduleEmit();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'reports');
      } catch (wrapped) {
        reportError(wrapped, 'Gagal memuat laporan masyarakat dari server cloud.');
      }
    }
  );

  const groupsQuery = query(
    collection(db, 'groups'),
    where('solution.status', 'in', [...VALID_SOLUTION_STATUSES]),
    limit(100)
  );
  onSnapshot(
    groupsQuery,
    (snap) => {
      const seen = new Set<string>();
      groupsMap.clear();
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d?.id) {
          groupsMap.set(d.id, d);
          seen.add(d.id);
          attachGroupSubListeners(d.id);
        }
      });
      for (const existingGid of Array.from(groupUnsubs.keys())) {
        if (!seen.has(existingGid)) {
          detachGroupSubListeners(existingGid);
        }
      }
      groupsLoaded = true;
      void migrateLocalDataOnce();
      scheduleEmit();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'groups');
      } catch (wrapped) {
        reportError(wrapped, 'Gagal memuat data kelompok dari server cloud.');
      }
    }
  );

  const helpFilesQuery = query(
    collection(db, 'helpFiles'),
    where('kind', 'in', [...VALID_HELP_FILE_KINDS]),
    limit(50)
  );
  onSnapshot(
    helpFilesQuery,
    (snap) => {
      helpFilesMap.clear();
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d?.id) helpFilesMap.set(d.id, d);
      });
      const files = Array.from(helpFilesMap.values()).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
      window.OlahMBGAppBridge?.onHelpFiles?.(files);
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'helpFiles');
      } catch (wrapped) {
        reportError(wrapped, 'Gagal memuat file materi Pusat Bantuan.');
      }
    }
  );
}

// ============ TARGETED CLOUD WRITES ============
const cloudApi = {
  isReady(): boolean {
    return reportsLoaded && groupsLoaded;
  },

  isTeacherSignedIn(): boolean {
    return isVerifiedTeacher(currentUser);
  },

  getTeacherEmail(): string {
    return isVerifiedTeacher(currentUser) && currentUser?.email ? currentUser.email : '';
  },

  async signInTeacher(): Promise<{ ok: boolean; email?: string; error?: string }> {
    try {
      googleProvider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, googleProvider);
      const user = cred.user;
      if (!isVerifiedTeacher(user)) {
        const pickedEmail = user?.email || 'tidak diketahui';
        await signOut(auth);
        currentUser = null;
        notifyAuthState();
        return {
          ok: false,
          error: `Akun Google (${pickedEmail}) tidak memiliki izin guru/peneliti. Gunakan akun ${TEACHER_EMAIL}.`,
        };
      }
      currentUser = user;
      authReady = true;
      notifyAuthState();
      return { ok: true, email: user.email || TEACHER_EMAIL };
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return { ok: false, error: 'Login Google dibatalkan.' };
      }
      if (code === 'auth/unauthorized-domain') {
        return {
          ok: false,
          error:
            'Domain ini belum didaftarkan di Firebase Console (Authentication → Settings → Authorized domains). Tambahkan domain website ini lalu coba lagi.',
        };
      }
      console.error('Teacher Google Sign-In Error:', err);
      return { ok: false, error: 'Gagal masuk dengan Google. Pastikan popup tidak diblokir dan coba lagi.' };
    }
  },

  async signOutTeacher(): Promise<void> {
    try {
      await signOut(auth);
    } finally {
      currentUser = null;
      notifyAuthState();
    }
  },

  async upsertReport(rawReport: Dict): Promise<boolean> {
    const clean = sanitizeReport(rawReport);
    const path = `reports/${clean.id}`;
    try {
      await setDoc(doc(db, 'reports', clean.id), clean);
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menyimpan laporan ke server cloud. Periksa koneksi internet.');
        return false;
      }
    }
  },

  async updateReportStatuses(reports: Dict[]): Promise<boolean> {
    try {
      for (const rep of reports) {
        const clean = sanitizeReport(rep);
        if (!reportsMap.has(clean.id)) continue;
        await updateDoc(doc(db, 'reports', clean.id), {
          status: clean.status,
          chosenByGroupId: clean.chosenByGroupId,
          chosenByGroupIds: clean.chosenByGroupIds,
        });
      }
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, 'reports');
      } catch (wrapped) {
        reportError(wrapped, 'Gagal memperbarui status laporan di server cloud.');
        return false;
      }
    }
  },

  async deleteReport(reportId: string, affectedGroups: Dict[]): Promise<boolean> {
    const rid = cleanId(reportId, 'rep');
    try {
      await deleteDoc(doc(db, 'reports', rid));
      for (const g of affectedGroups) {
        const gid = cleanId(g.id, 'grp');
        await updateDoc(doc(db, 'groups', gid), { reportId: '' });
      }
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, `reports/${rid}`);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menghapus laporan dari server cloud.');
        return false;
      }
    }
  },

  async upsertGroup(rawGroup: Dict, includeStages = false): Promise<boolean> {
    const clean = sanitizeGroup(rawGroup);
    const path = `groups/${clean.id}`;
    try {
      await setDoc(doc(db, 'groups', clean.id), clean);
      if (includeStages) {
        const rawStages =
          rawGroup.stages && typeof rawGroup.stages === 'object' ? (rawGroup.stages as Dict) : {};
        for (const sid of STAGE_IDS) {
          const stClean = sanitizeStage(sid, rawStages[sid] ?? rawStages[String(sid)]);
          await setDoc(doc(db, 'groups', clean.id, 'stages', String(sid)), stClean);
        }
      }
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menyimpan data kelompok ke server cloud.');
        return false;
      }
    }
  },

  async updateGroupFields(groupId: string, partial: Dict): Promise<boolean> {
    const gid = cleanId(groupId, 'grp');
    const path = `groups/${gid}`;
    try {
      const payload: Dict = {};
      if ('name' in partial) {
        const cleanName = clampStr(partial.name, 120).trim();
        if (cleanName) payload.name = cleanName;
      }
      if ('kelas' in partial) {
        const cleanKelas = clampStr(partial.kelas, 60).trim();
        if (cleanKelas) payload.kelas = cleanKelas;
      }
      if ('members' in partial) {
        const cleanMembers = clampStr(partial.members, 600).trim();
        if (cleanMembers) payload.members = cleanMembers;
      }
      if ('reportId' in partial) {
        payload.reportId =
          typeof partial.reportId === 'string'
            ? partial.reportId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128)
            : '';
      }
      if ('solution' in partial) {
        payload.solution = sanitizeGroup({ id: gid, solution: partial.solution }).solution;
      }
      if ('stageAssessments' in partial || 'teacherAssessment' in partial) {
        const safe = sanitizeGroup({
          id: gid,
          stageAssessments: partial.stageAssessments,
          teacherAssessment: partial.teacherAssessment,
        });
        payload.stageAssessments = safe.stageAssessments;
        payload.teacherAssessment = safe.teacherAssessment;
      }
      if (Object.keys(payload).length === 0) return true;
      await updateDoc(doc(db, 'groups', gid), payload);
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal memperbarui data kelompok di server cloud.');
        return false;
      }
    }
  },

  async upsertStage(groupId: string, stageId: number, rawStage: Dict): Promise<boolean> {
    const gid = cleanId(groupId, 'grp');
    const sid = Math.max(1, Math.min(4, Math.round(Number(stageId) || 1)));
    const clean = sanitizeStage(sid, rawStage);
    const path = `groups/${gid}/stages/${sid}`;
    try {
      await setDoc(doc(db, 'groups', gid, 'stages', String(sid)), clean);
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menyimpan progres tahap ke server cloud.');
        return false;
      }
    }
  },

  async deleteGroup(groupId: string, revIds: string[] = []): Promise<boolean> {
    const gid = cleanId(groupId, 'grp');
    try {
      for (const sid of STAGE_IDS) {
        await deleteDoc(doc(db, 'groups', gid, 'stages', String(sid)));
      }
      const existingRevs = new Set([
        ...revIds,
        ...(reviewsByGroup.get(gid) || []).map((r) => String(r.id || '')),
      ]);
      for (const rvId of existingRevs) {
        if (!rvId) continue;
        await deleteDoc(doc(db, 'groups', gid, 'reviews', cleanId(rvId, 'rev')));
      }
      await deleteDoc(doc(db, 'groups', gid));
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, `groups/${gid}`);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menghapus kelompok dari server cloud.');
        return false;
      }
    }
  },

  async addReview(groupId: string, rawReview: Dict): Promise<boolean> {
    const gid = cleanId(groupId, 'grp');
    const clean = sanitizeReview(rawReview);
    const path = `groups/${gid}/reviews/${clean.id}`;
    try {
      await setDoc(doc(db, 'groups', gid, 'reviews', clean.id), clean);
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal mengirim ulasan masyarakat ke server cloud.');
        return false;
      }
    }
  },

  async deleteReview(groupId: string, reviewId: string): Promise<boolean> {
    const gid = cleanId(groupId, 'grp');
    const rvId = cleanId(reviewId, 'rev');
    const path = `groups/${gid}/reviews/${rvId}`;
    try {
      await deleteDoc(doc(db, 'groups', gid, 'reviews', rvId));
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menghapus ulasan dari server cloud.');
        return false;
      }
    }
  },

  async importAllData(data: { reports?: Dict[]; groups?: Dict[] }): Promise<boolean> {
    try {
      const reps = Array.isArray(data.reports) ? data.reports : [];
      const grps = Array.isArray(data.groups) ? data.groups : [];
      for (const rep of reps) {
        await cloudApi.upsertReport(rep);
      }
      for (const grp of grps) {
        await cloudApi.upsertGroup(grp, true);
        const revs = Array.isArray(grp.communityReviews) ? grp.communityReviews : [];
        for (const rv of revs) {
          await cloudApi.addReview(grp.id, rv);
        }
      }
      return true;
    } catch (err) {
      reportError(err, 'Gagal memulihkan sebagian data JSON ke server cloud.');
      return false;
    }
  },

  async addHelpFile(rawFile: Dict): Promise<boolean> {
    const clean = sanitizeHelpFile(rawFile);
    const path = `helpFiles/${clean.id}`;
    try {
      await setDoc(doc(db, 'helpFiles', clean.id), clean);
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal mengunggah file materi. Periksa ukuran file dan koneksi internet.');
        return false;
      }
    }
  },

  async deleteHelpFile(fileId: string): Promise<boolean> {
    const fid = cleanId(fileId, 'hf');
    const path = `helpFiles/${fid}`;
    try {
      await deleteDoc(doc(db, 'helpFiles', fid));
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, path);
      } catch (wrapped) {
        reportError(wrapped, 'Gagal menghapus file materi dari server cloud.');
        return false;
      }
    }
  },

  start: startListeners,
};

window.OlahMBGCloud = cloudApi;

if (window.OlahMBGAppBridge) {
  startListeners();
}
