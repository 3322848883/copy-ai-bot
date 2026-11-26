import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { CMS_CONFIG_KEYS, mergeCmsConfigs } from '@copy-ai/core';
import { cmsConfigs } from '@copy-ai/db';
import { adminProcedure, publicProcedure, router } from '../context.js';

/**
 * CMS 运营配置路由（911quant 借鉴 ⑤）：
 * 公告/友链/群入口等运营内容由 DB 下发，运营改配置无需发版；
 * 公开端点匿名可读（前端启动时拉取），管理端点仅 ADMIN 可写。
 */
export const cmsRouter = router({
  /** 公开读取：返回全部配置键（DB 未配置的键回退代码内默认值） */
  get: publicProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select({ key: cmsConfigs.key, valueJson: cmsConfigs.valueJson }).from(cmsConfigs);
    return mergeCmsConfigs(rows);
  }),

  /** 管理端读取：含未配置键的原始值（null=未配置） */
  adminList: adminProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(cmsConfigs);
    const map = new Map(rows.map((r) => [r.key, r]));
    return CMS_CONFIG_KEYS.map((key) => ({
      key,
      valueJson: map.get(key)?.valueJson ?? null,
      updatedAt: map.get(key)?.updatedAt?.toISOString() ?? null,
    }));
  }),

  /** 管理端写入：upsert 单键配置 */
  upsert: adminProcedure
    .input(z.object({
      key: z.enum(CMS_CONFIG_KEYS),
      value: z.record(z.string(), z.unknown()),
    }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.insert(cmsConfigs)
        .values({ key: input.key, valueJson: input.value })
        .onDuplicateKeyUpdate({ set: { valueJson: input.value } });
      return { ok: true };
    }),

  /** 管理端删除：恢复为代码内默认值（幂等） */
  remove: adminProcedure.input(z.object({ key: z.enum(CMS_CONFIG_KEYS) })).mutation(async ({ ctx, input }) => {
    await ctx.db.delete(cmsConfigs).where(eq(cmsConfigs.key, input.key));
    return { ok: true };
  }),
});
