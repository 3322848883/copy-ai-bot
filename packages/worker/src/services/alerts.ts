import { sql } from 'drizzle-orm';
import type { DB } from '@copy-ai/db';
import { alerts } from '@copy-ai/db';
import { uuid } from '@copy-ai/core';

export type AlertType = 'PAY_TIMEOUT' | 'PAY_VERIFY_FAILED' | 'PROFILE_SYNC_FAILED' | 'COLLECTOR_DOWN' | 'WITHDRAW_VERIFY_FAILED' | 'ENGINE_ERROR';

export type AlertNotifier = (input: { type: string; level: string; message: string; target?: string }) => Promise<void>;

/** 由 worker 启动时注入；未注入时告警只入库不推送 */
let alertNotifier: AlertNotifier | null = null;

export function setAlertNotifier(fn: AlertNotifier): void {
  alertNotifier = fn;
}

/** 写告警（同类型+target 当天去重） */
export async function createAlert(
  db: DB, type: AlertType, message: string, target?: string, level: 'INFO' | 'WARN' | 'ERROR' = 'WARN',
): Promise<void> {
  try {
    await db.insert(alerts).values({
      id: uuid(), type, level, message: message.slice(0, 300), target: target?.slice(0, 128) ?? null, resolved: false,
    });
  } catch {
    // 幂等忽略
  }
  if (alertNotifier) {
    void alertNotifier({ type, level, message, target }).catch(() => undefined);
  }
}

export async function hasUnresolvedAlert(db: DB, type: string, target: string): Promise<boolean> {
  const rows = await db.select({ id: alerts.id }).from(alerts)
    .where(sql`type = ${type} AND target = ${target} AND resolved = 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)`)
    .limit(1);
  return rows.length > 0;
}
