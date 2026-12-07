import nodemailer from 'nodemailer';
import { getIpGeolocation, GeoIpInfo } from './geoIp';
import { supabaseAdmin } from './supabaseClient';

export type SecurityIncidentType =
  | 'login_brute_force'
  | 'mass_registration'
  | 'honeypot_bot'
  | 'global_register_surge'
  | 'unauthorized_admin_action'
  | 'privilege_escalation_attempt'
  | 'tampered_or_revoked_session'
  | 'csrf_origin_blocked'
  | 'malicious_file_upload'
  | 'form_bot_or_spam'
  | 'sensitive_account_change'
  | 'system_test';

export interface SecurityIncidentData {
  targetAccount: string;
  ipAddress: string;
  userAgent?: string;
  deviceInfo?: string;
  attemptCount?: number;
  timestamp?: string;
  incidentType?: SecurityIncidentType;
  summaryNote?: string;
  endpoint?: string;
  method?: string;
  severity?: 'critical' | 'high' | 'medium' | 'info';
  actor?: string;
  actionTaken?: string;
  bypassThrottle?: boolean;
}

export interface SecurityAlertResult {
  success: boolean;
  messageId?: string;
  recipient: string;
  discordSent?: boolean;
  discordError?: string;
  throttled?: boolean;
  geoInfo: GeoIpInfo;
  error?: string;
}

function escapeHtml(text?: string): string {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Anti-spam throttle untuk mencegah ratusan alert identik membanjiri Discord/Gmail
const alertThrottleMap = new Map<string, number>();
const ALERT_THROTTLE_MS = 60 * 1000; // 60 detik per (tipe + IP + endpoint)

const INCIDENT_META: Record<
  SecurityIncidentType,
  {
    headerTitle: string;
    statusBadge: string;
    bannerDesc: string;
    discordTitle: string;
    defaultSeverity: 'critical' | 'high' | 'medium' | 'info';
  }
> = {
  login_brute_force: {
    headerTitle: 'Peringatan Percobaan Masuk Tidak Sah',
    statusBadge: 'Status: Akses Diblokir Otomatis (5 Kali Sandi Salah)',
    bannerDesc:
      'Sistem pertahanan anti-brute force mendeteksi aktivitas mencurigakan yang mencoba mengakses akun portal madrasah Anda. Perangkat penyerang telah dibekukan selama 15 menit.',
    discordTitle: 'Brute-Force Login Diblokir',
    defaultSeverity: 'high',
  },
  mass_registration: {
    headerTitle: 'Peringatan Spam Pendaftaran Akun Massal',
    statusBadge: 'Status: Auto-Ban IP Aktif Selama 24 Jam',
    bannerDesc:
      'Sistem mendeteksi percobaan pendaftaran akun berulang dari jaringan ini. Alamat IP pelaku telah dibekukan selama 24 jam penuh dan seluruh akun baru tetap ditahan berstatus Nonaktif.',
    discordTitle: 'Spam Registrasi Massal (Auto-Ban 24h)',
    defaultSeverity: 'high',
  },
  honeypot_bot: {
    headerTitle: 'Serangan Bot Pendaftaran Otomatis Dicegat',
    statusBadge: 'Status: IP Pelaku Dibekukan 24 Jam (Jebakan Honeypot)',
    bannerDesc:
      'Skrip otomatis atau bot terdeteksi mencoba mengisi formulir pendaftaran portal. Alamat IP langsung dimasukkan ke daftar blokir 24 jam.',
    discordTitle: 'Bot Honeypot Tertangkap',
    defaultSeverity: 'high',
  },
  global_register_surge: {
    headerTitle: 'Darurat: Lonjakan Pendaftaran Massal (Surge Guard Aktif)',
    statusBadge: 'Status: Pendaftaran Mandiri Ditutup Sementara 1 Jam',
    bannerDesc:
      'Terdeteksi lonjakan pengajuan akun serentak dari berbagai jaringan dalam waktu singkat. Sistem mengaktifkan mode proteksi sementara selama 60 menit untuk melindungi basis data sekolah.',
    discordTitle: 'DARURAT: Global Register Surge Guard Aktif',
    defaultSeverity: 'critical',
  },
  unauthorized_admin_action: {
    headerTitle: 'Percobaan Akses Endpoint Admin Tanpa Izin',
    statusBadge: 'Status: Ditolak 401 Unauthorized',
    bannerDesc:
      'Terdeteksi permintaan modifikasi data pada endpoint administrasi atau API sensitif tanpa sesi login yang sah.',
    discordTitle: 'Percobaan Akses Endpoint Terproteksi (401)',
    defaultSeverity: 'high',
  },
  privilege_escalation_attempt: {
    headerTitle: 'Peringatan Kritis: Upaya Eskalasi Hak Akses / Ubah Admin',
    statusBadge: 'Status: Ditolak 403 Forbidden',
    bannerDesc:
      'Terdeteksi percobaan ilegal untuk mengakses fitur terlarang atau memodifikasi akun Administrator / Developer Utama.',
    discordTitle: 'CRITICAL: Upaya Eskalasi Hak Akses / Ubah Admin',
    defaultSeverity: 'critical',
  },
  tampered_or_revoked_session: {
    headerTitle: 'Peringatan Kritis: Cookie Sesi Palsu atau Telah Dicabut',
    statusBadge: 'Status: Token Ditolak & Cookie Dihapus (401)',
    bannerDesc:
      'Seseorang mengirim cookie sesi mrh_session yang tidak valid, dimodifikasi, atau sudah kedaluwarsa karena perubahan kata sandi / pencabutan sesi.',
    discordTitle: 'CRITICAL: Token Cookie Dimanipulasi / Sesi Dicabut',
    defaultSeverity: 'critical',
  },
  csrf_origin_blocked: {
    headerTitle: 'Permintaan Lintas Situs (CSRF / Origin Asing) Diblokir',
    statusBadge: 'Status: Ditolak 403 Origin Check',
    bannerDesc:
      'Permintaan mencurigakan datang dari origin eksternal atau header cross-site yang tidak diizinkan.',
    discordTitle: 'CSRF / Cross-Site Request Diblokir',
    defaultSeverity: 'high',
  },
  malicious_file_upload: {
    headerTitle: 'Percobaan Unggah Berkas Berbahaya / Palsu Dicegat',
    statusBadge: 'Status: Ditolak Magic-Bytes Firewall (400/429)',
    bannerDesc:
      'Terdeteksi upaya mengunggah berkas dengan signature bukan gambar/PDF asli atau melebihi batas frekuensi unggah.',
    discordTitle: 'Percobaan Upload Berkas Berbahaya / Storage Flood',
    defaultSeverity: 'high',
  },
  form_bot_or_spam: {
    headerTitle: 'Aktivitas Bot / Spam Formulir Publik Dicegat',
    statusBadge: 'Status: Diblokir Turnstile / Honeypot / Rate Limit',
    bannerDesc:
      'Formulir publik (PPDB / Kontak) menerima pengajuan tanpa verifikasi Turnstile yang sah atau melebihi batas frekuensi.',
    discordTitle: 'Spam / Bot Formulir Publik (PPDB/Kontak)',
    defaultSeverity: 'medium',
  },
  sensitive_account_change: {
    headerTitle: 'Audit Keamanan: Perubahan Akun Administrator / Sandi',
    statusBadge: 'Status: Audit Log Tercatat & Sesi Lama Diputus',
    bannerDesc:
      'Terjadi perubahan kata sandi atau akun berhak akses tinggi di Portal Madrasah. Seluruh sesi login sebelumnya otomatis dimatikan.',
    discordTitle: 'AUDIT CRITICAL: Perubahan Akun Admin / Kata Sandi',
    defaultSeverity: 'critical',
  },
  system_test: {
    headerTitle: 'Pengujian Sistem Notifikasi Keamanan Portal',
    statusBadge: 'Status: Simulasi Aktif (Email & Discord Webhook)',
    bannerDesc:
      'Ini adalah pengiriman uji coba resmi untuk memastikan saluran notifikasi insiden keamanan (Email & Discord) bekerja dengan baik.',
    discordTitle: 'Test Koneksi Alert Keamanan Portal',
    defaultSeverity: 'info',
  },
};

/**
 * Validasi format resmi Discord Webhook URL
 */
export function isValidDiscordWebhookUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(
    trimmed
  );
}

/**
 * Ambil konfigurasi Discord Webhook dari Environment Variable atau Supabase (SYS_DISCORD)
 */
export async function getDiscordWebhookConfig(): Promise<{
  webhookUrl: string | null;
  source: 'env' | 'database' | 'none';
  maskedUrl: string | null;
}> {
  const envUrl = (
    process.env.DISCORD_SECURITY_WEBHOOK_URL ||
    process.env.DISCORD_WEBHOOK_URL ||
    ''
  ).trim();

  if (isValidDiscordWebhookUrl(envUrl)) {
    const parts = envUrl.split('/');
    const tail = parts[parts.length - 1] || '';
    return {
      webhookUrl: envUrl,
      source: 'env',
      maskedUrl: `https://discord.com/api/webhooks/${parts[parts.length - 2] || '***'}/...${tail.slice(-6)}`,
    };
  }

  try {
    const { data } = await supabaseAdmin
      .from('teachers_staff')
      .select('education')
      .eq('code', 'SYS_DISCORD')
      .maybeSingle();

    if (data?.education) {
      const parsed = JSON.parse(data.education);
      const dbUrl = typeof parsed?.webhookUrl === 'string' ? parsed.webhookUrl.trim() : '';
      if (isValidDiscordWebhookUrl(dbUrl)) {
        const parts = dbUrl.split('/');
        const tail = parts[parts.length - 1] || '';
        return {
          webhookUrl: dbUrl,
          source: 'database',
          maskedUrl: `https://discord.com/api/webhooks/${parts[parts.length - 2] || '***'}/...${tail.slice(-6)}`,
        };
      }
    }
  } catch {
    // non-blocking
  }

  return { webhookUrl: null, source: 'none', maskedUrl: null };
}

/**
 * Simpan / hapus Discord Webhook URL di Supabase (SYS_DISCORD) untuk panel Developer CMS
 */
export async function saveDiscordWebhookUrl(webhookUrl: string): Promise<{
  success: boolean;
  message: string;
}> {
  const cleanUrl = webhookUrl.trim();
  if (cleanUrl !== '' && !isValidDiscordWebhookUrl(cleanUrl)) {
    return {
      success: false,
      message: 'Format Discord Webhook URL tidak valid. Gunakan URL resmi https://discord.com/api/webhooks/...',
    };
  }

  try {
    const payload = JSON.stringify({
      webhookUrl: cleanUrl,
      updatedAt: new Date().toISOString(),
    });

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('teachers_staff')
      .update({
        education: payload,
        is_active: true,
        updated_at: new Date().toISOString(),
      })
      .eq('code', 'SYS_DISCORD')
      .select('id');

    if (updErr || !updated || updated.length === 0) {
      const { error: insErr } = await supabaseAdmin.from('teachers_staff').insert({
        name: 'Sistem Webhook Keamanan Discord',
        code: 'SYS_DISCORD',
        category_label: 'Sistem',
        subject_name: 'Discord Security Webhook',
        education: payload,
        order_no: 9992,
        role: 'system',
        is_active: true,
        updated_at: new Date().toISOString(),
      });
      if (insErr) {
        return { success: false, message: 'Gagal menyimpan webhook Discord ke database.' };
      }
    }

    return {
      success: true,
      message: cleanUrl
        ? 'Discord Webhook Keamanan berhasil disimpan dan langsung aktif.'
        : 'Discord Webhook di database berhasil dihapus.',
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Gagal menyimpan konfigurasi Discord.' };
  }
}

/**
 * Kirim Alert Teknis ke Discord Webhook (Format Embed untuk Software Engineer)
 */
async function sendDiscordSecurityEmbed(
  data: SecurityIncidentData,
  geo: GeoIpInfo,
  timeFormatted: string
): Promise<{ sent: boolean; error?: string }> {
  const cfg = await getDiscordWebhookConfig();
  if (!cfg.webhookUrl) {
    return { sent: false, error: 'DISCORD_SECURITY_WEBHOOK_URL belum dikonfigurasi.' };
  }

  const incidentType = data.incidentType || 'login_brute_force';
  const meta = INCIDENT_META[incidentType];
  const severity = data.severity || meta.defaultSeverity;

  const colorMap: Record<typeof severity, number> = {
    critical: 0xdc2626,
    high: 0xea580c,
    medium: 0xd97706,
    info: 0x1e3a8a,
  };

  const coordText =
    geo.lat !== null && geo.lon !== null ? `${geo.lat}, ${geo.lon}` : 'Perkiraan Kota';

  const endpointDisplay = data.endpoint
    ? `${data.method ? `${data.method} ` : ''}${data.endpoint}`
    : 'Portal Security Guard';

  const embedPayload = {
    username: 'MRH Security Monitor',
    embeds: [
      {
        title: `[${severity.toUpperCase()}] ${meta.discordTitle}`,
        description: (data.summaryNote || meta.bannerDesc).slice(0, 1500),
        color: colorMap[severity],
        fields: [
          {
            name: 'Endpoint / Route',
            value: `\`${endpointDisplay.slice(0, 180)}\``,
            inline: true,
          },
          {
            name: 'Target / Akun',
            value: `\`${(data.targetAccount || '-').slice(0, 180)}\``,
            inline: true,
          },
          {
            name: 'Tindakan Sistem',
            value: `\`${(data.actionTaken || meta.statusBadge).slice(0, 180)}\``,
            inline: true,
          },
          {
            name: 'IP Penyerang',
            value: `\`${geo.ip}\``,
            inline: true,
          },
          {
            name: 'Lokasi & ISP',
            value: `${geo.city}, ${geo.region}, ${geo.country}\nISP: ${geo.isp}`,
            inline: true,
          },
          {
            name: 'Aktor / Percobaan',
            value: `Actor: \`${(data.actor || 'Eksternal / Publik').slice(0, 80)}\`\nHits: \`${data.attemptCount ?? 1}\``,
            inline: true,
          },
          {
            name: 'Perangkat & User-Agent',
            value: `\`${(data.deviceInfo || data.userAgent || 'Tidak Teridentifikasi').slice(0, 300)}\``,
            inline: false,
          },
          {
            name: 'Peta & Koordinat',
            value: `[Google Maps (${coordText})](${geo.mapsUrl})`,
            inline: false,
          },
        ],
        footer: {
          text: `MAS Raudlatul Hidayah SOC • ${timeFormatted}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };

  try {
    const res = await fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(embedPayload),
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        sent: false,
        error: `Discord HTTP ${res.status}: ${errText.slice(0, 120)}`,
      };
    }

    return { sent: true };
  } catch (err: any) {
    return { sent: false, error: err?.message || 'Gagal menghubungi Discord Webhook.' };
  }
}

/**
 * Buat template HTML email resmi peringatan keamanan insiden
 */
function buildSecurityAlertHtml(
  data: SecurityIncidentData,
  geo: GeoIpInfo,
  timeFormatted: string,
  recipientEmail: string
): string {
  const coordText =
    geo.lat !== null && geo.lon !== null ? `${geo.lat}, ${geo.lon}` : 'Perkiraan Wilayah Kota';

  const meta = INCIDENT_META[data.incidentType || 'login_brute_force'];
  const safeTarget = escapeHtml(data.targetAccount);
  const safeDevice = escapeHtml(data.deviceInfo || 'Tidak Teridentifikasi');
  const safeNote = escapeHtml(data.summaryNote);
  const safeEndpoint = escapeHtml(data.endpoint ? `${data.method ? `${data.method} ` : ''}${data.endpoint}` : '-');
  const safeActor = escapeHtml(data.actor || 'Eksternal / Tidak Terautentikasi');
  const safeAction = escapeHtml(data.actionTaken || meta.statusBadge);

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Peringatan Keamanan Portal</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #0f172a; line-height: 1.6;">
  <div style="max-width: 600px; margin: 30px auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06);">
    
    <!-- Header -->
    <div style="background-color: #1e3a8a; padding: 28px 32px; border-bottom: 3px solid #172554;">
      <p style="margin: 0 0 6px 0; color: #93c5fd; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1.5px;">
        Sistem Keamanan Portal &bull; MA Raudlatul Hidayah
      </p>
      <h1 style="margin: 0; color: #ffffff; font-size: 20px; font-weight: 800; letter-spacing: -0.3px;">
        ${meta.headerTitle}
      </h1>
    </div>

    <!-- Alert Banner -->
    <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 16px 24px; margin: 24px 32px 0 32px; border-radius: 8px;">
      <p style="margin: 0; color: #991b1b; font-size: 13px; font-weight: 700;">
        ${safeAction}
      </p>
      <p style="margin: 4px 0 0 0; color: #7f1d1d; font-size: 12.5px;">
        ${safeNote || meta.bannerDesc}
      </p>
    </div>

    <!-- Main Content -->
    <div style="padding: 24px 32px 32px 32px;">
      <p style="margin: 0 0 18px 0; font-size: 13.5px; color: #334155;">
        Berikut adalah rincian data teknis dan lokasi geografis dari aktivitas yang dicegat oleh sistem keamanan:
      </p>

      <!-- Technical Details Table -->
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 12.5px;">
        <tbody>
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600; width: 36%;">Akun / Target</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 700; font-family: monospace;">${safeTarget}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9; background-color: #f8fafc;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Endpoint / Jalur</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600; font-family: monospace;">${safeEndpoint}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Aktor / Sesi</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600; font-family: monospace;">${safeActor}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9; background-color: #f8fafc;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Waktu Insiden</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600;">${timeFormatted}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Alamat IP Pelaku</td>
            <td style="padding: 10px 12px; color: #1e3a8a; font-weight: 800; font-family: monospace;">${escapeHtml(geo.ip)}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9; background-color: #f8fafc;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Perkiraan Lokasi</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 700;">${escapeHtml(geo.city)}, ${escapeHtml(geo.region)}, ${escapeHtml(geo.country)}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Koordinat Geografis</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600; font-family: monospace;">${coordText}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9; background-color: #f8fafc;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Penyedia Jaringan (ISP)</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600;">${escapeHtml(geo.isp)}</td>
          </tr>
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 12px; color: #64748b; font-weight: 600;">Perangkat &amp; Browser</td>
            <td style="padding: 10px 12px; color: #0f172a; font-weight: 600;">${safeDevice}</td>
          </tr>
        </tbody>
      </table>

      <!-- Google Maps CTA Button -->
      <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 24px;">
        <p style="margin: 0 0 12px 0; font-size: 13px; font-weight: 700; color: #0f172a;">
          Tinjau Titik Lokasi Pelaku di Peta:
        </p>
        <a href="${geo.mapsUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #1e3a8a; color: #ffffff; text-decoration: none; font-size: 13px; font-weight: 700; padding: 12px 28px; border-radius: 8px; box-shadow: 0 2px 4px rgba(30, 58, 138, 0.2);">
          Buka Lokasi di Google Maps
        </a>
        <p style="margin: 10px 0 0 0; font-size: 11px; color: #64748b;">
          Akurasi koordinat bergantung pada node jaringan publik yang disediakan oleh operator ISP bersangkutan.
        </p>
      </div>

      <!-- Admin Portal CTA Link -->
      <div style="text-align: center;">
        <a href="https://www.masraudlatulhidayah.sch.id/admin" style="font-size: 12px; color: #1e3a8a; text-decoration: underline; font-weight: 600;">
          Kunjungi Panel Admin CMS MA Raudlatul Hidayah
        </a>
      </div>
    </div>

    <!-- Footer -->
    <div style="background-color: #f8fafc; padding: 20px 32px; border-top: 1px solid #e2e8f0; text-align: center; font-size: 11px; color: #64748b;">
      <p style="margin: 0 0 4px 0;">
        Pemberitahuan Otomatis dari Security Daemon &bull; MA Raudlatul Hidayah Mauk, Kab. Tangerang
      </p>
      <p style="margin: 0;">
        Email ini dikirimkan ke alamat darurat terdaftar: <strong style="color: #334155;">${escapeHtml(recipientEmail)}</strong>
      </p>
    </div>

  </div>
</body>
</html>`;
}

/**
 * Inisialisasi Transporter Nodemailer (Mendukung Gmail SMTP, Vercel Env, dan Supabase Database Fallback via Admin Client)
 */
async function createEmailTransporter() {
  let host = process.env.SMTP_HOST || 'smtp.gmail.com';
  let port = Number(process.env.SMTP_PORT || 465);
  let user = process.env.SMTP_USER || process.env.GMAIL_USER || 'pkm28979@gmail.com';
  let pass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASS || process.env.SMTP_PASSWORD;

  // Jika env variable di Vercel belum disetel, ambil dari Supabase database menggunakan supabaseAdmin (aman dari RLS)
  if (!pass) {
    try {
      const { data } = await supabaseAdmin
        .from('teachers_staff')
        .select('education')
        .eq('code', 'SYS_SMTP')
        .maybeSingle();

      if (data && data.education) {
        const parsed = JSON.parse(data.education);
        if (parsed && parsed.pass) {
          pass = parsed.pass;
          user = parsed.user || user;
          host = parsed.host || host;
          port = Number(parsed.port || port);
        }
      }
    } catch {
      // non-blocking
    }
  }

  if (!pass) {
    return null;
  }

  if (host.includes('gmail.com')) {
    return nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass },
    });
  }

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465 || process.env.SMTP_SECURE === 'true',
    auth: { user, pass },
  });
}

/**
 * Kirim notifikasi keamanan insiden secara paralel ke Email Administrator DAN Discord Webhook
 */
export async function sendSecurityAlertEmail(
  data: SecurityIncidentData
): Promise<SecurityAlertResult> {
  const recipient =
    process.env.ADMIN_ALERT_EMAIL || 'marhidayah.official@gmail.com';
  const incidentType: SecurityIncidentType = data.incidentType || 'login_brute_force';
  const meta = INCIDENT_META[incidentType];
  const severity = data.severity || meta.defaultSeverity;

  // Deduplikasi alert untuk insiden berulang dari IP & endpoint yang sama dalam 60 detik
  const now = Date.now();
  const throttleKey = `${incidentType}:${data.ipAddress}:${data.endpoint || ''}`;
  if (!data.bypassThrottle && severity !== 'critical') {
    const lastSent = alertThrottleMap.get(throttleKey) || 0;
    if (now - lastSent < ALERT_THROTTLE_MS) {
      const geoQuick: GeoIpInfo = await getIpGeolocation(data.ipAddress).catch(() => ({
        ip: data.ipAddress,
        city: '-',
        region: '-',
        country: '-',
        countryCode: '-',
        isp: '-',
        org: '-',
        lat: null,
        lon: null,
        mapsUrl: '',
        isLocal: false,
      }));
      return {
        success: true,
        throttled: true,
        recipient,
        geoInfo: geoQuick,
      };
    }
  }
  alertThrottleMap.set(throttleKey, now);
  if (alertThrottleMap.size > 500) {
    for (const [k, ts] of alertThrottleMap.entries()) {
      if (now - ts > ALERT_THROTTLE_MS) alertThrottleMap.delete(k);
    }
  }

  // 1. Ambil informasi geolokasi IP
  const geoInfo = await getIpGeolocation(data.ipAddress);

  // 2. Format waktu Indonesia Barat
  const timeFormatter = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const timeFormatted = `${timeFormatter.format(new Date()).replace('.', ':')} WIB`;

  // 3. Jalankan pengiriman Email & Discord secara paralel
  const emailPromise = (async (): Promise<{
    sent: boolean;
    messageId?: string;
    error?: string;
  }> => {
    const htmlContent = buildSecurityAlertHtml(data, geoInfo, timeFormatted, recipient);
    const transporter = await createEmailTransporter();

    if (!transporter) {
      console.warn(
        `[SECURITY NOTIFICATION] ${incidentType} untuk ${data.targetAccount} dari IP ${geoInfo.ip} (${geoInfo.city}, ${geoInfo.country}). (SMTP belum dikonfigurasi)`
      );
      return {
        sent: false,
        error: 'SMTP_PASS belum dikonfigurasi di environment variables.',
      };
    }

    try {
      const fromAddress =
        process.env.SMTP_FROM ||
        `"Keamanan Portal MAS Raudlatul Hidayah" <${process.env.SMTP_USER || process.env.GMAIL_USER || 'info@masraudlatulhidayah.sch.id'}>`;

      const subjectPrefix =
        incidentType === 'mass_registration' || incidentType === 'honeypot_bot'
          ? '[PERINGATAN SPAM REGISTRASI] Aktivitas Pendaftaran Massal Diblokir'
          : incidentType === 'global_register_surge'
          ? '[DARURAT KEAMANAN] Surge Guard Pendaftaran Portal Diaktifkan'
          : `[${severity.toUpperCase()} SECURITY] ${meta.discordTitle}`;

      const info = await transporter.sendMail({
        from: fromAddress,
        replyTo: 'info@masraudlatulhidayah.sch.id',
        to: recipient,
        subject: `${subjectPrefix} (${geoInfo.city || 'Indonesia'})`,
        text: `PERINGATAN KEAMANAN MA RAUDLATUL HIDAYAH\n\nJenis Insiden: ${incidentType}\nSeverity: ${severity.toUpperCase()}\nEndpoint: ${data.endpoint || '-'}\nTarget: ${data.targetAccount}\nAktor: ${data.actor || 'Eksternal'}\nAlamat IP: ${geoInfo.ip}\nLokasi: ${geoInfo.city}, ${geoInfo.region}, ${geoInfo.country}\nKoordinat: ${geoInfo.lat}, ${geoInfo.lon}\nPeta Google Maps: ${geoInfo.mapsUrl}\nPenyedia Jaringan: ${geoInfo.isp}\nWaktu: ${timeFormatted}\nTindakan: ${data.actionTaken || meta.statusBadge}\nCatatan: ${data.summaryNote || meta.bannerDesc}`,
        html: htmlContent,
      });

      console.log(`[SECURITY NOTIFICATION] Email peringatan terkirim ke ${recipient}. MessageId: ${info.messageId}`);
      return { sent: true, messageId: info.messageId };
    } catch (err: any) {
      console.error('[SECURITY NOTIFICATION] Gagal mengirim email alert:', err);
      return {
        sent: false,
        error: err?.message || 'Gagal menghubungi server email SMTP',
      };
    }
  })();

  const discordPromise = sendDiscordSecurityEmbed(data, geoInfo, timeFormatted);

  const [emailRes, discordRes] = await Promise.all([emailPromise, discordPromise]);

  return {
    success: emailRes.sent,
    messageId: emailRes.messageId,
    recipient,
    discordSent: discordRes.sent,
    discordError: discordRes.error,
    geoInfo,
    error: emailRes.error,
  };
}
