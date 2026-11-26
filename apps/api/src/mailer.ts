import nodemailer from 'nodemailer';
import type { AppConfig } from '@copy-ai/core';

let transporter: nodemailer.Transporter | null = null;

export interface Mailer {
  send(to: string, subject: string, html: string): Promise<void>;
}

export function createMailer(cfg: AppConfig): Mailer {
  return {
    async send(to, subject, html) {
      if (!cfg.SMTP_HOST) {
        // 开发环境：验证码打到日志
        const match = html.match(/>(\d{6})</);
        console.log(`[mailer:dev] to=${to} subject=${subject} code=${match?.[1] ?? '(unknown)'}`);
        return;
      }
      if (!transporter) {
        transporter = nodemailer.createTransport({
          host: cfg.SMTP_HOST,
          port: cfg.SMTP_PORT,
          secure: Number(cfg.SMTP_PORT) === 465,
          auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS } : undefined,
        });
      }
      await transporter.sendMail({ from: cfg.MAIL_FROM, to, subject, html });
    },
  };
}
