import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/schema.ts',
  out: './migrations',
  dialect: 'mysql',
  dbCredentials: {
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? 'copyai',
    password: process.env.DB_PASSWORD ?? 'copyai_pass',
    database: process.env.DB_NAME ?? 'copy_ai',
  },
});
