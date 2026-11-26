import { router } from '../context.js';
import { authRouter } from './auth.js';
import { userRouter } from './user.js';
import { credentialsRouter } from './credentials.js';
import { strategiesRouter } from './strategies.js';
import { botsRouter } from './bots.js';
import { paymentsRouter, subscriptionsRouter } from './payments.js';
import { rewardsRouter } from './rewards.js';
import { withdrawalsRouter } from './withdrawals.js';
import { adminRouter } from './admin.js';
import { cmsRouter } from './cms.js';
import { notificationsRouter } from './notifications.js';

export const appRouter = router({
  auth: authRouter,
  user: userRouter,
  credentials: credentialsRouter,
  strategies: strategiesRouter,
  bots: botsRouter,
  payments: paymentsRouter,
  subscriptions: subscriptionsRouter,
  rewards: rewardsRouter,
  withdrawals: withdrawalsRouter,
  admin: adminRouter,
  cms: cmsRouter,
  notifications: notificationsRouter,
});

export type AppRouter = typeof appRouter;
