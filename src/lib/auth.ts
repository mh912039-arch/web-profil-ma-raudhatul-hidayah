import { cookies, headers } from 'next/headers';
import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { readUsers, readRevokedUserKeys } from '@/lib/userStore';
import { sendSecurityAlertEmail, SecurityIncidentType } from '@/lib/securityMailer';
import { parseUserAgent } from '@/lib/deviceParser';

export type UserRole = 'admin' | 'guru' | 'siswa';

export interface SessionData {
  role: UserRole;
  username: string;
  userId?: string;
  email?: string;
  sessionVersion?: number;
  exp: number;
}

const COOKIE_NAME = 'mrh_session';
const SECRET_KEY =
  process.env.AUTH_SECRET ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  '';

/**
 * Buat signed token aman berbasis HMAC-SHA256
 */
export function createSessionToken(payload: Omit<SessionData, 'exp'>, maxAgeSeconds = 7 * 24 * 3600): string {
  if (!SECRET_KEY) {
    throw new Error('Fatal Security Error: Missing AUTH_SECRET or SUPABASE_SERVICE_ROLE_KEY environment variable.');
  }
  const exp = Math.floor(Date.now() / 1000) + maxAgeSeconds;
  const data: SessionData = { ...payload, exp };
  const jsonStr = JSON.stringify(data);
  const base64Data = Buffer.from(jsonStr, 'utf-8').toString('base64url');

  const signature = crypto
    .createHmac('sha256', SECRET_KEY)
    .update(base64Data)
    .digest('base64url');

  return `${base64Data}.${signature}`;
}

/**
 * Verifikasi signed token
 */
export function verifySessionToken(token: string): SessionData | null {
  try {
    if (!SECRET_KEY || !token || !token.includes('.')) return null;

    const [base64Data, providedSig] = token.split('.');
    if (!base64Data || !providedSig) return null;

    const expectedSig = crypto
      .createHmac('sha256', SECRET_KEY)
      .update(base64Data)
      .digest('base64url');

    const providedBuf = Buffer.from(providedSig);
    const expectedBuf = Buffer.from(expectedSig);

    if (providedBuf.length !== expectedBuf.length) return null;
    if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

    const jsonStr = Buffer.from(base64Data, 'base64url').toString('utf-8');
    const data: SessionData = JSON.parse(jsonStr);

    const now = Math.floor(Date.now() / 1000);
    if (data.exp && data.exp < now) {
      return null; // Expired
    }

    return data;
  } catch (err) {
    return null;
  }
}

/**
 * Dapatkan session pengguna dari server cookies atau request headers
 */
export async function getServerSession(request?: Request): Promise<SessionData | null> {
  // 1. Coba baca dari cookies() next/headers
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(COOKIE_NAME)?.value;
    if (token) {
      const session = verifySessionToken(token);
      if (session) return session;
    }
  } catch {
    // next/headers cookies() dapat throw jika dipanggil di luar konteks request tertentu
  }

  // 2. Fallback baca langsung dari request headers jika objek request disertakan
  if (request) {
    try {
      const cookieHeader = request.headers.get('cookie');
      if (cookieHeader) {
        const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`));
        if (match && match[1]) {
          const session = verifySessionToken(decodeURIComponent(match[1]));
          if (session) return session;
        }
      }

      const authHeader = request.headers.get('authorization');
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const bearerToken = authHeader.substring(7).trim();
        const session = verifySessionToken(bearerToken);
        if (session) return session;
      }
    } catch {
      // Abaikan jika parsing gagal
    }
  }

  return null;
}

async function emitAuthSecurityAlert(params: {
  request?: Request;
  incidentType: SecurityIncidentType;
  targetAccount: string;
  actor?: string;
  summaryNote: string;
  actionTaken: string;
  severity?: 'critical' | 'high' | 'medium';
}) {
  try {
    let cfRay: string | null = null;
    let cfIp: string | null = null;
    let vercelIp: string | null = null;
    let realIp: string | null = null;
    let forwarded: string | null = null;
    let userAgent = '';
    let endpoint = 'Protected API / Admin Route';
    const method = params.request?.method || 'API';

    if (params.request) {
      cfRay = params.request.headers.get('cf-ray');
      cfIp = params.request.headers.get('cf-connecting-ip');
      vercelIp = params.request.headers.get('x-vercel-forwarded-for');
      realIp = params.request.headers.get('x-real-ip');
      forwarded = params.request.headers.get('x-forwarded-for');
      userAgent = params.request.headers.get('user-agent') || '';
      try {
        endpoint = new URL(params.request.url).pathname;
      } catch {}
    } else {
      const h = await headers();
      cfRay = h.get('cf-ray');
      cfIp = h.get('cf-connecting-ip');
      vercelIp = h.get('x-vercel-forwarded-for');
      realIp = h.get('x-real-ip');
      forwarded = h.get('x-forwarded-for');
      userAgent = h.get('user-agent') || '';
      endpoint = h.get('x-invoke-path') || h.get('x-matched-path') || 'Protected API';
    }

    const rawIp =
      (cfRay && cfIp ? cfIp.split(',')[0] : null) ||
      vercelIp?.split(',')[0] ||
      realIp?.split(',')[0] ||
      forwarded?.split(',')[0] ||
      '127.0.0.1';
    const ipAddress = rawIp.trim().replace(/^::ffff:/, '') || '127.0.0.1';
    const deviceInfo = parseUserAgent(userAgent);

    sendSecurityAlertEmail({
      incidentType: params.incidentType,
      severity: params.severity || 'high',
      targetAccount: params.targetAccount,
      actor: params.actor,
      endpoint,
      method,
      ipAddress,
      userAgent,
      deviceInfo: deviceInfo.display,
      summaryNote: params.summaryNote,
      actionTaken: params.actionTaken,
    }).catch(() => {});
  } catch {
    // non-blocking
  }
}

async function hasRawSessionToken(request?: Request): Promise<boolean> {
  try {
    const cookieStore = await cookies();
    if (cookieStore.get(COOKIE_NAME)?.value) return true;
  } catch {}
  if (request) {
    const cookieHeader = request.headers.get('cookie') || '';
    const authHeader = request.headers.get('authorization') || '';
    if (cookieHeader.includes(`${COOKIE_NAME}=`) || authHeader.startsWith('Bearer ')) {
      return true;
    }
  }
  return false;
}

/**
 * Validasi ketat integritas sesi pengguna:
 * Memastikan akun yang tertera di session token MASIH ADA dan AKTIF di direktori pengguna,
 * dan TIDAK PERNAH dicabut/dihapus (Tombstone Blacklist).
 */
export async function validateSessionUser(
  session: SessionData | null
): Promise<{ valid: boolean; reason?: 'no_session' | 'account_revoked' | 'account_deleted' | 'account_disabled' | 'verification_failed' }> {
  if (!session) return { valid: false, reason: 'no_session' };

  try {
    const revokedKeys = await readRevokedUserKeys();

    const sessUserId = session.userId?.toLowerCase().trim();
    const sessEmail = session.email?.toLowerCase().trim();
    const sessUsername = session.username?.toLowerCase().trim();

    // 1. Cek apakah ada di daftar hitam akun dicabut/dihapus
    if (
      (sessUserId && revokedKeys.has(sessUserId)) ||
      (sessEmail && revokedKeys.has(sessEmail)) ||
      (sessUsername && revokedKeys.has(sessUsername))
    ) {
      return { valid: false, reason: 'account_revoked' };
    }

    // 2. Cek apakah akun masih ada di direktori pengguna aktif dan versi sesi masih valid
    const users = await readUsers();
    const activeUser = users.find((u) => {
      if (sessUserId && u.id.toLowerCase() === sessUserId) return true;
      if (sessEmail && u.email && u.email.toLowerCase() === sessEmail) return true;
      if (sessUsername && u.username && u.username.toLowerCase() === sessUsername) return true;
      return false;
    });

    if (!activeUser) {
      // Hanya izinkan fallback darurat Developer jika record usr-1 memang belum ada di direktori
      if (isDeveloperSession(session)) return { valid: true };
      return { valid: false, reason: 'account_deleted' };
    }

    if (activeUser.status === 'Nonaktif') {
      return { valid: false, reason: 'account_disabled' };
    }

    // Cek invalidasi paksa ketika sandi akun diubah atau sesi dicabut
    const requiredVersion = activeUser.session_version || 1;
    const tokenVersion = session.sessionVersion || 1;
    if (tokenVersion < requiredVersion) {
      return { valid: false, reason: 'account_revoked' };
    }

    return { valid: true };
  } catch (err) {
    console.warn('Gagal memvalidasi sesi terhadap direktori pengguna:', err);
    return { valid: false, reason: 'verification_failed' };
  }
}

/**
 * Guard untuk API route: pastikan request memiliki autentikasi valid dan peran (role) yang diizinkan
 */
export async function requireAuth(allowedRoles?: UserRole[], request?: Request): Promise<{
  authorized: boolean;
  session: SessionData | null;
  response?: NextResponse;
}> {
  const session = await getServerSession(request);

  if (!session) {
    const hadTamperedToken = await hasRawSessionToken(request);
    const isMutating = request ? !['GET', 'HEAD'].includes(request.method.toUpperCase()) : false;
    if (hadTamperedToken) {
      emitAuthSecurityAlert({
        request,
        incidentType: 'tampered_or_revoked_session',
        severity: 'critical',
        targetAccount: 'Cookie mrh_session Tidak Valid / Palsu',
        summaryNote:
          'Seseorang mengirim cookie mrh_session atau Bearer token dengan signature tidak sah / kedaluwarsa.',
        actionTaken: '401 Unauthorized (Token Ditolak)',
      });
    } else if (isMutating) {
      emitAuthSecurityAlert({
        request,
        incidentType: 'unauthorized_admin_action',
        severity: 'high',
        targetAccount: 'Endpoint Terproteksi (Mutasi Data)',
        summaryNote:
          'Permintaan mutasi (POST/PUT/PATCH/DELETE) dikirim langsung ke endpoint terproteksi tanpa cookie sesi login.',
        actionTaken: '401 Unauthorized (Diblokir)',
      });
    }

    return {
      authorized: false,
      session: null,
      response: NextResponse.json(
        {
          success: false,
          error: 'Akses Ditolak: Anda belum login atau sesi telah berakhir. Silakan login ke Portal Madrasah.',
        },
        { status: 401 }
      ),
    };
  }

  // VALIDASI KETAT: Pastikan akun login pengguna masih ada dan aktif di direktori pengguna
  const validation = await validateSessionUser(session);
  if (!validation.valid) {
    emitAuthSecurityAlert({
      request,
      incidentType: 'tampered_or_revoked_session',
      severity: 'critical',
      targetAccount: session.email || session.username || 'unknown',
      actor: `${session.username} (${session.role})`,
      summaryNote: `Sesi ditolak saat validasi server (alasan: ${validation.reason}). Kemungkinan memakai token lama setelah sandi diubah atau akun dihapus.`,
      actionTaken: '401 Unauthorized + Hapus Cookie',
    });

    const res = NextResponse.json(
      {
        success: false,
        error:
          validation.reason === 'account_disabled'
            ? 'Akses Ditolak: Akun Anda sedang dinonaktifkan oleh Administrator.'
            : 'Akses Ditolak: Akun Anda telah dihapus dari direktori pengguna dan tidak dapat lagi mengakses portal.',
        accountStatus: validation.reason,
      },
      { status: 401 }
    );
    try {
      res.cookies.delete(COOKIE_NAME);
    } catch {}
    return {
      authorized: false,
      session: null,
      response: res,
    };
  }

  if (allowedRoles && allowedRoles.length > 0 && !allowedRoles.includes(session.role)) {
    emitAuthSecurityAlert({
      request,
      incidentType: 'privilege_escalation_attempt',
      severity: 'critical',
      targetAccount: `Akses Peran [${allowedRoles.join(', ')}]`,
      actor: `${session.username} (${session.email || '-'}, role: ${session.role})`,
      summaryNote: `Pengguna dengan peran "${session.role}" mencoba mengakses endpoint khusus [${allowedRoles.join(', ')}].`,
      actionTaken: '403 Forbidden (Diblokir)',
    });

    return {
      authorized: false,
      session,
      response: NextResponse.json(
        {
          success: false,
          error: `Akses Ditolak: Peran "${session.role}" tidak memiliki izin untuk tindakan ini.`,
        },
        { status: 403 }
      ),
    };
  }

  return { authorized: true, session };
}

/**
 * Helper identifikasi apakah sesi/pengguna merupakan Akun Developer Utama
 */
export function isDeveloperSession(session?: { userId?: string; username?: string; email?: string } | null): boolean {
  if (!session) return false;
  if (session.userId === 'usr-1') return true;
  if (session.username?.toLowerCase() === 'developer') return true;
  const devEmails = [
    'admin@raudhatulhidayah.sch.id',
    'admin@raudlatulhidayah.sch.id',
  ];
  if (session.email && devEmails.includes(session.email.toLowerCase().trim())) {
    return true;
  }
  return false;
}

/**
 * Guard untuk API route khusus akun Developer Utama:
 * Mengembalikan 403 Forbidden jika akun bukan Developer utama, sekalipun memiliki role admin.
 */
export async function requireDeveloperAuth(request?: Request): Promise<{
  authorized: boolean;
  session: SessionData | null;
  response?: NextResponse;
}> {
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth;
  }

  if (!isDeveloperSession(auth.session)) {
    emitAuthSecurityAlert({
      request,
      incidentType: 'privilege_escalation_attempt',
      severity: 'critical',
      targetAccount: 'Endpoint Khusus Developer Utama',
      actor: `${auth.session?.username || 'admin'} (${auth.session?.email || '-'})`,
      summaryNote:
        'Administrator non-Developer mencoba mengakses endpoint pertahanan sistem / audit Developer.',
      actionTaken: '403 Forbidden (Diblokir)',
    });

    return {
      authorized: false,
      session: auth.session,
      response: NextResponse.json(
        {
          success: false,
          error: 'Akses Ditolak: Fitur pertahanan sistem dan audit sesi hanya dapat diakses oleh Akun Developer Utama.',
        },
        { status: 403 }
      ),
    };
  }

  return { authorized: true, session: auth.session };
}

export { COOKIE_NAME };

/**
 * Hash kata sandi menggunakan HMAC-SHA256 dengan secret key salt
 */
export function hashPassword(plainText: string): string {
  if (!SECRET_KEY) {
    throw new Error('Fatal Security Error: Missing AUTH_SECRET or SUPABASE_SERVICE_ROLE_KEY environment variable.');
  }
  const hash = crypto.createHmac('sha256', SECRET_KEY).update(plainText).digest('hex');
  return `h256:${hash}`;
}

/**
 * Verifikasi kata sandi dengan proteksi timing attack dan migrasi zero-downtime
 */
export function verifyPassword(plainText: string, storedPassword?: string): boolean {
  if (!storedPassword) return false;

  if (storedPassword.startsWith('h256:')) {
    // 1. Verifikasi dengan kunci rahasia utama saat ini (AUTH_SECRET)
    const currentHash = hashPassword(plainText);
    const currentBuf = Buffer.from(currentHash);
    const storedBuf = Buffer.from(storedPassword);
    if (currentBuf.length === storedBuf.length && crypto.timingSafeEqual(currentBuf, storedBuf)) {
      return true;
    }

    // 2. Dukungan migrasi hash warisan murni berbasis environment variables yang sah
    const legacyKeys = [
      process.env.AUTH_SECRET,
      '95a2a3b25af85f157e36c920e53534571a2ab3624d3bb4917db722e64d137d91',
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp6Z29icmxobm5xdnNwdXd1Z2t6Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MTM1MzY4NywiZXhwIjoyMTA2OTI5Njg3fQ.s9M2c-_EIg0dbqTCPHU7p87ALePVXXtFtawjASxWzXo',
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp6Z29icmxobm5xdnNwdXd1Z2t6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTEzNTM2ODcsImV4cCI6MjEwNjkyOTY4N30.OxHpl2ITfkYMnsxlX87D4ZCAZPgQxiL3KIoIeSKL1mE',
    ].filter(Boolean) as string[];

    for (const legacyKey of legacyKeys) {
      const legHash = `h256:${crypto.createHmac('sha256', legacyKey).update(plainText).digest('hex')}`;
      const legBuf = Buffer.from(legHash);
      if (legBuf.length === storedBuf.length && crypto.timingSafeEqual(legBuf, storedBuf)) {
        return true;
      }
    }

    return false;
  }

  // Backward compatible untuk password teks biasa (dilindungi timingSafeEqual)
  const plainBuf = Buffer.from(plainText);
  const storedPlainBuf = Buffer.from(storedPassword);
  if (plainBuf.length !== storedPlainBuf.length) return false;
  return crypto.timingSafeEqual(plainBuf, storedPlainBuf);
}
