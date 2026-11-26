import { describe, expect, it } from 'vitest';
import { DEFAULT_CMS_CONFIGS, mergeCmsConfigs } from '../packages/core/src/cms.js';

describe('CMS 配置合并（DB 缺省回退代码默认值）', () => {
  it('空表返回全部默认值', () => {
    const merged = mergeCmsConfigs([]);
    expect(merged.announcements).toEqual({ items: [] });
    expect(merged.friendLinks).toEqual({ items: [] });
    expect(merged.groupEntries).toEqual({ items: [] });
    expect(Object.keys(merged)).toEqual(Object.keys(DEFAULT_CMS_CONFIGS));
  });

  it('DB 值覆盖默认值，未知 key 忽略', () => {
    const merged = mergeCmsConfigs([
      { key: 'announcements', valueJson: { items: [{ id: 'a1', title: '上线公告' }] } },
      { key: 'hackerKey', valueJson: { evil: true } },
    ]);
    expect(merged.announcements).toEqual({ items: [{ id: 'a1', title: '上线公告' }] });
    expect(merged.friendLinks).toEqual({ items: [] });
    expect((merged as unknown as Record<string, unknown>).hackerKey).toBeUndefined();
  });

  it('非对象 valueJson 忽略（回退默认值）', () => {
    const merged = mergeCmsConfigs([{ key: 'groupEntries', valueJson: 'not-an-object' }]);
    expect(merged.groupEntries).toEqual({ items: [] });
  });
});
