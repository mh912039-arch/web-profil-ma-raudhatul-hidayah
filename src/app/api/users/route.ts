import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireAuth, hashPassword, verifyPassword, isDeveloperSession } from '@/lib/auth';
import { extractClientIp } from '@/lib/rateLimiter';
import { parseUserAgent } from '@/lib/deviceParser';
import { sendSecurityAlertEmail } from '@/lib/securityMailer';
import {
  readUsers,
  writeUsers,
  readSessions,
  writeSessions,
  revokeUserAccounts,
  unrevokeUserAccounts,
  isUserOnline,
  UserAccountItem,
  UserSessionItem,
} from '@/lib/userStore';

export type { UserAccountItem, UserSessionItem };

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Sanitasi data akun pengguna: jangan pernah kembalikan kolom hash/teks password ke antarmuka klien
 */
function sanitizeUser(u: UserAccountItem) {
  const { password: _pwd, ...sanitized } = u;
  return sanitized;
}

export async function GET(request: Request) {
  // Hanya Administrator yang berhak mengelola direktori pengguna dan melihat sesi login
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }

  const rawUsers = await readUsers();
  const sessions = await readSessions();

  let hasStatusChange = false;
  const users = rawUsers.map((u) => {
    const online = isUserOnline(u);
    if (u.is_online && !online) {
      hasStatusChange = true;
      return { ...u, is_online: false };
    }
    return { ...u, is_online: online };
  });

  if (hasStatusChange) {
    writeUsers(users).catch(() => {});
  }

  const totalUsers = users.length;
  const isDev = isDeveloperSession(auth.session);
  const activeSessions = isDev ? sessions.filter((s) => s.status === 'active').length : 0;
  const activeUsers = users.filter((u) => u.is_online).length;

  return NextResponse.json({
    success: true,
    users: users.map(sanitizeUser),
    sessions: isDev ? sessions : [],
    stats: {
      totalUsers,
      activeSessions,
      activeUsers,
    },
  });
}

export async function POST(request: Request) {
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }
  const clientIp = extractClientIp(request);
  const ua = request.headers.get('user-agent') || '';
  const deviceInfo = parseUserAgent(ua);
  const actorLabel = `${auth.session?.username || 'admin'} (${auth.session?.email || '-'})`;

  try {
    const body = await request.json();

    if (!body.name || !body.email) {
      return NextResponse.json(
        { success: false, message: 'Nama lengkap dan email wajib diisi.' },
        { status: 400 }
      );
    }

    const users = await readUsers();
    const cleanEmail = body.email.trim().toLowerCase();
    const cleanUsername = (body.username?.trim().toLowerCase() || cleanEmail.split('@')[0]);

    const duplicate = users.find(
      (u) =>
        (u.email && u.email.toLowerCase() === cleanEmail) ||
        (u.username && u.username.toLowerCase() === cleanUsername)
    );
    if (duplicate) {
      return NextResponse.json(
        { success: false, message: `Email "${cleanEmail}" atau username "${cleanUsername}" sudah digunakan oleh akun "${duplicate.name}".` },
        { status: 409 }
      );
    }

    const requestedRole = body.role || 'guru';
    const isCallerDev = isDeveloperSession(auth.session);
    const requestedPerms = Array.isArray(body.permissions) ? body.permissions : null;

    if (!isCallerDev && (requestedRole === 'admin' || (requestedPerms && requestedPerms.includes('users')))) {
      sendSecurityAlertEmail({
        incidentType: 'privilege_escalation_attempt',
        severity: 'critical',
        endpoint: '/api/users',
        method: 'POST',
        targetAccount: cleanEmail,
        actor: actorLabel,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: '403 Forbidden (Cegah Buat Admin)',
        summaryNote: `${actorLabel} mencoba membuat akun Administrator baru (${cleanEmail}) tanpa otorisasi Developer Utama.`,
        bypassThrottle: true,
      }).catch(() => {});

      return NextResponse.json(
        {
          success: false,
          message: 'Akses Ditolak: Hanya Akun Developer Utama yang berhak membuat akun Administrator atau memberikan hak akses modul Pengguna.',
        },
        { status: 403 }
      );
    }

    const rawPassword = typeof body.password === 'string' ? body.password.trim() : '';
    if (requestedRole === 'admin' && rawPassword.length < 8) {
      return NextResponse.json(
        { success: false, message: 'Kata sandi untuk akun Administrator wajib diisi minimal 8 karakter.' },
        { status: 400 }
      );
    }

    if (rawPassword && rawPassword.length < 8) {
      return NextResponse.json(
        { success: false, message: 'Kata sandi pengguna minimal terdiri dari 8 karakter.' },
        { status: 400 }
      );
    }

    const defaultPass = body.role === 'siswa' ? 'siswa2026' : 'guru2026';
    const newUser: UserAccountItem = {
      id: body.id || `usr-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      name: body.name.trim(),
      email: cleanEmail,
      username: cleanUsername,
      password: hashPassword(rawPassword || defaultPass),
      role: requestedRole,
      status: body.status || 'Aktif',
      permissions: requestedPerms
        ? requestedPerms
        : requestedRole === 'admin'
        ? [
            'overview',
            'ppdb',
            'registrations',
            'teachers',
            'articles',
            'achievements',
            'extracurricular',
            'schedules',
            'classes',
            'calendar',
            'messages',
            'profile',
            'homepage',
            'users',
          ]
        : ['schedules', 'classes', 'calendar', 'articles', 'achievements'],
      created_at: new Date().toISOString(),
      password_changed_at: new Date().toISOString(),
      session_version: 1,
      last_login: 'Belum pernah login',
      last_device: 'Belum ada data',
      last_device_type: 'desktop',
      last_ip: '-',
      is_online: false,
    };

    users.unshift(newUser);
    await unrevokeUserAccounts([newUser.id, newUser.email, newUser.username]);
    await writeUsers(users);

    if (newUser.role === 'admin' || newUser.permissions.includes('users')) {
      sendSecurityAlertEmail({
        incidentType: 'sensitive_account_change',
        severity: 'critical',
        endpoint: '/api/users',
        method: 'POST',
        targetAccount: `${newUser.name} (${newUser.email})`,
        actor: actorLabel,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: `Akun ${newUser.role.toUpperCase()} Dibuat`,
        summaryNote: `Akun berhak akses tinggi (${newUser.role.toUpperCase()}) baru ditambahkan: ${newUser.email}.`,
        bypassThrottle: true,
      }).catch(() => {});
    }

    return NextResponse.json({
      success: true,
      message: `Akun "${newUser.name}" berhasil ditambahkan dengan peran ${newUser.role.toUpperCase()}.`,
      user: sanitizeUser(newUser),
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, message: err.message || 'Gagal menambahkan akun pengguna.' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }
  const clientIp = extractClientIp(request);
  const ua = request.headers.get('user-agent') || '';
  const deviceInfo = parseUserAgent(ua);
  const actorLabel = `${auth.session?.username || 'admin'} (${auth.session?.email || '-'})`;

  try {
    const body = await request.json();

    // 1. Aksi Cabut Sesi Login (Revoke Session) - Khusus Developer Utama
    if (body.action === 'revoke_session' && body.session_id) {
      if (!isDeveloperSession(auth.session)) {
        return NextResponse.json(
          { success: false, message: 'Akses Ditolak: Hanya akun Developer Utama yang berhak memutuskan sesi perangkat.' },
          { status: 403 }
        );
      }
      const sessions = await readSessions();
      let revokedTarget: UserSessionItem | undefined;
      const updatedSessions = sessions.map((s) => {
        if (s.id === body.session_id) {
          revokedTarget = s;
          return { ...s, status: 'expired' as const };
        }
        return s;
      });
      await writeSessions(updatedSessions);

      // Invalidasi cookie JWT yang sudah terbit dengan menaikkan session_version
      if (revokedTarget) {
        const users = await readUsers();
        let bumped = false;
        for (const u of users) {
          const match =
            (revokedTarget.user_id && u.id === revokedTarget.user_id) ||
            (revokedTarget.email && u.email && u.email.toLowerCase() === revokedTarget.email.toLowerCase());
          if (match) {
            u.session_version = (u.session_version || 1) + 1;
            u.is_online = false;
            bumped = true;
          }
        }
        if (bumped) {
          await writeUsers(users);
        }
      }

      return NextResponse.json({
        success: true,
        message: 'Sesi login perangkat berhasil diputuskan dan token sebelumnya dinonaktifkan.',
      });
    }

    // 2. Aksi Update Akun Pengguna & Hak Akses
    const { id, role, status, permissions, name, email, username, password, currentPassword } = body;
    if (!id) {
      return NextResponse.json(
        { success: false, message: 'ID pengguna wajib disertakan.' },
        { status: 400 }
      );
    }

    const users = await readUsers();
    const idx = users.findIndex((u) => u.id === id);

    if (idx === -1) {
      return NextResponse.json(
        { success: false, message: 'Pengguna tidak ditemukan.' },
        { status: 404 }
      );
    }

    const targetUser = users[idx];
    const isCallerDev = isDeveloperSession(auth.session);
    const isTargetDev = isDeveloperSession(targetUser);
    const isSameUser =
      Boolean(auth.session?.userId && auth.session.userId === targetUser.id) ||
      Boolean(auth.session?.email && targetUser.email && auth.session.email.toLowerCase() === targetUser.email.toLowerCase());

    // Guard 1: Akun Developer Utama tidak pernah boleh diubah oleh siapa pun kecuali dirinya sendiri
    if (isTargetDev && !isCallerDev) {
      sendSecurityAlertEmail({
        incidentType: 'privilege_escalation_attempt',
        severity: 'critical',
        endpoint: '/api/users',
        method: 'PATCH',
        targetAccount: targetUser.email,
        actor: actorLabel,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: '403 Forbidden (Ubah Developer Diblokir)',
        summaryNote: `${actorLabel} mencoba memodifikasi/mengganti sandi Akun Developer Utama (${targetUser.email}).`,
        bypassThrottle: true,
      }).catch(() => {});

      return NextResponse.json(
        { success: false, message: 'Akses Ditolak: Akun Developer Utama hanya dapat dikelola oleh Developer itu sendiri.' },
        { status: 403 }
      );
    }

    // Guard 2: Non-Developer Admin dilarang mengubah akun Admin lain atau mempromosikan peran Admin
    if (!isCallerDev) {
      if (targetUser.role === 'admin' && !isSameUser) {
        sendSecurityAlertEmail({
          incidentType: 'privilege_escalation_attempt',
          severity: 'critical',
          endpoint: '/api/users',
          method: 'PATCH',
          targetAccount: targetUser.email,
          actor: actorLabel,
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '403 Forbidden (Ubah Admin Lain Diblokir)',
          summaryNote: `${actorLabel} mencoba mengubah data/sandi akun Administrator lain (${targetUser.email}).`,
          bypassThrottle: true,
        }).catch(() => {});

        return NextResponse.json(
          {
            success: false,
            message: 'Akses Ditolak: Anda tidak memiliki izin untuk mengubah kata sandi atau hak akses akun Administrator lain. Hubungi Developer Utama.',
          },
          { status: 403 }
        );
      }

      if (role && role === 'admin' && targetUser.role !== 'admin') {
        sendSecurityAlertEmail({
          incidentType: 'privilege_escalation_attempt',
          severity: 'critical',
          endpoint: '/api/users',
          method: 'PATCH',
          targetAccount: targetUser.email,
          actor: actorLabel,
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '403 Forbidden (Promosi Admin Diblokir)',
          summaryNote: `${actorLabel} mencoba mempromosikan "${targetUser.email}" ke peran Administrator.`,
          bypassThrottle: true,
        }).catch(() => {});

        return NextResponse.json(
          { success: false, message: 'Akses Ditolak: Hanya Akun Developer Utama yang dapat mengangkat Administrator baru.' },
          { status: 403 }
        );
      }

      if (Array.isArray(permissions) && permissions.includes('users') && !targetUser.permissions?.includes('users')) {
        sendSecurityAlertEmail({
          incidentType: 'privilege_escalation_attempt',
          severity: 'critical',
          endpoint: '/api/users',
          method: 'PATCH',
          targetAccount: targetUser.email,
          actor: actorLabel,
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: '403 Forbidden (Izin Users Diblokir)',
          summaryNote: `${actorLabel} mencoba memberi izin modul Pengguna kepada "${targetUser.email}".`,
          bypassThrottle: true,
        }).catch(() => {});

        return NextResponse.json(
          { success: false, message: 'Akses Ditolak: Hanya Akun Developer Utama yang dapat memberikan hak kelola pengguna.' },
          { status: 403 }
        );
      }
    }

    const cleanNewPassword = password && String(password).trim() !== '' && !String(password).startsWith('h256:')
      ? String(password).trim()
      : '';

    if (cleanNewPassword) {
      if (cleanNewPassword.length < 8) {
        return NextResponse.json(
          { success: false, message: 'Kata sandi baru minimal harus terdiri dari 8 karakter.' },
          { status: 400 }
        );
      }

      if (['admin123', 'guru2026', 'siswa2026', 'developer', 'developer123', 'password', '12345678'].includes(cleanNewPassword.toLowerCase())) {
        return NextResponse.json(
          { success: false, message: 'Kata sandi tersebut terlalu lemah/umum dan diblokir oleh sistem keamanan.' },
          { status: 400 }
        );
      }

      // Admin non-Developer yang mengubah sandi akunnya sendiri wajib verifikasi sandi lama
      if (!isCallerDev && isSameUser && targetUser.password) {
        if (!currentPassword || !verifyPassword(String(currentPassword).trim(), targetUser.password)) {
          sendSecurityAlertEmail({
            incidentType: 'privilege_escalation_attempt',
            severity: 'critical',
            endpoint: '/api/users',
            method: 'PATCH',
            targetAccount: targetUser.email,
            actor: actorLabel,
            ipAddress: clientIp,
            userAgent: ua,
            deviceInfo: deviceInfo.display,
            actionTaken: '403 Forbidden (Sandi Lama Salah)',
            summaryNote: `Percobaan ganti sandi akun ${targetUser.email} gagal karena verifikasi sandi lama tidak cocok.`,
            bypassThrottle: true,
          }).catch(() => {});

          return NextResponse.json(
            { success: false, message: 'Kata sandi lama wajib diisi dengan benar sebelum mengganti kata sandi akun Anda sendiri.' },
            { status: 403 }
          );
        }
      }
    }

    const shouldBumpSession = Boolean(cleanNewPassword) || (status && status !== targetUser.status) || (role && role !== targetUser.role);
    const nextSessionVersion = shouldBumpSession ? (targetUser.session_version || 1) + 1 : (targetUser.session_version || 1);

    const updatedUser: UserAccountItem = {
      ...targetUser,
      ...(name ? { name: name.trim() } : {}),
      ...(email ? { email: email.trim().toLowerCase() } : {}),
      ...(username ? { username: username.trim() } : {}),
      ...(role ? { role } : {}),
      ...(status ? { status } : {}),
      ...(cleanNewPassword
        ? {
            password: hashPassword(cleanNewPassword),
            password_changed_at: new Date().toISOString(),
          }
        : {}),
      session_version: nextSessionVersion,
      ...(Array.isArray(permissions) ? { permissions } : {}),
    };

    users[idx] = updatedUser;
    await writeUsers(users);

    // Jika kata sandi / status / role berubah, matikan seluruh sesi login lama pengguna tersebut
    if (shouldBumpSession) {
      try {
        const sessions = await readSessions();
        const tEmail = targetUser.email?.toLowerCase();
        const updatedSessions = sessions.map((s) => {
          const isMatch =
            (s.user_id && s.user_id === targetUser.id) ||
            (tEmail && s.email && s.email.toLowerCase() === tEmail);
          return isMatch && s.status === 'active' ? { ...s, status: 'expired' as const } : s;
        });
        await writeSessions(updatedSessions);
      } catch {}

      if (cleanNewPassword || targetUser.role === 'admin' || updatedUser.role === 'admin') {
        sendSecurityAlertEmail({
          incidentType: 'sensitive_account_change',
          severity: 'critical',
          endpoint: '/api/users',
          method: 'PATCH',
          targetAccount: `${updatedUser.name} (${updatedUser.email})`,
          actor: actorLabel,
          ipAddress: clientIp,
          userAgent: ua,
          deviceInfo: deviceInfo.display,
          actionTaken: cleanNewPassword ? 'Kata Sandi Diubah + Sesi Lama Diputus' : 'Status / Peran Akun Diubah',
          summaryNote: cleanNewPassword
            ? `Kata sandi untuk ${updatedUser.email} (${updatedUser.role}) baru saja diubah oleh ${actorLabel}. Semua cookie sesi sebelumnya telah dinonaktifkan.`
            : `Status/peran akun ${updatedUser.email} diubah oleh ${actorLabel} (status: ${updatedUser.status}, role: ${updatedUser.role}).`,
          bypassThrottle: true,
        }).catch(() => {});
      }
    }

    return NextResponse.json({
      success: true,
      message: cleanNewPassword
        ? `Kata sandi dan hak akses "${updatedUser.name}" berhasil diperbarui. Seluruh sesi login lama telah diputuskan otomatis.`
        : `Hak akses untuk "${updatedUser.name}" berhasil diperbarui.`,
      user: sanitizeUser(updatedUser),
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, message: err.message || 'Gagal memperbarui hak akses pengguna.' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  const auth = await requireAuth(['admin'], request);
  if (!auth.authorized) {
    return auth.response!;
  }
  const clientIp = extractClientIp(request);
  const ua = request.headers.get('user-agent') || '';
  const deviceInfo = parseUserAgent(ua);
  const actorLabel = `${auth.session?.username || 'admin'} (${auth.session?.email || '-'})`;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json(
        { success: false, message: 'ID pengguna diperlukan.' },
        { status: 400 }
      );
    }

    let users = await readUsers();
    const cleanId = id.trim().toLowerCase();
    const targetUser = users.find(
      (u) =>
        u.id.toLowerCase() === cleanId ||
        (u.email && u.email.toLowerCase() === cleanId) ||
        (u.username && u.username.toLowerCase() === cleanId)
    );

    if (!targetUser) {
      return NextResponse.json(
        { success: false, message: 'Pengguna tidak ditemukan atau sudah dihapus.' },
        { status: 404 }
      );
    }

    if (targetUser.role === 'admin' && !isDeveloperSession(auth.session)) {
      sendSecurityAlertEmail({
        incidentType: 'privilege_escalation_attempt',
        severity: 'critical',
        endpoint: '/api/users',
        method: 'DELETE',
        targetAccount: targetUser.email,
        actor: actorLabel,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: deviceInfo.display,
        actionTaken: '403 Forbidden (Hapus Admin Diblokir)',
        summaryNote: `${actorLabel} mencoba menghapus akun Administrator (${targetUser.email}).`,
        bypassThrottle: true,
      }).catch(() => {});

      return NextResponse.json(
        { success: false, message: 'Akses Ditolak: Hanya Akun Developer Utama yang berhak menghapus akun Administrator.' },
        { status: 403 }
      );
    }

    if (
      targetUser.id === 'usr-1' ||
      targetUser.username?.toLowerCase() === 'developer' ||
      (targetUser.email &&
        ['admin@raudhatulhidayah.sch.id', 'admin@raudlatulhidayah.sch.id'].includes(
          targetUser.email.toLowerCase()
        ))
    ) {
      return NextResponse.json(
        { success: false, message: 'Akun Utama Developer tidak dapat dihapus demi keamanan sistem.' },
        { status: 403 }
      );
    }

    // 1. Masukkan seluruh pengidentifikasi akun ke daftar hitam pencabutan permanen (Tombstone Revocation)
    const revokedKeys = [
      targetUser.id,
      targetUser.email,
      targetUser.username,
    ].filter(Boolean) as string[];

    await revokeUserAccounts(revokedKeys);

    // 2. Filter ketat akun dari daftar pengguna aktif
    const beforeCount = users.length;
    users = users.filter((u) => {
      if (u.id.toLowerCase() === targetUser.id.toLowerCase()) return false;
      if (targetUser.email && u.email && u.email.toLowerCase() === targetUser.email.toLowerCase()) return false;
      if (targetUser.username && u.username && u.username.toLowerCase() === targetUser.username.toLowerCase()) return false;
      return true;
    });

    if (users.length === beforeCount) {
      return NextResponse.json(
        { success: false, message: 'Pengguna tidak ditemukan.' },
        { status: 404 }
      );
    }

    await writeUsers(users);

    // 3. Cabut & hapus juga seluruh sesi aktif terkait pengguna yang dihapus agar tidak tertinggal
    try {
      const sessions = await readSessions();
      const targetEmail = targetUser.email?.toLowerCase();
      const targetUsername = targetUser.username?.toLowerCase();
      const updatedSessions = sessions.filter((s) => {
        if (s.user_id && s.user_id.toLowerCase() === targetUser.id.toLowerCase()) return false;
        if (targetEmail && s.email && s.email.toLowerCase() === targetEmail) return false;
        if (targetUsername && s.user_name && s.user_name.toLowerCase() === targetUsername) return false;
        return true;
      });
      if (updatedSessions.length !== sessions.length) {
        await writeSessions(updatedSessions);
      }
    } catch {
      // non-blocking
    }

    return NextResponse.json({
      success: true,
      message: `Akun "${targetUser.name}" berhasil dihapus secara permanen. Akun ini tidak akan dapat login lagi.`,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, message: err.message || 'Gagal menghapus akun pengguna.' },
      { status: 500 }
    );
  }
}
