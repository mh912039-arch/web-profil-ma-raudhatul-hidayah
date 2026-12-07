import { NextResponse } from 'next/server';
import fs from 'fs/promises';
import path from 'path';
import { supabaseAdmin } from '@/lib/supabaseClient';
import { requireAuth, getServerSession } from '@/lib/auth';
import { checkEndpointRateLimit, extractClientIp } from '@/lib/rateLimiter';
import { sanitizeText, sanitizeEmail, sanitizePhone } from '@/lib/sanitizer';
import { contactFormSchema } from '@/lib/schemas';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { parseUserAgent } from '@/lib/deviceParser';
import { sendSecurityAlertEmail } from '@/lib/securityMailer';

const dataFilePath = path.join(process.cwd(), 'src', 'data', 'messagesData.json');

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const noCacheHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

export interface ContactMessage {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  subject?: string;
  message: string;
  status: 'unread' | 'read' | 'replied' | 'archived';
  created_at: string;
}

export async function GET(request: Request) {
  // Hanya Administrator yang berhak membaca pesan masuk dan kontak pengunjung
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  // 1. Ambil dari Supabase sebagai sumber utama persistent store
  try {
    const { data: supaMessages, error: supaErr } = await supabaseAdmin
      .from('contact_messages')
      .select('*')
      .order('created_at', { ascending: false });

    if (!supaErr && supaMessages) {
      const supaMapped: ContactMessage[] = supaMessages.map((row: any) => ({
        id: String(row.id),
        name: row.name,
        email: row.email || undefined,
        phone: row.phone || undefined,
        subject: row.subject || 'Pertanyaan Umum Pengunjung',
        message: row.message,
        status: (row.status as any) || 'unread',
        created_at: row.created_at || new Date().toISOString(),
      }));

      // Sinkronkan cache lokal dengan data resmi database Supabase
      try {
        await fs.writeFile(dataFilePath, JSON.stringify(supaMapped, null, 2), 'utf-8');
      } catch (_) {}

      return NextResponse.json(supaMapped, { headers: noCacheHeaders });
    }
  } catch (supaErr) {
    console.warn('Supabase fetch failed for contact messages:', supaErr);
  }

  // 2. Fallback baca pesan lokal jika Supabase tidak dapat dihubungi
  let localMessages: ContactMessage[] = [];
  try {
    const fileContent = await fs.readFile(dataFilePath, 'utf-8');
    localMessages = JSON.parse(fileContent);
  } catch (err) {
    console.warn('Could not read messagesData.json:', err);
  }

  return NextResponse.json(localMessages, { headers: noCacheHeaders });
}

export async function POST(request: Request) {
  try {
    // Cek sesi admin: pencatatan manual dari panel Admin tidak dibatasi rate limit/CAPTCHA
    const session = await getServerSession(request);
    const isAdmin = session?.role === 'admin';

    // 0. Proteksi Batas Frekuensi Pengiriman Pesan Kontak (Anti Spam Flooding)
    const clientIp = extractClientIp(request);
    const ua = request.headers.get('user-agent') || '';
    const deviceInfo = parseUserAgent(ua);

    if (!isAdmin) {
      const rateCheck = checkEndpointRateLimit(clientIp, 'contact', 5, 15 * 60);
      if (!rateCheck.allowed) {
        sendSecurityAlertEmail({
          incidentType: 'form_bot_or_spam',
          severity: 'medium',
          endpoint: '/api/contact',
          method: 'POST',
          targetAccount: 'Spam Formulir Kontak',
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '429 Rate Limit',
        }).catch(() => {});

        return NextResponse.json(
          {
            success: false,
            message: `Terlalu banyak pengiriman pesan. Demi keamanan, silakan tunggu ${Math.ceil(rateCheck.retryAfterSeconds / 60)} menit sebelum mengirim pesan kembali.`,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(rateCheck.retryAfterSeconds) },
          }
        );
      }
    }

    const body = await request.json().catch(() => null);

    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { success: false, message: 'Format data pesan kontak tidak valid.' },
        { status: 400 }
      );
    }

    // 1. Validasi Input Ketat berbasis Skema Zod
    const validation = contactFormSchema.safeParse(body);
    if (!validation.success) {
      const firstError = validation.error.issues[0]?.message || 'Data pesan tidak valid.';
      return NextResponse.json(
        {
          success: false,
          message: firstError,
          errors: validation.error.flatten().fieldErrors,
        },
        { status: 400 }
      );
    }

    const validData = validation.data;

    // Anti-Bot Honeypot Protection: tolak bot pengirim spam secara otomatis
    if (!isAdmin && (validData.hp_website || validData.bot_field || validData.website)) {
      sendSecurityAlertEmail({
        incidentType: 'form_bot_or_spam',
        severity: 'high',
        endpoint: '/api/contact',
        method: 'POST',
        targetAccount: validData.name || 'Bot Kontak',
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: 'Honeypot Bot Dibuang',
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        message: 'Pesan berhasil dikirim dan tersimpan.',
      });
    }

    // 2. Proteksi Cloudflare Turnstile Smart CAPTCHA (untuk pengunjung publik)
    if (!isAdmin) {
      const turnstileResult = await verifyTurnstileToken(validData.turnstileToken, clientIp);
      if (!turnstileResult.success) {
        sendSecurityAlertEmail({
          incidentType: 'form_bot_or_spam',
          severity: 'medium',
          endpoint: '/api/contact',
          method: 'POST',
          targetAccount: validData.name || 'Turnstile Gagal Kontak',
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
          { status: 403 }
        );
      }
    }

    // 3. Sanitasi Karakter & Proteksi Anti-XSS
    const cleanName = sanitizeText(validData.name, 100);
    const cleanMessage = sanitizeText(validData.message, 2000);
    const cleanSubject = sanitizeText(validData.subject || 'Pertanyaan Pengunjung', 150);

    const contactStr = sanitizeText(validData.contact || '', 100);
    const email = sanitizeEmail(validData.email || (contactStr.includes('@') ? contactStr : ''));
    const phone = sanitizePhone(validData.phone || (!contactStr.includes('@') ? contactStr : ''));

    let assignedId = `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    // 1. Primary: Insert into Supabase contact_messages
    try {
      const { data: supaInserted, error: supaErr } = await supabaseAdmin
        .from('contact_messages')
        .insert({
          name: cleanName,
          email: email || null,
          phone: phone || null,
          subject: cleanSubject,
          message: cleanMessage,
          status: 'unread',
        })
        .select()
        .maybeSingle();

      if (supaErr) {
        console.warn('Supabase contact_messages insert notice:', supaErr);
      } else if (supaInserted?.id) {
        assignedId = String(supaInserted.id);
      }
    } catch (supaErr) {
      console.warn('Supabase contact_messages insert error:', supaErr);
    }

    const newMessage: ContactMessage = {
      id: assignedId,
      name: body.name.trim(),
      email: email || undefined,
      phone: phone || undefined,
      subject: body.subject?.trim() || 'Pertanyaan Pengunjung',
      message: body.message.trim(),
      status: 'unread',
      created_at: new Date().toISOString(),
    };

    // 2. Persistently update local messagesData.json as reliable backup
    let messages: ContactMessage[] = [];
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      messages = JSON.parse(fileContent);
    } catch (err) {}

    try {
      messages.unshift(newMessage);
      await fs.writeFile(dataFilePath, JSON.stringify(messages, null, 2), 'utf-8');
    } catch (fsErr) {
      // Safely ignore EROFS on Vercel
    }

    return NextResponse.json({
      success: true,
      message: 'Pesan berhasil dikirim dan tersimpan.',
      data: newMessage,
    });
  } catch (error: any) {
    console.error('Error in contact POST:', error);
    return NextResponse.json(
      { success: false, message: 'Gagal mengirim pesan.' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  // Hanya Administrator yang dapat mengubah status pesan
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const body = await request.json();
    const { id, status } = body;

    if (!id) {
      return NextResponse.json({ success: false, message: 'ID diperlukan' }, { status: 400 });
    }

    // 1. Update in Supabase (jika UUID)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));
    if (isUuid) {
      try {
        await supabaseAdmin.from('contact_messages').update({ status }).eq('id', id);
      } catch (err) {}
    }

    // 2. Update in local file
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      const messages: ContactMessage[] = JSON.parse(fileContent);
      const idx = messages.findIndex((m) => m.id === id);
      if (idx >= 0) {
        messages[idx].status = status || 'read';
        await fs.writeFile(dataFilePath, JSON.stringify(messages, null, 2), 'utf-8');
      }
    } catch (err) {}

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  // Hanya Administrator yang berhak menghapus pesan masuk
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const all = searchParams.get('all') === 'true';

    // Opsi: Hapus Seluruh Pesan Masuk Sekaligus
    if (all) {
      // 1. Hapus seluruh data dari Supabase
      try {
        const { error: supaErr } = await supabaseAdmin
          .from('contact_messages')
          .delete()
          .not('id', 'is', null);

        if (supaErr) {
          console.warn('Supabase delete all contact_messages notice:', supaErr);
        }
      } catch (err) {
        console.warn('Supabase delete all contact_messages catch:', err);
      }

      // 2. Kosongkan cache file JSON lokal
      try {
        await fs.writeFile(dataFilePath, JSON.stringify([], null, 2), 'utf-8');
      } catch (err) {}

      return NextResponse.json({
        success: true,
        message: 'Seluruh pesan masuk berhasil dihapus dari database.',
      });
    }

    if (!id) {
      return NextResponse.json({ success: false, message: 'ID diperlukan' }, { status: 400 });
    }

    // 1. Delete in Supabase (hanya jika valid UUID untuk mencegah error type casting Postgres)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));
    if (isUuid) {
      try {
        await supabaseAdmin.from('contact_messages').delete().eq('id', id);
      } catch (err) {}
    }

    // 2. Delete in local file
    try {
      const fileContent = await fs.readFile(dataFilePath, 'utf-8');
      let messages: ContactMessage[] = JSON.parse(fileContent);
      messages = messages.filter((m) => m.id !== id);
      await fs.writeFile(dataFilePath, JSON.stringify(messages, null, 2), 'utf-8');
    } catch (err) {}

    return NextResponse.json({ success: true, message: 'Pesan berhasil dihapus.' });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
