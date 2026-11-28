import { test, expect } from "@playwright/test";
import { mkEmail, readMailhogCode } from "../helpers/state";

const PASSWORD = "Test1234!";

/** 注册 → 邮箱验证 → 注册成功 → 风险揭示 → 首次引导（对齐 3 步注册页）。 */
test("01 注册激活 → 登录全流程", async ({ page }) => {
  const email = mkEmail("web");

  await page.goto("/register");
  // 3 步指示器：邮箱 / 验证码 / 完成
  await expect(page.getByText("验证码").first()).toBeVisible({ timeout: 10000 });

  // 第 1 步：邮箱 + 密码 + 确认密码
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').nth(0).fill(PASSWORD);
  await page.locator('input[type="password"]').nth(1).fill(PASSWORD);
  // 服务条款/隐私政策勾选（未勾选时「获取验证码」按钮禁用）
  await page.locator('input[type="checkbox"]').first().check();
  await page.getByRole("button", { name: "获取验证码" }).click();

  // 第 2 步：从 mailhog 读验证码并完成注册
  const code = await readMailhogCode(email);
  await page.locator('input[inputmode="numeric"]').fill(code);
  await page.getByRole("button", { name: "验证并注册" }).click();

  // 第 3 步：注册成功 + 风险揭示 → 首次引导
  await expect(page.getByRole("button", { name: "进入首次引导" })).toBeVisible({ timeout: 15000 });
  await page.locator('input[type="checkbox"]').first().check();
  await page.getByRole("button", { name: "进入首次引导" }).click();
  await expect(page.getByText(/选所|选择交易所/).first()).toBeVisible({ timeout: 15000 });
});
