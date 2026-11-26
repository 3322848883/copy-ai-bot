import { startWorker } from './index.js';

startWorker().catch((e) => {
  console.error('[worker] 启动失败:', e);
  process.exit(1);
});
