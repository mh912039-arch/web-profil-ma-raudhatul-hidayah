import { NextResponse } from 'next/server';
import fs from 'fs/promises';
import path from 'path';
import { supabaseServer } from '@/lib/supabaseServer';
import { requireAuth, getServerSession } from '@/lib/auth';
import { deleteStorageFile, deleteMultipleStorageFiles } from '@/lib/storageHelper';
import { checkEndpointRateLimit, extractClientIp } from '@/lib/rateLimiter';
import { sanitizeText, sanitizePhone } from '@/lib/sanitizer';
import { ppdbRegistrationSchema } from '@/lib/schemas';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { parseUserAgent } from '@/lib/deviceParser';
import { sendSecurityAlertEmail } from '@/lib/securityMailer';

const dataFilePath = path.join(process.cwd(), 'src', 'data', 'ppdbRegistrationsData.json');

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const noCacheHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

export interface PpdbApplicantItem {
  id?: string;
  registration_number: string;
  full_name: string;
  nisn?: string;
  gender: 'L' | 'P';
  birth_place?: string;
  birth_date?: string;
  previous_school?: string;
  parent_name: string;
  parent_whatsapp: string;
  home_address?: string;
  status: 'submitted' | 'verified' | 'accepted' | 'rejected';
  registration_path?: 'domisili' | 'afirmasi' | 'prestasi' | 'mutasi' | string;
  documents?: {
    kk_url?: string;
    akta_url?: string;
    ijazah_url?: string;
    afirmasi_url?: string;
    prestasi_url?: string;
    registration_path?: string;
  };
  admin_notes?: string;
  created_at?: string;
}

function unpackApplicant(row: any): PpdbApplicantItem {
  const docObj = (typeof row.documents === 'object' && row.documents) ? row.documents : {};
  const regPath = docObj.registration_path || row.registration_path || 'domisili';

  return {
    id: String(row.id),
    registration_number: row.registration_number || `RH-2027-${String(row.id).slice(-3)}`,
    full_name: row.full_name || '',
    nisn: row.nisn || '',
    gender: row.gender === 'P' ? 'P' : 'L',
    birth_place: row.birth_place || '',
    birth_date: row.birth_date ? String(row.birth_date) : '',
    previous_school: row.previous_school || '',
    parent_name: row.parent_name || '',
    parent_whatsapp: row.parent_whatsapp || '',
    home_address: row.home_address || '',
    status: (row.status as any) || 'submitted',
    registration_path: regPath,
    documents: {
      kk_url: docObj.kk_url || '',
      akta_url: docObj.akta_url || '',
      ijazah_url: docObj.ijazah_url || '',
      afirmasi_url: docObj.afirmasi_url || '',
      prestasi_url: docObj.prestasi_url || '',
      registration_path: regPath,
    },
    admin_notes: row.admin_notes || '',
    created_at: row.created_at || new Date().toISOString(),
  };
}

export async function GET(request: Request) {
  // Keamanan Endpoint: Kunci ketat data privat calon siswa dan siswi hanya untuk Administrator
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  let localList: PpdbApplicantItem[] = [];

  // 1. Read fallback local JSON
  try {
    const fileContent = await fs.readFile(dataFilePath, 'utf-8');
    localList = JSON.parse(fileContent);
  } catch (err) {
    console.warn('Could not read ppdbRegistrationsData.json:', err);
  }

  // 2. Fetch from Supabase primary persistent store
  try {
    const { data: supaData, error } = await supabaseServer
      .from('ppdb_registrations')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && supaData) {
      const supaMapped = supaData.map(unpackApplicant);

      // Best effort sync local cache
      try {
        await fs.writeFile(dataFilePath, JSON.stringify(supaMapped, null, 2), 'utf-8');
      } catch (_) {}

      return NextResponse.json(supaMapped, { headers: noCacheHeaders });
    }
  } catch (err) {
    console.warn('Supabase fetch failed for ppdb_registrations:', err);
  }

  return NextResponse.json(localList, { headers: noCacheHeaders });
}

export async function POST(request: Request) {
  try {
    // 0. Cek Sesi Autentikasi: Jika request dikirim oleh Administrator di panel admin,
    // maka bypass batas frekuensi (rate limit) dan verifikasi Cloudflare Turnstile CAPTCHA.
    const session = await getServerSession(request);
    const isAdmin = session?.role === 'admin';

    const clientIp = extractClientIp(request);
    const ua = request.headers.get('user-agent') || '';
    const deviceInfo = parseUserAgent(ua);

    // Rate limiter hanya untuk pengunjung publik
    if (!isAdmin) {
      const rateCheck = checkEndpointRateLimit(clientIp, 'ppdb_reg', 10, 30 * 60);
      if (!rateCheck.allowed) {
        sendSecurityAlertEmail({
          incidentType: 'form_bot_or_spam',
          severity: 'medium',
          endpoint: '/api/registrations',
          method: 'POST',
          targetAccount: 'Spam Formulir PPDB',
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '429 Rate Limit',
        }).catch(() => {});

        return NextResponse.json(
          {
            success: false,
            message: `Terlalu banyak formulir pendaftaran yang dikirim dari jaringan ini. Silakan coba kembali dalam ${Math.ceil(rateCheck.retryAfterSeconds / 60)} menit.`,
          },
          {
            status: 429,
            headers: { ...noCacheHeaders, 'Retry-After': String(rateCheck.retryAfterSeconds) },
          }
        );
      }
    }

    const body = await request.json().catch(() => null);

    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { success: false, message: 'Format data formulir pendaftaran tidak valid.' },
        { status: 400, headers: noCacheHeaders }
      );
    }

    // 1. Validasi Input Ketat berbasis Skema Zod
    const validation = ppdbRegistrationSchema.safeParse(body);
    if (!validation.success) {
      const firstError = validation.error.issues[0]?.message || 'Data formulir pendaftaran tidak valid.';
      return NextResponse.json(
        {
          success: false,
          message: firstError,
          errors: validation.error.flatten().fieldErrors,
        },
        { status: 400, headers: noCacheHeaders }
      );
    }

    const validData = validation.data;

    // Anti-Bot Honeypot Protection: buang bot secara diam-diam (hanya jika bukan admin)
    if (!isAdmin && (validData.hp_website || validData.bot_field || validData.website)) {
      sendSecurityAlertEmail({
        incidentType: 'form_bot_or_spam',
        severity: 'high',
        endpoint: '/api/registrations',
        method: 'POST',
        targetAccount: validData.full_name || 'Bot PPDB',
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: 'Honeypot Bot Dibuang',
      }).catch(() => {});

      return NextResponse.json(
        {
          success: true,
          message: 'Formulir pendaftaran berhasil dikirim dan tersimpan di database.',
        },
        { headers: noCacheHeaders }
      );
    }

    // 2. Proteksi Cloudflare Turnstile Smart CAPTCHA
    // Hanya diwajibkan untuk pengunjung umum / pendaftaran publik di portal
    if (!isAdmin) {
      const turnstileResult = await verifyTurnstileToken(validData.turnstileToken, clientIp);
      if (!turnstileResult.success) {
        sendSecurityAlertEmail({
          incidentType: 'form_bot_or_spam',
          severity: 'medium',
          endpoint: '/api/registrations',
          method: 'POST',
          targetAccount: validData.full_name || 'Turnstile Gagal PPDB',
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '403 Turnstile Ditolak',
        }).catch(() => {});

        return NextResponse.json(
          {
            success: false,
            message: turnstileResult.message || 'Verifikasi keamanan (CAPTCHA) gagal. Silakan verifikasi ulang.',
          },
          { status: 403, headers: noCacheHeaders }
        );
      }
    }

    // Determine registration number
    let existingCount = 0;
    try {
      const { count } = await supabaseServer
        .from('ppdb_registrations')
        .select('*', { count: 'exact', head: true });
      if (typeof count === 'number') existingCount = count;
    } catch (_) {}

    if (existingCount === 0) {
      try {
        const fileContent = await fs.readFile(dataFilePath, 'utf-8');
        const list = JSON.parse(fileContent);
        if (Array.isArray(list)) existingCount = list.length;
      } catch (_) {}
    }

    const academicYear = '2027';
    let regNumber =
      (body as any).registration_number ||
      `RH-${academicYear}-${String(existingCount + 1).padStart(3, '0')}`;

    // Periksa keunikan nomor registrasi jika sudah dipakai sebelumnya di database
    try {
      const { data: existingReg } = await supabaseServer
        .from('ppdb_registrations')
        .select('id')
        .eq('registration_number', regNumber)
        .maybeSingle();

      if (existingReg) {
        regNumber = `RH-${academicYear}-${String(existingCount + 1).padStart(3, '0')}-${String(Date.now()).slice(-3)}`;
      }
    } catch (_) {}

    const regPath = validData.registration_path || 'domisili';
    const docObj = {
      ...(typeof validData.documents === 'object' && validData.documents ? validData.documents : {}),
      registration_path: regPath,
    };

    // 2. Sanitasi Karakter & Proteksi Anti-XSS
    const insertPayload = {
      registration_number: regNumber,
      full_name: sanitizeText(validData.full_name, 100),
      nisn: validData.nisn ? sanitizeText(validData.nisn, 20) : null,
      gender: validData.gender,
      birth_place: sanitizeText(validData.birth_place || 'Tangerang', 80),
      birth_date: validData.birth_date || null,
      previous_school: validData.previous_school ? sanitizeText(validData.previous_school, 120) : null,
      parent_name: sanitizeText(validData.parent_name, 100),
      parent_whatsapp: sanitizePhone(validData.parent_whatsapp),
      home_address: validData.home_address ? sanitizeText(validData.home_address, 300) : null,
      status: validData.status || 'submitted',
      documents: docObj,
      admin_notes: validData.admin_notes ? sanitizeText(validData.admin_notes, 500) : null,
    };

    let savedItem: PpdbApplicantItem;

    // 1. Insert to Supabase (primary persistent store)
    const { data: inserted, error: supaErr } = await supabaseServer
      .from('ppdb_registrations')
      .insert(insertPayload)
      .select()
      .single();

    if (supaErr) {
      console.error('Supabase ppdb_registrations insert error:', supaErr);
      throw new Error(supaErr.message || 'Gagal menyimpan pendaftaran ke database.');
    }

    savedItem = unpackApplicant(inserted);

    // 2. Best-effort sync to local JSON
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      const list: PpdbApplicantItem[] = JSON.parse(fileContent);
      list.unshift(savedItem);
      await fs.writeFile(dataFilePath, JSON.stringify(list, null, 2), 'utf-8');
    } catch (_) {}

    return NextResponse.json({
      success: true,
      message: 'Formulir pendaftaran berhasil dikirim dan tersimpan di database.',
      applicant: savedItem,
    }, { headers: noCacheHeaders });
  } catch (error: any) {
    console.error('Error in ppdb registrations POST:', error);
    return NextResponse.json(
      { success: false, message: error.message || 'Gagal mengirim formulir pendaftaran.' },
      { status: 500, headers: noCacheHeaders }
    );
  }
}

export async function PATCH(request: Request) {
  // Hanya Administrator yang dapat memverifikasi status atau mengubah data pendaftaran
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const body = await request.json();
    const {
      id,
      registration_number,
      full_name,
      nisn,
      gender,
      birth_place,
      birth_date,
      previous_school,
      parent_name,
      parent_whatsapp,
      home_address,
      status,
      registration_path,
      documents,
      admin_notes,
    } = body;

    const targetId = id || registration_number;
    if (!targetId) {
      return NextResponse.json(
        { success: false, message: 'ID atau nomor registrasi diperlukan' },
        { status: 400, headers: noCacheHeaders }
      );
    }

    const updatePayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (full_name !== undefined) updatePayload.full_name = String(full_name).trim();
    if (nisn !== undefined) updatePayload.nisn = String(nisn).trim() || null;
    if (gender !== undefined) updatePayload.gender = gender === 'P' ? 'P' : 'L';
    if (birth_place !== undefined) updatePayload.birth_place = String(birth_place).trim();
    if (birth_date !== undefined) {
      updatePayload.birth_date = birth_date && String(birth_date).trim() ? String(birth_date).trim() : null;
    }
    if (previous_school !== undefined) updatePayload.previous_school = String(previous_school).trim() || null;
    if (parent_name !== undefined) updatePayload.parent_name = String(parent_name).trim();
    if (parent_whatsapp !== undefined) updatePayload.parent_whatsapp = String(parent_whatsapp).trim();
    if (home_address !== undefined) updatePayload.home_address = String(home_address).trim() || null;
    if (status !== undefined) updatePayload.status = status;
    if (admin_notes !== undefined) updatePayload.admin_notes = String(admin_notes).trim() || null;

    // Handle documents and registration_path safely
    if (documents !== undefined || registration_path !== undefined) {
      const mergedDocs = {
        ...(typeof documents === 'object' && documents ? documents : {}),
      };
      if (registration_path) {
        mergedDocs.registration_path = registration_path;
      }
      updatePayload.documents = mergedDocs;
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(targetId));

    let updatedRow: any = null;

    if (isUuid) {
      const { data, error } = await supabaseServer
        .from('ppdb_registrations')
        .update(updatePayload)
        .eq('id', targetId)
        .select()
        .single();

      if (error) {
        console.error('Supabase update applicant error:', error);
        throw new Error(error.message);
      }
      updatedRow = data;
    } else {
      const { data, error } = await supabaseServer
        .from('ppdb_registrations')
        .update(updatePayload)
        .eq('registration_number', targetId)
        .select()
        .single();

      if (error) {
        console.error('Supabase update applicant error:', error);
        throw new Error(error.message);
      }
      updatedRow = data;
    }

    const updatedItem = unpackApplicant(updatedRow);

    // Best-effort local file update
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      const list: PpdbApplicantItem[] = JSON.parse(fileContent);
      const idx = list.findIndex((a) => String(a.id) === String(targetId) || a.registration_number === targetId);
      if (idx >= 0) {
        list[idx] = updatedItem;
        await fs.writeFile(dataFilePath, JSON.stringify(list, null, 2), 'utf-8');
      }
    } catch (_) {}

    return NextResponse.json({
      success: true,
      message: 'Data pendaftar berhasil diperbarui.',
      applicant: updatedItem,
    }, { headers: noCacheHeaders });
  } catch (error: any) {
    console.error('Error in ppdb registrations PATCH:', error);
    return NextResponse.json(
      { success: false, message: error.message || 'Gagal memperbarui data pendaftar.' },
      { status: 500, headers: noCacheHeaders }
    );
  }
}

export async function DELETE(request: Request) {
  // Hanya Administrator yang berhak menghapus data pendaftar
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const all = searchParams.get('all') === 'true';

    // Opsi: Hapus Seluruh Data Pendaftar Beserta Seluruh Berkas Dokumen Fisik
    if (all) {
      const docUrls: string[] = [];

      // 1. Kumpulkan seluruh URL dokumen dari Supabase
      try {
        const { data: allRows } = await supabaseServer
          .from('ppdb_registrations')
          .select('documents');

        if (allRows && Array.isArray(allRows)) {
          for (const row of allRows) {
            if (row.documents && typeof row.documents === 'object') {
              const docs = row.documents as Record<string, string>;
              if (docs.kk_url) docUrls.push(docs.kk_url);
              if (docs.akta_url) docUrls.push(docs.akta_url);
              if (docs.ijazah_url) docUrls.push(docs.ijazah_url);
              if (docs.afirmasi_url) docUrls.push(docs.afirmasi_url);
              if (docs.prestasi_url) docUrls.push(docs.prestasi_url);
            }
          }
        }
      } catch (err) {
        console.warn('Gagal membaca daftar dokumen dari Supabase sebelum batch delete:', err);
      }

      // 2. Kumpulkan juga URL dokumen dari file cadangan lokal
      try {
        const fileContent = await fs.readFile(dataFilePath, 'utf-8');
        const list: PpdbApplicantItem[] = JSON.parse(fileContent);
        for (const app of list) {
          if (app.documents) {
            if (app.documents.kk_url) docUrls.push(app.documents.kk_url);
            if (app.documents.akta_url) docUrls.push(app.documents.akta_url);
            if (app.documents.ijazah_url) docUrls.push(app.documents.ijazah_url);
            if (app.documents.afirmasi_url) docUrls.push(app.documents.afirmasi_url);
            if (app.documents.prestasi_url) docUrls.push(app.documents.prestasi_url);
          }
        }
      } catch (_) {}

      // 3. Hapus massal seluruh berkas dokumen dari Supabase Storage Bucket 'articles' dan /public/uploads/
      if (docUrls.length > 0) {
        await deleteMultipleStorageFiles(docUrls);
      }

      // 4. Hapus seluruh data baris dari database Supabase ppdb_registrations
      try {
        const { error: supaErr } = await supabaseServer
          .from('ppdb_registrations')
          .delete()
          .not('id', 'is', null);

        if (supaErr) {
          console.error('Supabase delete all applicants error:', supaErr);
          throw new Error(supaErr.message);
        }
      } catch (err: any) {
        console.error('Failed to batch delete from Supabase ppdb_registrations:', err);
        throw err;
      }

      // 5. Kosongkan cache file JSON lokal
      try {
        await fs.writeFile(dataFilePath, JSON.stringify([], null, 2), 'utf-8');
      } catch (_) {}

      return NextResponse.json(
        {
          success: true,
          message: 'Seluruh data pendaftar dan berkas berhasil dihapus secara permanen.',
        },
        { headers: noCacheHeaders }
      );
    }

    const reg = searchParams.get('reg') || searchParams.get('registration_number');

    if (!id && !reg) {
      return NextResponse.json(
        { success: false, message: 'ID atau Nomor Registrasi diperlukan' },
        { status: 400, headers: noCacheHeaders }
      );
    }

    const isUuid = id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));

    // 1. Fetch document URLs to clean up uploaded files in Supabase storage
    try {
      let itemData: any = null;
      if (isUuid) {
        const res = await supabaseServer.from('ppdb_registrations').select('documents').eq('id', id).maybeSingle();
        itemData = res.data;
      }
      if (!itemData && reg) {
        const res = await supabaseServer.from('ppdb_registrations').select('documents').eq('registration_number', reg).maybeSingle();
        itemData = res.data;
      }
      if (!itemData && id) {
        const res = await supabaseServer.from('ppdb_registrations').select('documents').eq('registration_number', id).maybeSingle();
        itemData = res.data;
      }

      if (itemData?.documents && typeof itemData.documents === 'object') {
        const docs = itemData.documents as Record<string, string>;
        if (docs.kk_url) await deleteStorageFile(docs.kk_url);
        if (docs.akta_url) await deleteStorageFile(docs.akta_url);
        if (docs.ijazah_url) await deleteStorageFile(docs.ijazah_url);
        if (docs.afirmasi_url) await deleteStorageFile(docs.afirmasi_url);
        if (docs.prestasi_url) await deleteStorageFile(docs.prestasi_url);
      }
    } catch (_) {}

    // 2. Delete from Supabase
    if (isUuid) {
      await supabaseServer.from('ppdb_registrations').delete().eq('id', id);
    }
    if (reg) {
      await supabaseServer.from('ppdb_registrations').delete().eq('registration_number', reg);
    }
    if (id && !isUuid) {
      await supabaseServer.from('ppdb_registrations').delete().eq('registration_number', id);
    }

    // 3. Best-effort delete from local file
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      let list: PpdbApplicantItem[] = JSON.parse(fileContent);
      list = list.filter((a) => {
        if (id && (String(a.id) === String(id) || a.registration_number === id)) return false;
        if (reg && a.registration_number === reg) return false;
        return true;
      });
      await fs.writeFile(dataFilePath, JSON.stringify(list, null, 2), 'utf-8');
    } catch (_) {}

    return NextResponse.json({
      success: true,
      message: 'Data pendaftar berhasil dihapus.',
    }, { headers: noCacheHeaders });
  } catch (error: any) {
    console.error('Error in ppdb registrations DELETE:', error);
    return NextResponse.json(
      { success: false, message: error.message || 'Gagal menghapus data pendaftar.' },
      { status: 500, headers: noCacheHeaders }
    );
  }
}
