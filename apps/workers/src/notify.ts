// Notify side job (plan 8.2 step 7): a push notification for one account, optionally one user.
// Rules:
// - push_devices is read inside withTenant (RLS), and only the userId's devices when the job names one;
// - the payload holds ONLY { kind, refId }: message text, phones and endpoint URLs never go to a log or queue;
// - a device that answers 404 or 410 is deleted (r14: mark an endpoint dead on 404/410);
// - only https endpoints on public hosts are dialled (SSRF guard, same rules as the API's subscribe route);
// - expo platform is skipped (no Expo sender built here) and one failing device never stops the others.
import type { Pool } from 'pg';
import type { NotifyJob } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';

export interface PushDevice {
  id: string;
  platform: 'web' | 'expo';
  endpoint: string;
  p256dh: string | null;
  auth: string | null;
}

/** Result of one send: 'gone' means the device is dead and must be deleted. */
export type PushSendResult = 'sent' | 'gone' | { error: string };

/** The sender (web-push in main.ts, a fake in tests). */
export type PushSender = (device: PushDevice, payload: { kind: string; refId: string }) => Promise<PushSendResult>;

export interface NotifyDeps {
  pool: Pool;
  send: PushSender;
}

export interface NotifySummary {
  devices: number;
  sent: number;
  gone: number;
  failed: number;
  skipped: number;
}

/**
 * Web-push endpoints are POSTed to by our servers, so refuse hosts that only make sense inside a private
 * network: localhost, bare IP addresses, *.local and *.internal (SSRF guard). Expo tokens are not URLs.
 */
export function endpointAllowed(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^[0-9.]+$/.test(host)) return false;                    // IPv4 literal
  if (host.includes(':')) return false;                        // IPv6 literal
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return false;
  return true;
}

/** Devices for the job's account (and user when given), read as app_user inside withTenant. */
export async function loadDevices(pool: Pool, job: Pick<NotifyJob, 'accountId' | 'userId'>): Promise<PushDevice[]> {
  return withTenant(pool, job.accountId, async db => {
    const r = job.userId
      ? await db.query<PushDevice>(
        'SELECT id, platform, endpoint, p256dh, auth FROM push_devices WHERE user_id = $1 ORDER BY created_at', [job.userId])
      : await db.query<PushDevice>(
        'SELECT id, platform, endpoint, p256dh, auth FROM push_devices ORDER BY created_at');
    return r.rows;
  });
}

/** Sends one notification to every usable device; ids only are kept, nothing is logged. */
export async function handleNotifyJob(job: NotifyJob, deps: NotifyDeps): Promise<NotifySummary> {
  const summary: NotifySummary = { devices: 0, sent: 0, gone: 0, failed: 0, skipped: 0 };
  const devices = await loadDevices(deps.pool, job);
  summary.devices = devices.length;
  const payload = { kind: job.kind, refId: job.refId };

  const dead: string[] = [];
  for (const device of devices) {
    if (device.platform !== 'web' || !endpointAllowed(device.endpoint)) {
      summary.skipped += 1;
      continue;
    }
    let result: PushSendResult;
    try {
      result = await deps.send(device, payload);
    } catch {
      result = { error: 'send_threw' };
    }
    if (result === 'sent') summary.sent += 1;
    else if (result === 'gone') { summary.gone += 1; dead.push(device.id); }
    else summary.failed += 1;
  }

  if (dead.length > 0) {
    await withTenant(deps.pool, job.accountId, db =>
      db.query('DELETE FROM push_devices WHERE id = ANY($1::uuid[])', [dead]));
  }
  return summary;
}
