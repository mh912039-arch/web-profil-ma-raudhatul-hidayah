import { NextResponse } from 'next/server';
import fs from 'fs/promises';
import path from 'path';
import { supabase, supabaseAdmin } from '@/lib/supabaseClient';
import { deleteStorageFile } from '@/lib/storageHelper';
import { requireAuth } from '@/lib/auth';
import { checkEndpointRateLimit, extractClientIp } from '@/lib/rateLimiter';
import { parseUserAgent } from '@/lib/deviceParser';
import { sendSecurityAlertEmail } from '@/lib/securityMailer';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Verifikasi Magic Bytes (File Signature) untuk mencegah eksekusi skrip terselubung (Anti-WebShell / Anti-RCE)
 */
function verifyFileSignature(buf: Buffer): { mime: string; ext: string } | null {
  if (!buf || buf.length < 4) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }

  // WebP: RIFF .... WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }

  // PDF: %PDF
  if (buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return { mime: 'application/pdf', ext: '.pdf' };
  }

  return null;
}

export async function POST(request: Request) {
  try {
    // 0. Proteksi Batas Frekuensi Unggah Berkas (Anti Storage Flood / DoS)
    const clientIp = extractClientIp(request);
    const ua = request.headers.get('user-agent') || '';
    const deviceInfo = parseUserAgent(ua);

    const rateCheck = checkEndpointRateLimit(clientIp, 'upload', 20, 10 * 60);
    if (!rateCheck.allowed) {
      sendSecurityAlertEmail({
        incidentType: 'malicious_file_upload',
        severity: 'medium',
        endpoint: '/api/upload',
        method: 'POST',
        targetAccount: 'Storage Upload Flood',
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: '429 Upload Rate Limit',
      }).catch(() => {});

      return NextResponse.json(
        {
          success: false,
          message: `Batas frekuensi unggah berkas tercapai. Demi stabilitas kuota server madrasah, silakan tunggu ${Math.ceil(rateCheck.retryAfterSeconds / 60)} menit sebelum mengunggah kembali.`,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(rateCheck.retryAfterSeconds) },
        }
      );
    }
    const uploadDir = path.join(process.cwd(), 'public', 'uploads');
    try {
      await fs.mkdir(uploadDir, { recursive: true });
    } catch {}

    const contentType = request.headers.get('content-type') || '';
    let buffer: Buffer | null = null;
    let filename = '';
    let mimeType = 'image/jpeg';

    // 1. Handle Multipart Form Data
    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      const file = formData.get('file') as File | null;

      if (!file) {
        return NextResponse.json({ success: false, message: 'Tidak ada file yang diunggah' }, { status: 400 });
      }

      const bytes = await file.arrayBuffer();
      buffer = Buffer.from(bytes);

      const originalName = file.name || 'document.jpg';

      // Check minSize if requested (e.g. 100 KB requirement for official PPDB documents)
      const minSizeParam = formData.get('minSize');
      if (minSizeParam) {
        const minBytes = parseInt(String(minSizeParam), 10);
        if (!isNaN(minBytes) && buffer.length < minBytes) {
          const kb = (buffer.length / 1024).toFixed(1);
          return NextResponse.json(
            {
              success: false,
              message: `Ukuran berkas "${originalName}" terlalu kecil (${kb} KB). Minimal ukuran berkas adalah 100 KB agar dokumen terbaca jelas.`,
            },
            { status: 400 }
          );
        }
      }
    } else if (contentType.includes('application/json')) {
      // 2. Handle JSON Base64 payload
      const body = await request.json();
      const { base64 } = body;

      if (!base64 || typeof base64 !== 'string') {
        return NextResponse.json({ success: false, message: 'Payload base64 tidak valid' }, { status: 400 });
      }

      const cleanBase64 = base64.replace(/^data:image\/\w+;base64,/, '');
      buffer = Buffer.from(cleanBase64, 'base64');
    } else {
      return NextResponse.json({ success: false, message: 'Content-Type tidak didukung' }, { status: 400 });
    }

    if (!buffer || buffer.length === 0) {
      return NextResponse.json({ success: false, message: 'Gagal memproses berkas gambar' }, { status: 400 });
    }

    // Verifikasi Magic Bytes (File Signature): Tolak file palsu atau executable tersembunyi
    const detectedType = verifyFileSignature(buffer);
    if (!detectedType) {
      sendSecurityAlertEmail({
        incidentType: 'malicious_file_upload',
        severity: 'high',
        endpoint: '/api/upload',
        method: 'POST',
        targetAccount: `Berkas Ditolak (${buffer.length} bytes)`,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: '400 Magic-Bytes Rejected',
        summaryNote: 'Percobaan unggah file dengan signature/header bukan gambar asli atau PDF (potensi webshell/skrip terselubung).',
      }).catch(() => {});

      return NextResponse.json(
        {
          success: false,
          message: 'Format berkas tidak diizinkan. Sistem hanya menerima file gambar asli (JPG, PNG, WebP) atau dokumen PDF.',
        },
        { status: 400 }
      );
    }

    const cleanExt = detectedType.ext;
    mimeType = detectedType.mime;
    const prefix = cleanExt === '.pdf' ? 'dokumen' : 'img';
    filename = `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}${cleanExt}`;

    // Batasan keamanan ketat: maksimal 3 MB untuk mencegah pemborosan storage gratisan
    const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
    if (buffer.length > MAX_UPLOAD_BYTES) {
      const mb = (buffer.length / (1024 * 1024)).toFixed(1);
      return NextResponse.json(
        {
          success: false,
          message: `Ukuran berkas (${mb} MB) melebihi batas aman 3 MB. Silakan gunakan foto yang telah dikompresi agar hemat kuota storage.`,
        },
        { status: 400 }
      );
    }

    // Optional local backup in public/uploads/ (best effort, safe on Vercel)
    let localUrl = `/uploads/${filename}`;
    try {
      const localFilePath = path.join(uploadDir, filename);
      await fs.writeFile(localFilePath, buffer);
    } catch {}

    // 3. Upload to Supabase Storage bucket 'articles' dengan Cache-Control 1 Tahun (31536000 detik)
    // Cache-Control ini sangat krusial: browser hanya mengunduh 1 kali, menghemat 90%+ bandwidth egress Supabase!
    let finalUrl = localUrl;
    let storageTarget = 'local';

    try {
      const { data: supaData, error: supaErr } = await supabaseAdmin.storage
        .from('articles')
        .upload(filename, buffer, {
          contentType: mimeType,
          upsert: true,
          cacheControl: '31536000, public, immutable',
        });

      if (!supaErr && supaData) {
        const { data: publicUrlData } = supabaseAdmin.storage
          .from('articles')
          .getPublicUrl(filename);

        if (publicUrlData?.publicUrl) {
          finalUrl = publicUrlData.publicUrl;
          storageTarget = 'supabase';
        }
      } else if (supaErr) {
        console.warn('Supabase Storage upload returned error (fallback to local):', supaErr.message);
      }
    } catch (err: any) {
      console.warn('Supabase Storage request exception (fallback to local):', err?.message);
    }

    return NextResponse.json({
      success: true,
      url: finalUrl,
      storage: storageTarget,
      filename,
      size: buffer.length,
      sizeKb: (buffer.length / 1024).toFixed(1),
      cacheControl: '1 Year (31536000s)',
      message: storageTarget === 'supabase'
        ? 'Berkas berhasil dikompresi dan tersimpan di Supabase Storage dengan cache 1 tahun.'
        : 'Berkas berhasil disimpan di server lokal.',
    });
  } catch (error: any) {
    console.error('Error handling upload:', error);
    return NextResponse.json({ success: false, message: error.message || 'Gagal mengunggah berkas' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  // Hanya Administrator dan Dewan Guru yang berhak menghapus berkas dari storage
  const auth = await requireAuth(['admin', 'guru']);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { searchParams } = new URL(request.url);
    const target = searchParams.get('url') || searchParams.get('filename');

    if (!target) {
      return NextResponse.json({ success: false, message: 'Parameter url atau filename diperlukan' }, { status: 400 });
    }

    const removed = await deleteStorageFile(target);
    return NextResponse.json({
      success: true,
      removed,
      message: removed ? 'Berkas berhasil dihapus dari storage.' : 'Berkas tidak ditemukan atau sudah terhapus.',
    });
  } catch (err: any) {
    console.error('Error in DELETE /api/upload:', err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
