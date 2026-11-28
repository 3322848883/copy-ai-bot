import { test, expect } from "@playwright/test";
import { readState } from "../helpers/state";

const ADMIN_EMAIL = "e2e_docker_admin@t.com";
const ADMIN_PASS = "E2eAdmin!2026";
// 后台管理为独立应用（默认 3001），与用户端 3000 分开部署；后台路由为根路径
const ADMIN_BASE = process.env.E2E_ADMIN_BASE || "http://localhost:3001";

/** 06 后台管理：登录 → 用户列表 → 支付单 → 提现单 → 信号会话搜索。 */
test("06 后台管理核心页面", async ({ page }) => {
  const state = readState();

  // 后台登录
  await page.goto(`${ADMIN_BASE}/login`);
  await page.locator("input.input-mono").first().fill(ADMIN_EMAIL);
  await page.locator('input[type="password"]').fill(ADMIN_PASS);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.waitForURL(new RegExp(`^${ADMIN_BASE}/?$`), { timeout: 15000 });

  // 用户列表：搜 userA 邮箱
  await page.goto(`${ADMIN_BASE}/users`);
  await expect(page.getByText(/用户/).first()).toBeVisible({ timeout: 15000 });
  await page.locator('input[placeholder="邮箱搜索"]').fill(state.userA_email as string);
  await expect(page.getByText(state.userA_email as string).first()).toBeVisible({ timeout: 15000 });

  // 支付单
  await page.goto(`${ADMIN_BASE}/payments`);
  await expect(page.getByText(/支付|订单/).first()).toBeVisible({ timeout: 15000 });

  // 提现单
  await page.goto(`${ADMIN_BASE}/withdrawals`);
  await expect(page.getByText(/提现/).first()).toBeVisible({ timeout: 15000 });

  // 信号会话
  await page.goto(`${ADMIN_BASE}/signal-session`);
  await expect(page.getByText(/信号|会话|登录/).first()).toBeVisible({ timeout: 15000 });
});
