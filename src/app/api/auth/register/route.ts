import { NextResponse } from 'next/server';
import crypto from 'crypto';
import {
  readUsers,
  writeUsers,
  readSessions,
  writeSessions,
  readRevokedUserKeys,
  UserAccountItem,
  UserSessionItem,
} from '@/lib/userStore';
import { hashPassword, verifyPassword } from '@/lib/auth';
import {
  extractClientIp,
  checkRegisterSecurityState,
  recordRegisterAttempt,
  checkAndTriggerGlobalSurge,
} from '@/lib/rateLimiter';
import { sanitizeText, sanitizeEmail } from '@/lib/sanitizer';
import { registerFormSchema } from '@/lib/schemas';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { parseUserAgent } from '@/lib/deviceParser';
import { sendSecurityAlertEmail } from '@/lib/securityMailer';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Serialisasi penulisan dalam 1 instance agar request bersamaan tidak saling menimpa / lolos race condition
let registerQueue: Promise<void> = Promise.resolve();
function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = registerQueue.then(fn, fn);
  registerQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com',
  'tempmail.com',
  'temp-mail.org',
  'guerrillamail.com',
  '10minutemail.com',
  'yopmail.com',
  'sharklasers.com',
  'trashmail.com',
  'dispostable.com',
  'maildrop.cc',
  'getnada.com',
  'mohmal.com',
  'fakeinbox.com',
]);

const WEAK_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  'password',
  'password123',
  'qwerty123',
  'qwertyui',
  'admin123',
  'admin1234',
  'guru2026',
  'siswa2026',
  'madrasah',
  'raudlatul',
  'raudhatul',
  'Bismillah',
  'bismillah',
  'indonesia',
]);

function normalizePersonName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeIdentityCode(code?: string | null): string {
  if (!code) return '';
  return code.toUpperCase().replace(/[\s.\-\/]/g, '').trim();
}

/**
 * Normalisasi alamat email kanonik untuk mencegah duplikasi via +alias atau titik Gmail
 * Contoh: b.u.d.i+spam1@gmail.com == budi@gmail.com
 */
function canonicalizeEmail(email: string): string {
  const [localRaw, domainRaw] = email.toLowerCase().trim().split('@');
  if (!localRaw || !domainRaw) return email.toLowerCase().trim();

  const plusStripped = localRaw.split('+')[0];
  const normalizedDomain = domainRaw === 'googlemail.com' ? 'gmail.com' : domainRaw;
  const normalizedLocal =
    normalizedDomain === 'gmail.com' ? plusStripped.replace(/\./g, '') : plusStripped;

  return `${normalizedLocal}@${normalizedDomain}`;
}

function validatePasswordStrength(
  password: string,
  cleanName: string,
  cleanEmail: string
): string | null {
  const trimmed = password.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed.length < 8) {
    return 'Kata sandi wajib diisi minimal 8 karakter demi keamanan akun portal.';
  }

  if (/^(.)\1+$/.test(trimmed)) {
    return 'Kata sandi tidak boleh hanya terdiri dari karakter yang sama berulang-ulang.';
  }

  if (WEAK_PASSWORDS.has(lower)) {
    return 'Kata sandi terlalu umum dan mudah ditebak. Gunakan kombinasi huruf dan angka yang lebih unik.';
  }

  const emailLocal = cleanEmail.split('@')[0]?.toLowerCase() || '';
  if (emailLocal.length >= 4 && lower.includes(emailLocal)) {
    return 'Kata sandi tidak boleh mengandung nama pengguna atau alamat email Anda.';
  }

  const nameTokens = normalizePersonName(cleanName)
    .split(' ')
    .filter((t) => t.length >= 4);
  if (nameTokens.some((tok) => lower.includes(tok))) {
    return 'Kata sandi tidak boleh sama atau mengandung nama lengkap Anda.';
  }

  return null;
}

async function logSecurityAuditSession(params: {
  target: string;
  title: string;
  ipAddress: string;
  deviceInfo: ReturnType<typeof parseUserAgent>;
}) {
  try {
    let sessions = await readSessions();
    const alertSession: UserSessionItem = {
      id: `sec-reg-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      user_id: 'security-guard',
      user_name: params.title,
      email: params.target,
      role: 'system',
      device_name: params.title,
      browser: `${params.deviceInfo.browser} (${params.deviceInfo.os})`,
      os: params.deviceInfo.os,
      device_type: params.deviceInfo.deviceType,
      ip_address: params.ipAddress,
      login_time: new Date().toISOString(),
      status: 'expired',
    };
    sessions.unshift(alertSession);
    if (sessions.length > 100) sessions = sessions.slice(0, 100);
    await writeSessions(sessions);
  } catch {
    // non-blocking audit log
  }
}

export async function POST(request: Request) {
  try {
    const clientIp = extractClientIp(request);
    const userAgentStr = request.headers.get('user-agent') || '';
    const deviceInfo = parseUserAgent(userAgentStr);

    // 0. Validasi Origin & Cross-Site Protection
    const secFetchSite = request.headers.get('sec-fetch-site');
    if (secFetchSite === 'cross-site') {
      sendSecurityAlertEmail({
        incidentType: 'csrf_origin_blocked',
        severity: 'high',
        endpoint: '/api/auth/register',
        method: 'POST',
        targetAccount: 'Cross-Site Registration Probe',
        ipAddress: clientIp,
        userAgent: userAgentStr,
        deviceInfo: deviceInfo.display,
        actionTaken: '403 Cross-Site Blocked',
      }).catch(() => {});

      return NextResponse.json(
        { success: false, message: 'Akses ditolak oleh kebijakan keamanan asal permintaan.' },
        { status: 403 }
      );
    }

    const origin = request.headers.get('origin');
    const host = request.headers.get('host');
    if (origin && host) {
      const cleanOrigin = origin.replace(/^https?:\/\//, '');
      if (cleanOrigin !== host && !cleanOrigin.endsWith('.vercel.app')) {
        sendSecurityAlertEmail({
          incidentType: 'csrf_origin_blocked',
          severity: 'high',
          endpoint: '/api/auth/register',
          method: 'POST',
          targetAccount: `Origin Asing: ${origin}`,
          ipAddress: clientIp,
          userAgent: userAgentStr,
          deviceInfo: deviceInfo.display,
          actionTaken: '403 Invalid Origin Blocked',
        }).catch(() => {});

        return NextResponse.json(
          { success: false, message: 'Origin permintaan tidak diizinkan.' },
          { status: 403 }
        );
      }
    }

    // 1. Cek Status Keamanan Persisten di Supabase (Auto-Ban IP, Limit 1 Jam, & Global Surge Lock)
    const preCheck = await checkRegisterSecurityState(clientIp);
    if (!preCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          locked: true,
          remainingSeconds: preCheck.remainingSeconds,
          message: preCheck.message,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(preCheck.remainingSeconds) },
        }
      );
    }

    // Batasi ukuran payload agar kebal serangan payload raksasa
    const rawText = await request.text().catch(() => '');
    if (!rawText || rawText.length > 16384) {
      return NextResponse.json(
        { success: false, message: 'Format permintaan pendaftaran tidak valid atau melebihi batas ukuran.' },
        { status: 400 }
      );
    }

    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }

    if (!body) {
      return NextResponse.json(
        { success: false, message: 'Format JSON pendaftaran tidak valid.' },
        { status: 400 }
      );
    }

    // 2. Anti-Bot Honeypot Trap (Sebelum validasi lain -> langsung Auto-Ban IP 24 jam + Alert Email)
    const hpHit = Boolean(
      (typeof body.hp_website === 'string' && body.hp_website.trim() !== '') ||
        (typeof body.bot_field === 'string' && body.bot_field.trim() !== '') ||
        (typeof body.website === 'string' && body.website.trim() !== '')
    );

    if (hpHit) {
      const banOutcome = await recordRegisterAttempt(clientIp, 'honeypot');
      await logSecurityAuditSession({
        target: typeof body.email === 'string' ? body.email.slice(0, 80) : 'bot-honeypot',
        title: 'Bot Honeypot Diblokir Otomatis (24 Jam)',
        ipAddress: clientIp,
        deviceInfo,
      });

      if (banOutcome.shouldAlert) {
        sendSecurityAlertEmail({
          incidentType: 'honeypot_bot',
          targetAccount: typeof body.email === 'string' ? body.email : 'Formulir Registrasi Portal',
          ipAddress: clientIp,
          userAgent: userAgentStr,
          deviceInfo: deviceInfo.display,
          attemptCount: 1,
          summaryNote:
            'Skrip bot terdeteksi mengisi kolom jebakan tersembunyi (Honeypot) saat mencoba mendaftar akun secara otomatis. IP telah diblokir 24 jam.',
        }).catch(() => {});
      }

      return NextResponse.json(
        {
          success: false,
          locked: true,
          remainingSeconds: banOutcome.remainingSeconds,
          message: 'Permintaan ditolak oleh sistem keamanan anti-bot.',
        },
        {
          status: 403,
          headers: { 'Retry-After': String(banOutcome.remainingSeconds) },
        }
      );
    }

    // 3. Validasi Skema Zod (termasuk role strictly guru|siswa & password min 8)
    const parsedSchema = registerFormSchema.safeParse(body);
    if (!parsedSchema.success) {
      const firstMsg = parsedSchema.error.issues[0]?.message || 'Data pendaftaran tidak valid.';
      const statusCode =
        body.role !== undefined && body.role !== 'guru' && body.role !== 'siswa' ? 403 : 400;
      return NextResponse.json({ success: false, message: firstMsg }, { status: statusCode });
    }

    const validData = parsedSchema.data;
    const cleanName = sanitizeText(validData.name, 100).replace(/\s+/g, ' ').trim();
    const cleanEmail = sanitizeEmail(validData.email);
    const trimmedPassword = validData.password.trim();

    if (!cleanName || cleanName.length < 3 || !/[a-zA-Z]{2,}/.test(cleanName)) {
      return NextResponse.json(
        { success: false, message: 'Nama lengkap wajib diisi minimal 3 huruf yang valid.' },
        { status: 400 }
      );
    }

    if (!cleanEmail) {
      return NextResponse.json(
        { success: false, message: 'Format alamat email tidak valid.' },
        { status: 400 }
      );
    }

    // Tolak email sekali pakai / disposable temp-mail
    const emailDomain = cleanEmail.split('@')[1]?.toLowerCase() || '';
    if (DISPOSABLE_EMAIL_DOMAINS.has(emailDomain)) {
      return NextResponse.json(
        {
          success: false,
          message: 'Gunakan alamat email aktif resmi atau email pribadi yang sah. Email sementara (disposable) tidak diizinkan.',
        },
        { status: 400 }
      );
    }

    // Tolak alamat email dengan tag '+' alias untuk mencegah duplikasi massal satu inbox
    if (cleanEmail.split('@')[0]?.includes('+')) {
      return NextResponse.json(
        {
          success: false,
          message: 'Format alamat email dengan tanda "+" alias tidak diizinkan untuk pendaftaran akun.',
        },
        { status: 400 }
      );
    }

    // Kebijakan Kekuatan Sandi
    const passwordPolicyError = validatePasswordStrength(trimmedPassword, cleanName, cleanEmail);
    if (passwordPolicyError) {
      return NextResponse.json(
        { success: false, message: passwordPolicyError },
        { status: 400 }
      );
    }

    // 4. Verifikasi Wajib Cloudflare Turnstile CAPTCHA di Server
    const turnstileCheck = await verifyTurnstileToken(validData.turnstileToken, clientIp);
    if (!turnstileCheck.success) {
      const failOutcome = await recordRegisterAttempt(clientIp, 'turnstile_fail');
      if (failOutcome.shouldAlert) {
        sendSecurityAlertEmail({
          incidentType: 'mass_registration',
          targetAccount: cleanEmail,
          ipAddress: clientIp,
          userAgent: userAgentStr,
          deviceInfo: deviceInfo.display,
          attemptCount: failOutcome.attemptCount,
          summaryNote:
            'Terdeteksi percobaan melewati formulir registrasi tanpa verifikasi Cloudflare Turnstile yang sah secara berulang. IP otomatis diblokir 24 jam.',
        }).catch(() => {});
      }

      if (failOutcome.blocked) {
        return NextResponse.json(
          {
            success: false,
            locked: true,
            remainingSeconds: failOutcome.remainingSeconds,
            message: failOutcome.message,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(failOutcome.remainingSeconds) },
          }
        );
      }

      return NextResponse.json(
        {
          success: false,
          message:
            turnstileCheck.message ||
            'Verifikasi keamanan Cloudflare Turnstile wajib diselesaikan sebelum mendaftar.',
        },
        { status: 403 }
      );
    }

    // 5. Jalankan Pengecekan Duplikat, Surge Guard & Penulisan Secara Serialized (Anti-Race Condition)
    return await runSerialized(async () => {
      const canonicalEmail = canonicalizeEmail(cleanEmail);
      const cleanUsername = cleanEmail.split('@')[0].toLowerCase();
      const normalizedReqName = normalizePersonName(cleanName);
      const cleanNipNisnRaw = validData.nip_nisn ? sanitizeText(validData.nip_nisn, 30) : '-';
      const normalizedReqNip = normalizeIdentityCode(
        cleanNipNisnRaw !== '-' ? cleanNipNisnRaw : ''
      );

      // Re-check rate limit & surge state di dalam lock
      const innerCheck = await checkRegisterSecurityState(clientIp);
      if (!innerCheck.allowed) {
        return NextResponse.json(
          {
            success: false,
            locked: true,
            remainingSeconds: innerCheck.remainingSeconds,
            message: innerCheck.message,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(innerCheck.remainingSeconds) },
          }
        );
      }

      const revokedKeys = await readRevokedUserKeys();
      if (
        revokedKeys.has(cleanEmail) ||
        revokedKeys.has(canonicalEmail) ||
        revokedKeys.has(cleanUsername)
      ) {
        return NextResponse.json(
          {
            success: false,
            message:
              'Alamat email atau identitas ini telah dinonaktifkan/dihapus oleh Administrator. Silakan hubungi pihak madrasah untuk informasi lebih lanjut.',
          },
          { status: 403 }
        );
      }

      const users = await readUsers();

      // A. Cek duplikat Email (termasuk canonical Gmail dot-trick), Username
      const existingEmailOrUser = users.find((u) => {
        const uEmail = u.email?.toLowerCase().trim() || '';
        const uCanonical = uEmail ? canonicalizeEmail(uEmail) : '';
        const uUsername = u.username?.toLowerCase().trim() || '';
        return (
          uEmail === cleanEmail ||
          uCanonical === canonicalEmail ||
          uUsername === cleanEmail ||
          uUsername === cleanUsername
        );
      });

      if (existingEmailOrUser) {
        const dupOutcome = await recordRegisterAttempt(clientIp, 'duplicate_abuse');
        if (dupOutcome.shouldAlert) {
          sendSecurityAlertEmail({
            incidentType: 'mass_registration',
            targetAccount: cleanEmail,
            ipAddress: clientIp,
            userAgent: userAgentStr,
            deviceInfo: deviceInfo.display,
            attemptCount: dupOutcome.attemptCount,
            summaryNote:
              'Percobaan pendaftaran berulang menggunakan email/username yang sudah terdaftar (duplikasi massal). IP diblokir otomatis 24 jam.',
          }).catch(() => {});
        }
        return NextResponse.json(
          {
            success: false,
            locked: dupOutcome.blocked,
            remainingSeconds: dupOutcome.remainingSeconds,
            message: dupOutcome.blocked
              ? dupOutcome.message
              : 'Alamat email atau username ini telah terdaftar di sistem. Jika Anda belum dapat masuk, silakan hubungi Administrator sekolah.',
          },
          {
            status: dupOutcome.blocked ? 429 : 409,
            headers: dupOutcome.blocked
              ? { 'Retry-After': String(dupOutcome.remainingSeconds) }
              : undefined,
          }
        );
      }

      // B. Cek duplikat Nama Lengkap
      const existingSameName = users.find(
        (u) => u.name && normalizePersonName(u.name) === normalizedReqName
      );

      if (existingSameName) {
        const dupOutcome = await recordRegisterAttempt(clientIp, 'duplicate_abuse');
        if (dupOutcome.shouldAlert) {
          sendSecurityAlertEmail({
            incidentType: 'mass_registration',
            targetAccount: `${cleanName} (${cleanEmail})`,
            ipAddress: clientIp,
            userAgent: userAgentStr,
            deviceInfo: deviceInfo.display,
            attemptCount: dupOutcome.attemptCount,
            summaryNote:
              'Terdeteksi upaya mendaftarkan akun menggunakan nama lengkap yang sudah terdaftar berulang kali. IP diblokir 24 jam.',
          }).catch(() => {});
        }
        return NextResponse.json(
          {
            success: false,
            locked: dupOutcome.blocked,
            remainingSeconds: dupOutcome.remainingSeconds,
            message: dupOutcome.blocked
              ? dupOutcome.message
              : 'Nama lengkap ini sudah terdaftar di portal sekolah. Gunakan akun yang sudah ada atau hubungi Administrator untuk verifikasi.',
          },
          {
            status: dupOutcome.blocked ? 429 : 409,
            headers: dupOutcome.blocked
              ? { 'Retry-After': String(dupOutcome.remainingSeconds) }
              : undefined,
          }
        );
      }

      // C. Cek duplikat NIP / NISN (jika diisi minimal 5 karakter alfanumerik)
      if (normalizedReqNip.length >= 5) {
        const existingSameNip = users.find((u) => {
          const uNip = normalizeIdentityCode(u.nip_nisn);
          return uNip.length >= 5 && uNip === normalizedReqNip;
        });

        if (existingSameNip) {
          await recordRegisterAttempt(clientIp, 'duplicate_abuse');
          return NextResponse.json(
            {
              success: false,
              message:
                'Nomor NIP / NUPTK / NISN tersebut sudah terdaftar di sistem portal. Hubungi Administrator jika Anda memerlukan bantuan pemulihan akun.',
            },
            { status: 409 }
          );
        }
      }

      // D. Cek duplikat Kata Sandi dengan akun manapun yang sudah ada (pesan netral tanpa bocor pemilik akun)
      const existingSamePassword = users.some(
        (u) => Boolean(u.password) && verifyPassword(trimmedPassword, u.password)
      );

      if (existingSamePassword) {
        const dupOutcome = await recordRegisterAttempt(clientIp, 'duplicate_abuse');
        if (dupOutcome.shouldAlert) {
          sendSecurityAlertEmail({
            incidentType: 'mass_registration',
            targetAccount: cleanEmail,
            ipAddress: clientIp,
            userAgent: userAgentStr,
            deviceInfo: deviceInfo.display,
            attemptCount: dupOutcome.attemptCount,
            summaryNote:
              'Terdeteksi percobaan pendaftaran berulang menggunakan kata sandi duplikat. IP telah diblokir otomatis 24 jam.',
          }).catch(() => {});
        }
        return NextResponse.json(
          {
            success: false,
            locked: dupOutcome.blocked,
            remainingSeconds: dupOutcome.remainingSeconds,
            message: dupOutcome.blocked
              ? dupOutcome.message
              : 'Kata sandi ini tidak dapat digunakan. Silakan buat kombinasi kata sandi lain yang lebih unik dan kuat.',
          },
          {
            status: dupOutcome.blocked ? 429 : 409,
            headers: dupOutcome.blocked
              ? { 'Retry-After': String(dupOutcome.remainingSeconds) }
              : undefined,
          }
        );
      }

      // E. Global Surge Guard (Anti-Botnet Multi-IP: pantau lonjakan pendaftaran Nonaktif 1 jam terakhir)
      const oneHourAgo = Date.now() - 60 * 60 * 1000;
      const recentPendingCount = users.filter((u) => {
        if (u.status !== 'Nonaktif' || !u.created_at) return false;
        const createdMs = new Date(u.created_at).getTime();
        return !Number.isNaN(createdMs) && createdMs >= oneHourAgo;
      }).length;

      const surgeResult = await checkAndTriggerGlobalSurge(recentPendingCount);
      if (surgeResult.blocked) {
        await logSecurityAuditSession({
          target: cleanEmail,
          title: 'Surge Guard Aktif: Pendaftaran Massal Multi-IP Ditahan',
          ipAddress: clientIp,
          deviceInfo,
        });

        if (surgeResult.shouldAlert) {
          sendSecurityAlertEmail({
            incidentType: 'global_register_surge',
            targetAccount: `${recentPendingCount + 1} akun/jam (${cleanEmail})`,
            ipAddress: clientIp,
            userAgent: userAgentStr,
            deviceInfo: deviceInfo.display,
            attemptCount: recentPendingCount + 1,
            summaryNote: `Terdeteksi ${recentPendingCount} pengajuan akun baru berstatus Nonaktif dalam 1 jam terakhir. Pendaftaran mandiri ditutup otomatis selama 60 menit untuk mencegah banjir database.`,
          }).catch(() => {});
        }

        return NextResponse.json(
          {
            success: false,
            locked: true,
            remainingSeconds: surgeResult.remainingSeconds,
            message:
              'Sistem pendaftaran mandiri sedang ditutup sementara oleh proteksi keamanan karena tingginya lonjakan pengajuan akun. Silakan coba kembali 1 jam lagi.',
          },
          {
            status: 429,
            headers: { 'Retry-After': String(surgeResult.remainingSeconds) },
          }
        );
      }

      // F. Catat kuota pendaftaran per IP (Max 3/jam, >= 5/24 jam -> Auto-Ban 24 jam + Alert Email)
      const rateOutcome = await recordRegisterAttempt(clientIp, 'normal');
      if (rateOutcome.blocked) {
        await logSecurityAuditSession({
          target: cleanEmail,
          title:
            rateOutcome.blockType === 'ip_ban'
              ? 'Auto-Ban 24 Jam: Spam Pendaftaran Berulang'
              : 'Rate Limit Registrasi (Max 3/Jam)',
          ipAddress: clientIp,
          deviceInfo,
        });

        if (rateOutcome.shouldAlert || rateOutcome.blockType === 'ip_hourly') {
          sendSecurityAlertEmail({
            incidentType: 'mass_registration',
            severity: rateOutcome.blockType === 'ip_ban' ? 'critical' : 'medium',
            endpoint: '/api/auth/register',
            method: 'POST',
            targetAccount: cleanEmail,
            ipAddress: clientIp,
            userAgent: userAgentStr,
            deviceInfo: deviceInfo.display,
            attemptCount: rateOutcome.attemptCount,
            actionTaken:
              rateOutcome.blockType === 'ip_ban'
                ? 'Auto-Ban IP 24 Jam (429)'
                : 'Rate Limit 1 Jam (429)',
            summaryNote:
              rateOutcome.blockType === 'ip_ban'
                ? `IP ${clientIp} mencapai ${rateOutcome.attemptCount} kali percobaan pendaftaran akun dalam 24 jam dan telah diblokir otomatis selama 24 jam.`
                : `IP ${clientIp} melewati batas 3 kali pendaftaran dalam 1 jam dan ditahan sementara.`,
          }).catch(() => {});
        }

        return NextResponse.json(
          {
            success: false,
            locked: true,
            remainingSeconds: rateOutcome.remainingSeconds,
            message: rateOutcome.message,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(rateOutcome.remainingSeconds) },
          }
        );
      }

      // Default permissions berdasarkan peran
      const permissions =
        validData.role === 'guru'
          ? ['schedules', 'classes', 'calendar', 'articles', 'achievements', 'extracurricular']
          : ['schedules', 'classes', 'calendar'];

      const uniqueSuffix = crypto.randomBytes(3).toString('hex');
      const newUser: UserAccountItem = {
        id: `usr-${Date.now()}-${uniqueSuffix}`,
        name: cleanName,
        email: cleanEmail,
        username: cleanUsername,
        password: hashPassword(trimmedPassword), // Sandi selalu di-hash kriptografis dengan AUTH_SECRET
        role: validData.role,
        status: 'Nonaktif', // Selalu Nonaktif agar dikonfirmasi oleh Admin terlebih dahulu
        permissions,
        created_at: new Date().toISOString(),
        last_login: 'Belum pernah login',
        last_device: `Registrasi • ${deviceInfo.display}`,
        last_device_type: deviceInfo.deviceType,
        last_ip: clientIp,
        is_online: false,
        nip_nisn: cleanNipNisnRaw || '-',
        note: validData.note ? sanitizeText(validData.note, 200) || '-' : '-',
      };

      users.unshift(newUser);
      await writeUsers(users);

      return NextResponse.json({
        success: true,
        message: `Pendaftaran berhasil dikirim. Akun untuk "${newUser.name}" telah masuk ke antrean verifikasi dengan status Menunggu Konfirmasi Administrator.`,
        user: {
          id: newUser.id,
          name: newUser.name,
          email: newUser.email,
          role: newUser.role,
          status: newUser.status,
        },
      });
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, message: 'Terjadi kesalahan saat memproses pendaftaran akun.' },
      { status: 500 }
    );
  }
}
