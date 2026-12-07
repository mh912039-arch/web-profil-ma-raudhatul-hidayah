import { supabaseAdmin } from './supabaseClient';
import fs from 'fs/promises';
import path from 'path';

export interface RateLimitEntry {
  key: string; // "ip:1.2.3.4" | "user:admin" | "reg_ip:1.2.3.4" | "reg_ban:1.2.3.4" | "reg_day:1.2.3.4" | "reg_global:..."
  type: 'ip' | 'user' | 'register' | 'global';
  target: string;
  attempts: number;
  firstAttemptAt: number;
  lastAttemptAt: number;
  lockedUntil: number; // Timestamp ms, 0 jika belum terkunci
  expiresAt?: number; // Kapan jendela counter kedaluwarsa (default: lastAttemptAt + WINDOW_DURATION_MS)
  reason?: string;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  locked: boolean;
  remainingAttempts: number;
  remainingSeconds: number;
  remainingMinutes: number;
  lockedReason?: string;
}

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 menit
const WINDOW_DURATION_MS = 15 * 60 * 1000;  // 15 menit jendela percobaan

// Kebijakan Ketat Anti-Spam Pendaftaran Akun (Persisten Supabase)
const REG_MAX_ATTEMPTS_PER_HOUR = 3;
const REG_HOUR_WINDOW_MS = 60 * 60 * 1000;       // 1 jam
const REG_HOUR_LOCK_MS = 60 * 60 * 1000;         // Blokir 1 jam jika > 3x/jam
const REG_MAX_ATTEMPTS_PER_DAY = 5;
const REG_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;   // 24 jam
const REG_BAN_DURATION_MS = 24 * 60 * 60 * 1000; // Auto-Ban IP 24 jam jika >= 5x/hari atau honeypot
const REG_GLOBAL_SURGE_LIMIT = 10;               // Maksimal 10 pendaftaran baru global / jam
const REG_GLOBAL_SURGE_LOCK_MS = 60 * 60 * 1000; // Cooldown global 1 jam bila ada serangan botnet

function isEntryActive(entry: RateLimitEntry, now: number): boolean {
  if (entry.lockedUntil > now) return true;
  const expiry = entry.expiresAt ?? entry.lastAttemptAt + WINDOW_DURATION_MS;
  return now < expiry;
}

/**
 * Ekstraksi IP Klien Terpercaya (Anti Header-Spoofing)
 * Hanya mempercayai cf-connecting-ip jika permintaan benar-benar melewati Cloudflare (cf-ray ada),
 * serta memprioritaskan header edge Vercel yang tidak dapat dipalsukan oleh klien.
 */
export function extractClientIp(request: Request): string {
  const cfRay = request.headers.get('cf-ray');
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfRay && cfIp) {
    return cleanIp(cfIp.split(',')[0]);
  }

  const vercelIp = request.headers.get('x-vercel-forwarded-for');
  if (vercelIp) {
    return cleanIp(vercelIp.split(',')[0]);
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp) {
    return cleanIp(realIp.split(',')[0]);
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    return cleanIp(forwarded.split(',')[0]);
  }

  return '127.0.0.1';
}

// Layer 1: In-Memory cache (sub-millisecond)
const memoryCache = new Map<string, RateLimitEntry>();
let lastSyncTimestamp = 0;
const SYNC_INTERVAL_MS = 20 * 1000; // Sinkronisasi database tiap 20 detik atau saat update

const localFallbackPath = path.join(process.cwd(), 'src', 'data', 'rateLimitData.json');

/**
 * Sinkronisasi data rate limit dari Supabase PostgreSQL (Layer 2)
 */
async function syncFromStorage(forceRefresh = false): Promise<void> {
  const now = Date.now();
  if (!forceRefresh && now - lastSyncTimestamp < SYNC_INTERVAL_MS && memoryCache.size > 0) {
    return;
  }

  try {
    const { data: row } = await supabaseAdmin
      .from('teachers_staff')
      .select('education')
      .eq('code', 'SYS_LIMIT')
      .maybeSingle();

    if (row && row.education) {
      const parsed: RateLimitEntry[] = JSON.parse(row.education);
      if (Array.isArray(parsed)) {
        memoryCache.clear();
        for (const entry of parsed) {
          // Hanya masukkan entri yang belum kedaluwarsa
          if (isEntryActive(entry, now)) {
            memoryCache.set(entry.key, entry);
          }
        }
      }
    }
    lastSyncTimestamp = now;
  } catch (err) {
    // Fallback baca lokal jika offline
    try {
      const raw = await fs.readFile(localFallbackPath, 'utf-8');
      const parsed: RateLimitEntry[] = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (isEntryActive(entry, now)) {
            memoryCache.set(entry.key, entry);
          }
        }
      }
    } catch {
      // Abaikan jika berkas belum ada
    }
  }
}

/**
 * Simpan data rate limit ke Supabase PostgreSQL & file lokal
 */
async function syncToStorage(): Promise<void> {
  const now = Date.now();
  const activeEntries: RateLimitEntry[] = [];

  for (const entry of memoryCache.values()) {
    // Bersihkan entri kedaluwarsa
    if (isEntryActive(entry, now)) {
      activeEntries.push(entry);
    }
  }

  // 1. Simpan ke Supabase
  try {
    const { data: updated, error: supaErr } = await supabaseAdmin
      .from('teachers_staff')
      .update({
        education: JSON.stringify(activeEntries),
        is_active: true,
        updated_at: new Date().toISOString(),
      })
      .eq('code', 'SYS_LIMIT')
      .select('id');

    if (supaErr || !updated || updated.length === 0) {
      const { error: insErr } = await supabaseAdmin.from('teachers_staff').insert({
        name: 'Sistem Proteksi Rate Limit',
        code: 'SYS_LIMIT',
        category_label: 'Sistem',
        subject_name: 'RateLimit',
        education: JSON.stringify(activeEntries),
        order_no: 9991,
        role: 'system',
        is_active: true,
        updated_at: new Date().toISOString(),
      });
      if (insErr) {
        console.error('Gagal insert SYS_LIMIT ke Supabase:', insErr.message);
      }
    }
  } catch (err) {
    console.warn('Gagal menyimpan rate limit ke Supabase:', err);
  }

  // 2. Best-effort simpan lokal
  try {
    await fs.writeFile(localFallbackPath, JSON.stringify(activeEntries, null, 2), 'utf-8');
  } catch {
    // Safe on serverless read-only filesystem
  }
}

/**
 * Normalisasi IP & Identifier
 */
function cleanIp(ip: string): string {
  const trimmed = (ip || '127.0.0.1').trim();
  return trimmed.startsWith('::ffff:') ? trimmed.replace('::ffff:', '') : trimmed;
}

function cleanId(identifier?: string): string {
  return (identifier || '').trim().toLowerCase();
}

/**
 * Periksa apakah IP atau Akun sedang dibatasi / dikunci
 */
export async function checkRateLimit(
  rawIp: string,
  rawIdentifier?: string
): Promise<RateLimitCheckResult> {
  await syncFromStorage();

  const now = Date.now();
  const ip = cleanIp(rawIp);
  const identifier = cleanId(rawIdentifier);

  const ipKey = `ip:${ip}`;
  const userKey = identifier ? `user:${identifier}` : null;

  const ipRecord = memoryCache.get(ipKey);
  const userRecord = userKey ? memoryCache.get(userKey) : null;

  // 1. Cek apakah IP terkunci
  if (ipRecord && ipRecord.lockedUntil > now) {
    const remainingSeconds = Math.ceil((ipRecord.lockedUntil - now) / 1000);
    return {
      allowed: false,
      locked: true,
      remainingAttempts: 0,
      remainingSeconds,
      remainingMinutes: Math.ceil(remainingSeconds / 60),
      lockedReason: `Perangkat atau jaringan (IP: ${ip}) dibatasi sementara karena 5 kali percobaan gagal berturut-turut.`,
    };
  }

  // 2. Cek apakah Akun/Username pengguna terkunci (Anti Distributed Brute-Force)
  if (userRecord && userRecord.lockedUntil > now) {
    const remainingSeconds = Math.ceil((userRecord.lockedUntil - now) / 1000);
    return {
      allowed: false,
      locked: true,
      remainingAttempts: 0,
      remainingSeconds,
      remainingMinutes: Math.ceil(remainingSeconds / 60),
      lockedReason: `Akun "${identifier}" sedang dikunci sementara karena terdeteksi percobaan masuk tidak sah dari berbagai sumber.`,
    };
  }

  // 3. Hitung sisa percobaan yang tersisa
  const ipAttempts = ipRecord && now - ipRecord.lastAttemptAt < WINDOW_DURATION_MS ? ipRecord.attempts : 0;
  const userAttempts = userRecord && now - userRecord.lastAttemptAt < WINDOW_DURATION_MS ? userRecord.attempts : 0;
  const highestAttempts = Math.max(ipAttempts, userAttempts);
  const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - highestAttempts);

  return {
    allowed: true,
    locked: false,
    remainingAttempts: remaining,
    remainingSeconds: 0,
    remainingMinutes: 0,
  };
}

/**
 * Catat percobaan login yang gagal (Increment IP dan Akun)
 */
export async function recordFailedAttempt(
  rawIp: string,
  rawIdentifier?: string
): Promise<{
  allowed: boolean;
  locked: boolean;
  remainingAttempts: number;
  remainingSeconds: number;
  remainingMinutes: number;
  feedbackMessage: string;
}> {
  await syncFromStorage();

  const now = Date.now();
  const ip = cleanIp(rawIp);
  const identifier = cleanId(rawIdentifier);

  const ipKey = `ip:${ip}`;
  const userKey = identifier ? `user:${identifier}` : null;

  // Helper pembaruan entri
  const updateEntry = (key: string, type: 'ip' | 'user', target: string): RateLimitEntry => {
    let entry = memoryCache.get(key);
    if (!entry || now - entry.lastAttemptAt > WINDOW_DURATION_MS) {
      entry = {
        key,
        type,
        target,
        attempts: 1,
        firstAttemptAt: now,
        lastAttemptAt: now,
        lockedUntil: 0,
      };
    } else {
      entry.attempts += 1;
      entry.lastAttemptAt = now;
    }

    if (entry.attempts >= MAX_FAILED_ATTEMPTS) {
      entry.lockedUntil = now + LOCKOUT_DURATION_MS;
    }

    memoryCache.set(key, entry);
    return entry;
  };

  const updatedIp = updateEntry(ipKey, 'ip', ip);
  const updatedUser = userKey ? updateEntry(userKey, 'user', identifier) : null;

  // Simpan perubahan ke storage
  await syncToStorage();

  const isLocked = updatedIp.lockedUntil > now || (updatedUser !== null && updatedUser.lockedUntil > now);
  const maxAttempts = Math.max(updatedIp.attempts, updatedUser ? updatedUser.attempts : 0);
  const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - maxAttempts);

  let remainingSeconds = 0;
  let remainingMinutes = 0;

  if (isLocked) {
    const lockedUntil = Math.max(
      updatedIp.lockedUntil,
      updatedUser ? updatedUser.lockedUntil : 0
    );
    remainingSeconds = Math.ceil((lockedUntil - now) / 1000);
    remainingMinutes = Math.ceil(remainingSeconds / 60);

    return {
      allowed: false,
      locked: true,
      remainingAttempts: 0,
      remainingSeconds,
      remainingMinutes,
      feedbackMessage: `Batas percobaan tercapai (5 kali salah). Demi keamanan sistem madrasah, akses dibatasi sementara selama ${remainingMinutes} menit.`,
    };
  }

  // Pesan peringatan bertahap
  let feedbackMessage = 'Kata sandi salah. Harap periksa kembali sandi Anda.';
  if (remaining === 1) {
    feedbackMessage = 'Peringatan Keamanan: Tersisa 1 kali kesempatan lagi. Akses akan dibekukan selama 15 menit jika sandi kembali salah.';
  } else if (remaining === 2) {
    feedbackMessage = 'Kata sandi salah. Tersisa 2 kali percobaan sebelum akun/perangkat dikunci sementara.';
  }

  return {
    allowed: true,
    locked: false,
    remainingAttempts: remaining,
    remainingSeconds: 0,
    remainingMinutes: 0,
    feedbackMessage,
  };
}

/**
 * Reset catatan percobaan gagal setelah berhasil login
 */
export async function resetRateLimit(rawIp: string, rawIdentifier?: string): Promise<void> {
  const ip = cleanIp(rawIp);
  const identifier = cleanId(rawIdentifier);

  const ipKey = `ip:${ip}`;
  const userKey = identifier ? `user:${identifier}` : null;

  let hasChanges = false;
  if (memoryCache.has(ipKey)) {
    memoryCache.delete(ipKey);
    hasChanges = true;
  }
  if (userKey && memoryCache.has(userKey)) {
    memoryCache.delete(userKey);
    hasChanges = true;
  }

  if (hasChanges) {
    await syncToStorage();
  }
}

/**
 * Ambil daftar entri yang sedang aktif / terkunci (Untuk Admin CMS)
 */
export async function getActiveLockouts(): Promise<RateLimitEntry[]> {
  await syncFromStorage();
  const now = Date.now();
  const results: RateLimitEntry[] = [];

  for (const entry of memoryCache.values()) {
    if (isEntryActive(entry, now)) {
      results.push(entry);
    }
  }

  return results.sort((a, b) => b.lastAttemptAt - a.lastAttemptAt);
}

/**
 * Buka kunci secara manual oleh Administrator
 */
export async function unlockTarget(key: string): Promise<boolean> {
  await syncFromStorage(true);
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
    if (key.startsWith('reg_ban:') || key.startsWith('reg_ip:')) {
      const targetIp = key.replace(/^reg_(ban|ip):/, '');
      memoryCache.delete(`reg_ban:${targetIp}`);
      memoryCache.delete(`reg_ip:${targetIp}`);
      memoryCache.delete(`reg_day:${targetIp}`);
    } else if (key === 'reg_global:surge') {
      memoryCache.delete('reg_global:hour');
    }
    await syncToStorage();
    return true;
  }
  return false;
}

/**
 * Reset seluruh status pembatasan (Darurat / Maintenance)
 */
export async function clearAllRateLimits(): Promise<void> {
  memoryCache.clear();
  await syncToStorage();
}

interface EndpointHitRecord {
  count: number;
  resetAt: number;
}
const endpointHits = new Map<string, EndpointHitRecord>();

/**
 * Pembatas laju request generik untuk endpoint publik (Upload, Kontak, Registrasi, PPDB)
 */
export function checkEndpointRateLimit(
  rawIp: string,
  endpointName: string,
  maxRequests: number,
  windowSeconds: number
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const ip = cleanIp(rawIp);
  const key = `${endpointName}:${ip}`;
  const now = Date.now();
  const windowMs = windowSeconds * 1000;

  // Pembersihan berkala jika cache membengkak
  if (endpointHits.size > 2000) {
    for (const [k, v] of endpointHits.entries()) {
      if (now > v.resetAt) endpointHits.delete(k);
    }
  }

  const record = endpointHits.get(key);
  if (!record || now > record.resetAt) {
    endpointHits.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1, retryAfterSeconds: 0 };
  }

  if (record.count >= maxRequests) {
    const retryAfterSeconds = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  record.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - record.count),
    retryAfterSeconds: 0,
  };
}

export interface RegisterSecurityCheckResult {
  allowed: boolean;
  blockType?: 'global_surge' | 'ip_ban' | 'ip_hourly';
  remainingSeconds: number;
  message?: string;
}

/**
 * Periksa apakah IP atau sistem pendaftaran global sedang diblokir/cooldown di Supabase
 */
export async function checkRegisterSecurityState(
  rawIp: string
): Promise<RegisterSecurityCheckResult> {
  await syncFromStorage(true);
  const now = Date.now();
  const ip = cleanIp(rawIp);

  // 1. Cek Global Surge Lock (Multi-IP / Botnet defense)
  const globalSurge = memoryCache.get('reg_global:surge');
  if (globalSurge && globalSurge.lockedUntil > now) {
    const remainingSeconds = Math.ceil((globalSurge.lockedUntil - now) / 1000);
    const remainingMinutes = Math.ceil(remainingSeconds / 60);
    return {
      allowed: false,
      blockType: 'global_surge',
      remainingSeconds,
      message: `Sistem pendaftaran mandiri sedang dalam mode proteksi keamanan karena lonjakan pengajuan tidak wajar. Silakan coba kembali dalam ${remainingMinutes} menit atau hubungi Administrator sekolah.`,
    };
  }

  // 2. Cek Auto-Ban IP 24 jam
  const banEntry = memoryCache.get(`reg_ban:${ip}`);
  if (banEntry && banEntry.lockedUntil > now) {
    const remainingSeconds = Math.ceil((banEntry.lockedUntil - now) / 1000);
    const remainingHours = Math.max(1, Math.ceil(remainingSeconds / 3600));
    return {
      allowed: false,
      blockType: 'ip_ban',
      remainingSeconds,
      message: `Akses pendaftaran dari jaringan Anda (${ip}) diblokir sementara selama ${remainingHours} jam karena terdeteksi aktivitas pendaftaran berulang / tidak wajar.`,
    };
  }

  // 3. Cek pembatasan per jam per IP (maksimal 3x per jam)
  const hourEntry = memoryCache.get(`reg_ip:${ip}`);
  if (hourEntry && (hourEntry.lockedUntil > now || (now < (hourEntry.expiresAt ?? 0) && hourEntry.attempts >= REG_MAX_ATTEMPTS_PER_HOUR))) {
    const targetLockUntil = hourEntry.lockedUntil > now
      ? hourEntry.lockedUntil
      : (hourEntry.expiresAt ?? now + REG_HOUR_LOCK_MS);
    const remainingSeconds = Math.max(60, Math.ceil((targetLockUntil - now) / 1000));
    const remainingMinutes = Math.ceil(remainingSeconds / 60);
    return {
      allowed: false,
      blockType: 'ip_hourly',
      remainingSeconds,
      message: `Batas aman pendaftaran dari jaringan Anda tercapai (maksimal ${REG_MAX_ATTEMPTS_PER_HOUR} kali per jam). Silakan coba lagi dalam ${remainingMinutes} menit.`,
    };
  }

  return { allowed: true, remainingSeconds: 0 };
}

export interface RegisterAttemptOutcome {
  blocked: boolean;
  blockType?: 'ip_ban' | 'ip_hourly';
  shouldAlert: boolean;
  remainingSeconds: number;
  attemptCount: number;
  message?: string;
}

/**
 * Catat percobaan pendaftaran (sukses maupun ditolak) ke Supabase dengan eskalasi Auto-Ban 24 jam
 */
export async function recordRegisterAttempt(
  rawIp: string,
  reason: 'normal' | 'honeypot' | 'turnstile_fail' | 'duplicate_abuse' = 'normal'
): Promise<RegisterAttemptOutcome> {
  await syncFromStorage(true);
  const now = Date.now();
  const ip = cleanIp(rawIp);

  const banKey = `reg_ban:${ip}`;
  const dayKey = `reg_day:${ip}`;
  const hourKey = `reg_ip:${ip}`;

  // Jebakan Bot Honeypot -> Langsung Auto-Ban 24 jam pada percobaan pertama!
  if (reason === 'honeypot') {
    const banEntry: RateLimitEntry = {
      key: banKey,
      type: 'register',
      target: ip,
      attempts: 1,
      firstAttemptAt: now,
      lastAttemptAt: now,
      lockedUntil: now + REG_BAN_DURATION_MS,
      expiresAt: now + REG_BAN_DURATION_MS,
      reason: 'Bot terdeteksi mengisi kolom jebakan Honeypot saat registrasi',
    };
    memoryCache.set(banKey, banEntry);
    await syncToStorage();
    return {
      blocked: true,
      blockType: 'ip_ban',
      shouldAlert: true,
      remainingSeconds: Math.ceil(REG_BAN_DURATION_MS / 1000),
      attemptCount: 1,
      message: 'Permintaan ditolak oleh sistem keamanan anti-bot.',
    };
  }

  // Update counter 24 jam
  let dayEntry = memoryCache.get(dayKey);
  if (!dayEntry || now >= (dayEntry.expiresAt ?? 0)) {
    dayEntry = {
      key: dayKey,
      type: 'register',
      target: `${ip} (24 Jam)`,
      attempts: 1,
      firstAttemptAt: now,
      lastAttemptAt: now,
      lockedUntil: 0,
      expiresAt: now + REG_DAY_WINDOW_MS,
      reason: reason === 'normal' ? 'Aktivitas pendaftaran 24 jam' : `Pelanggaran registrasi: ${reason}`,
    };
  } else {
    dayEntry.attempts += 1;
    dayEntry.lastAttemptAt = now;
  }
  memoryCache.set(dayKey, dayEntry);

  // Update counter 1 jam
  let hourEntry = memoryCache.get(hourKey);
  if (!hourEntry || now >= (hourEntry.expiresAt ?? 0)) {
    hourEntry = {
      key: hourKey,
      type: 'register',
      target: `${ip} (1 Jam)`,
      attempts: 1,
      firstAttemptAt: now,
      lastAttemptAt: now,
      lockedUntil: 0,
      expiresAt: now + REG_HOUR_WINDOW_MS,
      reason: reason === 'normal' ? 'Batas laju pendaftaran per jam' : `Percobaan mencurigakan: ${reason}`,
    };
  } else {
    hourEntry.attempts += 1;
    hourEntry.lastAttemptAt = now;
  }

  // Eskalasi 1: Tembus >= 5 percobaan dalam 24 jam -> Auto-Ban 24 jam + Kirim Alert
  if (dayEntry.attempts >= REG_MAX_ATTEMPTS_PER_DAY) {
    const existingBan = memoryCache.get(banKey);
    const alreadyBanned = Boolean(existingBan && existingBan.lockedUntil > now);

    const banEntry: RateLimitEntry = {
      key: banKey,
      type: 'register',
      target: ip,
      attempts: dayEntry.attempts,
      firstAttemptAt: dayEntry.firstAttemptAt,
      lastAttemptAt: now,
      lockedUntil: now + REG_BAN_DURATION_MS,
      expiresAt: now + REG_BAN_DURATION_MS,
      reason: `Auto-Ban 24 Jam (${dayEntry.attempts} percobaan pendaftaran berulang dalam 24 jam)`,
    };
    hourEntry.lockedUntil = now + REG_HOUR_LOCK_MS;
    memoryCache.set(hourKey, hourEntry);
    memoryCache.set(banKey, banEntry);
    await syncToStorage();

    return {
      blocked: true,
      blockType: 'ip_ban',
      shouldAlert: !alreadyBanned,
      remainingSeconds: Math.ceil(REG_BAN_DURATION_MS / 1000),
      attemptCount: dayEntry.attempts,
      message:
        'Terlalu banyak percobaan pendaftaran berulang. Jaringan Anda diblokir otomatis selama 24 jam demi melindungi sistem portal madrasah.',
    };
  }

  // Eskalasi 2: Jika melebihi 3 kali dalam 1 jam -> kunci 1 jam
  if (hourEntry.attempts > REG_MAX_ATTEMPTS_PER_HOUR) {
    hourEntry.lockedUntil = now + REG_HOUR_LOCK_MS;
    memoryCache.set(hourKey, hourEntry);
    await syncToStorage();
    return {
      blocked: true,
      blockType: 'ip_hourly',
      shouldAlert: false,
      remainingSeconds: Math.ceil(REG_HOUR_LOCK_MS / 1000),
      attemptCount: dayEntry.attempts,
      message: `Batas maksimal ${REG_MAX_ATTEMPTS_PER_HOUR} pendaftaran per jam tercapai. Silakan tunggu 60 menit lagi.`,
    };
  }

  // Jika tepat mencapai ke-3, set cooldown kunci mulai permintaan berikutnya
  memoryCache.set(hourKey, hourEntry);
  await syncToStorage();

  return {
    blocked: false,
    shouldAlert: false,
    remainingSeconds: 0,
    attemptCount: dayEntry.attempts,
  };
}

/**
 * Global Surge Guard (Anti Botnet Multi-IP):
 * Memastikan walaupun penyerang memakai puluhan IP/VPN berbeda sekaligus,
 * pendaftaran massal akan langsung membekukan form publik selama 1 jam + kirim email darurat.
 */
export async function checkAndTriggerGlobalSurge(
  recentPendingCountInLastHour: number
): Promise<{ blocked: boolean; shouldAlert: boolean; remainingSeconds: number }> {
  await syncFromStorage(true);
  const now = Date.now();
  const surgeKey = 'reg_global:surge';
  const existingSurge = memoryCache.get(surgeKey);

  if (existingSurge && existingSurge.lockedUntil > now) {
    return {
      blocked: true,
      shouldAlert: false,
      remainingSeconds: Math.ceil((existingSurge.lockedUntil - now) / 1000),
    };
  }

  const windowKey = 'reg_global:hour';
  let globalWin = memoryCache.get(windowKey);
  if (!globalWin || now >= (globalWin.expiresAt ?? 0)) {
    globalWin = {
      key: windowKey,
      type: 'global',
      target: 'Pendaftaran Global (1 Jam)',
      attempts: 1,
      firstAttemptAt: now,
      lastAttemptAt: now,
      lockedUntil: 0,
      expiresAt: now + REG_HOUR_WINDOW_MS,
    };
  } else {
    globalWin.attempts += 1;
    globalWin.lastAttemptAt = now;
  }
  memoryCache.set(windowKey, globalWin);

  if (
    recentPendingCountInLastHour >= REG_GLOBAL_SURGE_LIMIT ||
    globalWin.attempts > REG_GLOBAL_SURGE_LIMIT + 3
  ) {
    const surgeEntry: RateLimitEntry = {
      key: surgeKey,
      type: 'global',
      target: 'GLOBAL_REGISTER_SURGE',
      attempts: Math.max(recentPendingCountInLastHour, globalWin.attempts),
      firstAttemptAt: globalWin.firstAttemptAt,
      lastAttemptAt: now,
      lockedUntil: now + REG_GLOBAL_SURGE_LOCK_MS,
      expiresAt: now + REG_GLOBAL_SURGE_LOCK_MS,
      reason: `Global Surge Guard aktif (${Math.max(recentPendingCountInLastHour, globalWin.attempts)} pengajuan akun dalam 1 jam)`,
    };
    memoryCache.set(surgeKey, surgeEntry);
    await syncToStorage();
    return {
      blocked: true,
      shouldAlert: true,
      remainingSeconds: Math.ceil(REG_GLOBAL_SURGE_LOCK_MS / 1000),
    };
  }

  await syncToStorage();
  return { blocked: false, shouldAlert: false, remainingSeconds: 0 };
}
