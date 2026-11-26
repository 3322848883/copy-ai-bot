import type { CmsConfigKey } from './enums.js';
import { CMS_CONFIG_KEYS } from './enums.js';

/**
 * CMS 化运营配置（911quant 借鉴 ⑤）：
 * 公告/友链/群入口等运营内容不再硬编码，由 DB cms_configs 表下发；
 * DB 未配置时回退到代码内默认值。
 */
export type CmsConfigValue = Record<string, unknown>;

export const DEFAULT_CMS_CONFIGS: Record<CmsConfigKey, CmsConfigValue> = {
  announcements: { items: [] },
  friendLinks: { items: [] },
  groupEntries: { items: [] },
  /** 运营通知渠道：留空即不推送对应渠道 */
  notifyOperator: {
    feishu: { webhook: '', secret: '' },
    wecom: { webhook: '' },
    telegram: { botToken: '', chatId: '' },
    email: { to: [] },
  },
};

export function isCmsConfigKey(key: string): key is CmsConfigKey {
  return (CMS_CONFIG_KEYS as readonly string[]).includes(key);
}

/**
 * DB 行（key/valueJson）合并默认值；未知 key 忽略。
 * @param rows 形如 [{key, valueJson}] 的 DB 查询结果
 */
export function mergeCmsConfigs(
  rows: { key: string; valueJson: unknown }[],
): Record<CmsConfigKey, CmsConfigValue> {
  const out: Record<CmsConfigKey, CmsConfigValue> = { ...DEFAULT_CMS_CONFIGS };
  for (const row of rows) {
    if (isCmsConfigKey(row.key) && row.valueJson != null && typeof row.valueJson === 'object') {
      out[row.key] = row.valueJson as CmsConfigValue;
    }
  }
  return out;
}
