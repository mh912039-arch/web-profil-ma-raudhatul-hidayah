import { NextResponse } from 'next/server';
import { requireDeveloperAuth } from '@/lib/auth';
import {
  getActiveLockouts,
  unlockTarget,
  clearAllRateLimits,
  extractClientIp,
} from '@/lib/rateLimiter';
import {
  sendSecurityAlertEmail,
  getDiscordWebhookConfig,
  saveDiscordWebhookUrl,
} from '@/lib/securityMailer';
import { parseUserAgent } from '@/lib/deviceParser';

export async function GET(request: Request) {
  const auth = await requireDeveloperAuth(request);
  if (!auth.authorized) {
    return auth.response;
  }

  try {
    const [lockouts, discordCfg] = await Promise.all([
      getActiveLockouts(),
      getDiscordWebhookConfig(),
    ]);

    return NextResponse.json({
      success: true,
      data: lockouts,
      serverTime: Date.now(),
      targetEmail: process.env.ADMIN_ALERT_EMAIL || 'marhidayah.official@gmail.com',
      smtpConfigured: Boolean(
        process.env.SMTP_PASS || process.env.GMAIL_APP_PASS || process.env.SMTP_PASSWORD
      ),
      discordConfigured: Boolean(discordCfg.webhookUrl),
      discordSource: discordCfg.source,
      discordMaskedUrl: discordCfg.maskedUrl,
    });
  } catch {
    return NextResponse.json(
      { success: false, message: 'Gagal memuat data rate limiter.' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const auth = await requireDeveloperAuth(request);
  if (!auth.authorized) {
    return auth.response;
  }

  try {
    const body = await request.json();
    const { action, key, webhookUrl } = body;

    if (action === 'clear_all') {
      await clearAllRateLimits();
      return NextResponse.json({
        success: true,
        message: 'Seluruh pembatasan rate limit dan lockout berhasil direset.',
      });
    }

    if (action === 'unlock' && key) {
      const unlocked = await unlockTarget(key);
      if (unlocked) {
        return NextResponse.json({
          success: true,
          message: `Target ${key} berhasil dibuka dari pembatasan.`,
        });
      }
      return NextResponse.json({
        success: true,
        message: `Target ${key} tidak ditemukan atau telah kedaluwarsa secara otomatis.`,
      });
    }

    if (action === 'save_discord_webhook') {
      const saveResult = await saveDiscordWebhookUrl(typeof webhookUrl === 'string' ? webhookUrl : '');
      const updatedCfg = await getDiscordWebhookConfig();
      return NextResponse.json(
        {
          success: saveResult.success,
          message: saveResult.message,
          discordConfigured: Boolean(updatedCfg.webhookUrl),
          discordSource: updatedCfg.source,
          discordMaskedUrl: updatedCfg.maskedUrl,
        },
        { status: saveResult.success ? 200 : 400 }
      );
    }

    if (action === 'test_alert') {
      const clientIp = extractClientIp(request);
      const ua = request.headers.get('user-agent') || '';
      const deviceInfo = parseUserAgent(ua);

      const result = await sendSecurityAlertEmail({
        incidentType: 'system_test',
        severity: 'info',
        endpoint: '/api/auth/rate-limit',
        method: 'POST',
        targetAccount: auth.session?.email || 'admin@raudlatulhidayah.sch.id',
        actor: `${auth.session?.username || 'Developer'} (Simulasi Panel CMS)`,
        ipAddress: clientIp,
        userAgent: ua,
        deviceInfo: `Pengujian Sistem Keamanan (${deviceInfo.display})`,
        attemptCount: 1,
        actionTaken: 'Simulasi Alert Multi-Saluran',
        bypassThrottle: true,
      });

      const parts: string[] = [];
      parts.push(
        result.success
          ? `Email terkirim ke ${result.recipient}`
          : `Email belum terkirim (${result.error || 'SMTP belum aktif'})`
      );
      parts.push(
        result.discordSent
          ? 'Discord Webhook terkirim'
          : `Discord belum terkirim (${result.discordError || 'Webhook belum disetel'})`
      );

      return NextResponse.json({
        success: true,
        message: `Hasil Uji Alert: ${parts.join(' | ')}.`,
        geoInfo: result.geoInfo,
        recipient: result.recipient,
        emailSent: result.success,
        discordSent: Boolean(result.discordSent),
        discordError: result.discordError,
      });
    }

    return NextResponse.json(
      { success: false, message: 'Aksi tidak valid atau parameter tidak lengkap.' },
      { status: 400 }
    );
  } catch {
    return NextResponse.json(
      { success: false, message: 'Gagal memproses permintaan sistem keamanan.' },
      { status: 500 }
    );
  }
}
