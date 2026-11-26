import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import type { AppConfig } from '@copy-ai/core';

export interface AccessPayload {
  sub: string;
  role: string;
  typ: 'access';
}

export function signAccessToken(cfg: AppConfig, userId: string, role: string): string {
  return jwt.sign({ typ: 'access', role }, cfg.JWT_SECRET, { subject: userId, expiresIn: cfg.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'] });
}

export function verifyAccessToken(req: Request, secret: string): { id: string; role: string } | undefined {
  const token = (req.cookies?.access_token as string | undefined) || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return undefined;
  try {
    const payload = jwt.verify(token, secret) as AccessPayload;
    if (payload.typ !== 'access' || !payload.sub) return undefined;
    return { id: payload.sub, role: payload.role };
  } catch {
    return undefined;
  }
}

export function setAuthCookies(res: Response, cfg: AppConfig, access: string, refresh: string): void {
  const base = { httpOnly: true, sameSite: 'lax' as const, secure: cfg.NODE_ENV === 'production', path: '/' };
  res.cookie('access_token', access, { ...base, maxAge: 2 * 3600 * 1000 });
  res.cookie('refresh_token', refresh, { ...base, maxAge: 7 * 24 * 3600 * 1000 });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie('access_token', { path: '/' });
  res.clearCookie('refresh_token', { path: '/' });
}
