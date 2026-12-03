import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import fs from 'fs/promises';
import path from 'path';
import { supabase, supabaseAdmin } from '@/lib/supabaseClient';
import { requireAuth } from '@/lib/auth';
import { deleteStorageFile } from '@/lib/storageHelper';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const noCacheHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

const dataFilePath = path.join(process.cwd(), 'src', 'data', 'teachersData.json');

export interface TeacherItem {
  id?: string;
  order_no: number;
  code: string;
  name: string;
  nip?: string | null;
  role?: string;
  certification_year?: string | null;
  status?: string | null;
  education?: string | null;
  subject_name: string;
  class_level: string;
  gender?: string | null;
  religion?: string | null;
  rank_group?: string | null;
  birth_date?: string | null;
  position?: string | null;
  jenjang?: 'sd' | 'smp' | 'sma';
  category_label: string;
  image_url: string;
  is_active: boolean;
  facebook_url?: string;
  instagram_url?: string;
  created_at?: string;
  updated_at?: string;
}

function detectJenjang(classLevel: string, code: string): 'sd' | 'smp' | 'sma' {
  const cl = (classLevel || '').toLowerCase();
  const cd = (code || '').toLowerCase();
  if (cd.startsWith('sd') || cl.includes('sd') || /kelas (i|ii|iii|iv|v|vi|[1-6])\b/i.test(cl)) return 'sd';
  if (cd.startsWith('smp') || cl.includes('smp') || cl.includes('vii') || cl.includes('viii') || cl.includes('ix') || /kelas [7-9]\b/.test(cl)) return 'smp';
  return 'sma';
}

/** Sorts teachers by order_no and normalizes sequential 1..N numbering so counts always match row numbers. */
function normalizeTeacherList(list: TeacherItem[]): TeacherItem[] {
  return [...list]
    .sort((a, b) => (Number(a.order_no) || 0) - (Number(b.order_no) || 0))
    .map((t, idx) => {
      const seq = idx + 1;
      const rawCode = String(t.code || '').trim();
      const normalizedCode = !rawCode || /^\d+$/.test(rawCode) ? String(seq) : rawCode;
      return {
        ...t,
        order_no: seq,
        code: normalizedCode,
        jenjang: t.jenjang || detectJenjang(t.class_level, normalizedCode),
      };
    });
}

async function readTeachersUnified(): Promise<TeacherItem[]> {
  // 1. Cek penyimpanan persisten terpadu di Supabase (SYS_TCH)
  try {
    const { data: sysTch } = await supabaseAdmin
      .from('teachers_staff')
      .select('education')
      .eq('code', 'SYS_TCH')
      .maybeSingle();

    if (sysTch?.education) {
      const parsed = JSON.parse(sysTch.education);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return normalizeTeacherList(parsed);
      }
    }
  } catch (err) {
    console.warn('Notice: Supabase SYS_TCH read:', err);
  }

  // 2. Fallback: Baca dari baris individual teachers_staff
  let localTeachers: TeacherItem[] = [];
  try {
    const fileContent = await fs.readFile(dataFilePath, 'utf-8');
    localTeachers = JSON.parse(fileContent);
  } catch (err) {
    console.warn('Could not read teachersData.json:', err);
  }

  try {
    const { data: supaTeachers, error } = await supabaseAdmin
      .from('teachers_staff')
      .select('*')
      .order('order_no', { ascending: true });

    if (!error && supaTeachers && supaTeachers.length > 0) {
      const validSupaTeachers = supaTeachers.filter(
        (t: any) => !String(t.code || '').startsWith('SYS_') && t.role !== 'system'
      );
      const supaMapped: TeacherItem[] = validSupaTeachers.map((t: any) => ({
        id: t.id,
        order_no: Number(t.order_no),
        code: String(t.code),
        name: t.name,
        nip: t.nip || '-',
        role: t.role || 'Dewan Guru',
        certification_year: t.certification_year || '0000',
        status: t.status || 'Guru',
        education: t.education || 'S1',
        subject_name: t.subject_name,
        class_level: t.class_level || 'Semua Kelas',
        gender: t.gender || 'L',
        religion: t.religion || 'Islam',
        rank_group: t.rank_group || '-',
        birth_date: t.birth_date || '0000-00-00',
        position: t.position || t.role || 'Guru Mata Pelajaran',
        jenjang: t.jenjang || detectJenjang(t.class_level, t.code),
        category_label: t.category_label || 'Pendidikan Agama Islam',
        image_url: t.image_url || '/halaman-sekolah.jpeg',
        is_active: t.is_active !== undefined ? t.is_active : true,
        facebook_url: t.facebook_url || '',
        instagram_url: t.instagram_url || '',
      }));

      const supaCodesAndOrders = new Set(supaMapped.map((s) => `code-${s.code}-order-${s.order_no}`));
      const supaIds = new Set(supaMapped.map((s) => String(s.id)));
      const merged: TeacherItem[] = [...supaMapped];

      localTeachers.forEach((lt) => {
        const jenjang = lt.jenjang || detectJenjang(lt.class_level, lt.code);
        const key = `code-${lt.code}-order-${lt.order_no}`;
        if (!supaCodesAndOrders.has(key) && (!lt.id || !supaIds.has(String(lt.id)))) {
          merged.push({ ...lt, jenjang });
        }
      });

      return normalizeTeacherList(merged);
    }
  } catch (err) {
    console.warn('Notice: Supabase teachers_staff fetch:', err);
  }

  return normalizeTeacherList(localTeachers);
}

async function syncTeacherCountToProfile(list: TeacherItem[]): Promise<number> {
  const activeCount = list.filter((t) => t.is_active !== false).length;
  const activeCountStr = String(activeCount);

  try {
    const { data: homeRow } = await supabaseAdmin
      .from('teachers_staff')
      .select('id, education')
      .eq('code', 'SYS_HOME')
      .maybeSingle();

    if (homeRow?.id) {
      const currentHome = homeRow.education ? JSON.parse(homeRow.education) : {};
      currentHome.stat2Value = activeCountStr;
      await supabaseAdmin
        .from('teachers_staff')
        .update({
          education: JSON.stringify(currentHome),
          updated_at: new Date().toISOString(),
        })
        .eq('id', homeRow.id);
    }

    await supabaseAdmin
      .from('school_profile')
      .update({
        stats_certified_teachers: activeCount,
        updated_at: new Date().toISOString(),
      })
      .eq('id', 1);
  } catch (err) {
    console.warn('Notice: failed to sync teacher count to profile:', err);
  }

  return activeCount;
}

async function writeTeachersUnified(list: TeacherItem[]): Promise<number> {
  // 1. Simpan ke Supabase SYS_TCH agar persisten 100% di Vercel
  try {
    const { data: updated, error } = await supabaseAdmin
      .from('teachers_staff')
      .update({ education: JSON.stringify(list), updated_at: new Date().toISOString() })
      .eq('code', 'SYS_TCH')
      .select('id');

    if (error || !updated || updated.length === 0) {
      await supabaseAdmin.from('teachers_staff').insert({
        name: 'System Teachers Store',
        code: 'SYS_TCH',
        category_label: 'Sistem',
        subject_name: 'Teachers',
        education: JSON.stringify(list),
        order_no: 9996,
        role: 'system',
      });
    }
  } catch (err) {
    console.warn('Failed to sync SYS_TCH to Supabase:', err);
  }

  // 2. Sinkronkan jumlah guru aktif secara atomik ke profil beranda & database sekolah
  const activeCount = await syncTeacherCountToProfile(list);

  // 3. Best-effort write ke file lokal
  try {
    await fs.writeFile(dataFilePath, JSON.stringify(list, null, 2), 'utf-8');
  } catch (err) {
    // EROFS safe on Vercel
  }

  return activeCount;
}

export async function GET() {
  const teachers = await readTeachersUnified();
  return NextResponse.json(teachers, { headers: noCacheHeaders });
}

export async function POST(request: Request) {
  // Hanya Administrator yang dapat menambah atau mengubah data guru
  const auth = await requireAuth(['admin']);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const body = await request.json();

    if (!body.name || !body.subject_name) {
      return NextResponse.json(
        { success: false, message: 'Nama guru dan mata pelajaran wajib diisi.' },
        { status: 400, headers: noCacheHeaders }
      );
    }

    const currentList = await readTeachersUnified();
    const isEditMode = Boolean(body.id) && currentList.some((t) => t.id && String(t.id) === String(body.id));
    const nextSeqOrder = currentList.length + 1;
    const id = body.id || `teacher-${Date.now()}`;
    const targetJenjang = body.jenjang || detectJenjang(body.class_level, body.code);

    const newOrUpdated: TeacherItem = {
      id,
      order_no: isEditMode ? Number(body.order_no) || nextSeqOrder : nextSeqOrder,
      code: isEditMode ? String(body.code || body.order_no || nextSeqOrder).trim() : String(nextSeqOrder),
      name: body.name.trim(),
      nip: (body.nip || '').trim() || '-',
      role: (body.role || body.position || 'Dewan Guru').trim(),
      certification_year: (body.certification_year || '').trim() || '0000',
      status: (body.status || 'Guru').trim(),
      education: (body.education || '').trim() || 'S1',
      subject_name: body.subject_name.trim(),
      class_level: (body.class_level || 'Semua Kelas').trim(),
      gender: (body.gender || 'L').trim(),
      religion: (body.religion || 'Islam').trim(),
      rank_group: (body.rank_group || '').trim() || '-',
      birth_date: (body.birth_date || '').trim() || '0000-00-00',
      position: (body.position || body.role || 'Guru Mata Pelajaran').trim(),
      jenjang: targetJenjang,
      category_label: (body.category_label || 'Pendidikan Agama Islam').trim(),
      image_url: (body.image_url || '/halaman-sekolah.jpeg').trim(),
      is_active: body.is_active !== undefined ? Boolean(body.is_active) : true,
      facebook_url: (body.facebook_url || '').trim(),
      instagram_url: (body.instagram_url || '').trim(),
      updated_at: new Date().toISOString(),
    };

    // 1. Update/Insert in Supabase individual rows
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.id));
      if (isUuid && isEditMode) {
        const { data: updatedData } = await supabaseAdmin
          .from('teachers_staff')
          .update({
            order_no: newOrUpdated.order_no,
            code: newOrUpdated.code.slice(0, 10),
            name: newOrUpdated.name,
            nip: newOrUpdated.nip,
            role: newOrUpdated.role || 'Dewan Guru',
            subject_name: newOrUpdated.subject_name,
            class_level: newOrUpdated.class_level,
            category_label: newOrUpdated.category_label,
            image_url: newOrUpdated.image_url,
            is_active: newOrUpdated.is_active,
            updated_at: new Date().toISOString(),
          })
          .eq('id', body.id)
          .select()
          .single();
        if (updatedData?.id) {
          newOrUpdated.id = updatedData.id;
        }
      } else {
        const { data: inserted } = await supabaseAdmin
          .from('teachers_staff')
          .insert({
            order_no: newOrUpdated.order_no,
            code: newOrUpdated.code.slice(0, 10),
            name: newOrUpdated.name,
            nip: newOrUpdated.nip,
            role: newOrUpdated.role || 'Dewan Guru',
            subject_name: newOrUpdated.subject_name,
            class_level: newOrUpdated.class_level,
            category_label: newOrUpdated.category_label,
            image_url: newOrUpdated.image_url,
            is_active: newOrUpdated.is_active,
          })
          .select()
          .single();
        if (inserted?.id) {
          newOrUpdated.id = inserted.id;
        }
      }
    } catch (supaErr) {
      console.warn('Notice: Supabase teachers_staff row sync:', supaErr);
    }

    // 2. Update unified persistent list strictly by ID for edits, or append for new additions
    const existingIdx = isEditMode
      ? currentList.findIndex((t) => t.id && String(t.id) === String(body.id))
      : -1;

    if (existingIdx >= 0) {
      currentList[existingIdx] = { ...currentList[existingIdx], ...newOrUpdated };
    } else {
      currentList.push(newOrUpdated);
    }

    const normalizedList = normalizeTeacherList(currentList);
    const totalActiveCount = await writeTeachersUnified(normalizedList);
    const savedTeacher =
      normalizedList.find((t) => String(t.id) === String(newOrUpdated.id)) || newOrUpdated;

    try {
      revalidatePath('/profil/guru-tendik');
      revalidatePath('/');
      revalidatePath('/admin');
      revalidatePath('/api/profile');
      revalidatePath('/api/teachers');
    } catch {}

    return NextResponse.json(
      {
        success: true,
        message: `Data guru "${savedTeacher.name}" (${savedTeacher.subject_name}) berhasil disimpan dan langsung aktif di web profil.`,
        data: savedTeacher,
        totalCount: normalizedList.length,
        totalActiveCount,
      },
      { headers: noCacheHeaders }
    );
  } catch (error: any) {
    console.error('Error in teachers POST:', error);
    return NextResponse.json(
      { success: false, message: error.message || 'Gagal menyimpan data guru.' },
      { status: 500, headers: noCacheHeaders }
    );
  }
}

export async function DELETE(request: Request) {
  // Hanya Administrator yang dapat menghapus data guru
  const auth = await requireAuth(['admin']);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ success: false, message: 'ID diperlukan' }, { status: 400, headers: noCacheHeaders });
    }

    // 1. Delete from Supabase individual rows
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));
      if (isUuid) {
        await supabaseAdmin.from('teachers_staff').delete().eq('id', id);
      } else if (!isNaN(Number(id))) {
        await supabaseAdmin.from('teachers_staff').delete().eq('order_no', Number(id));
      }
    } catch (err) {}

    // 2. Delete from unified persistent store
    const currentList = await readTeachersUnified();
    const targetTeacher = currentList.find(
      (t) => String(t.id) === String(id) || String(t.order_no) === String(id)
    );
    if (targetTeacher?.image_url) {
      await deleteStorageFile(targetTeacher.image_url);
    }
    const filtered = currentList.filter(
      (t) => String(t.id) !== String(id) && String(t.order_no) !== String(id)
    );
    const renumbered = normalizeTeacherList(filtered);
    const totalActiveCount = await writeTeachersUnified(renumbered);
    // Keep individual Supabase rows' order_no/code synchronized after renumbering
    for (const item of renumbered) {
      if (item.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.id))) {
        await supabaseAdmin
          .from('teachers_staff')
          .update({ order_no: item.order_no, code: String(item.code).slice(0, 10) })
          .eq('id', item.id);
      }
    }

    try {
      revalidatePath('/profil/guru-tendik');
      revalidatePath('/');
      revalidatePath('/admin');
      revalidatePath('/api/profile');
      revalidatePath('/api/teachers');
    } catch {}

    return NextResponse.json({
      success: true,
      message: 'Data guru berhasil dihapus.',
      totalCount: renumbered.length,
      totalActiveCount,
    }, { headers: noCacheHeaders });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, message: error.message || 'Gagal menghapus data guru.' },
      { status: 500, headers: noCacheHeaders }
    );
  }
}
