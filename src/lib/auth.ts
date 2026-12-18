import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const SESSION_COOKIE_NAME = 'competitor_ops_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export class AdminAuth {
  private readonly enabled: boolean;
  private readonly passwordDigest?: Buffer;
  private readonly signingKey?: Buffer;

  constructor(adminPassword?: string) {
    const trimmed = adminPassword?.trim() ?? '';
    this.enabled = trimmed.length > 0;
    if (this.enabled) {
      this.passwordDigest = createHash('sha256').update(trimmed, 'utf8').digest();
      this.signingKey = createHmac('sha256', 'competitor-ops-session-key-v1').update(trimmed, 'utf8').digest();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  verifyPassword(candidate: string): boolean {
    if (!this.enabled || !this.passwordDigest) {
      return true;
    }
    const candidateDigest = createHash('sha256').update(candidate, 'utf8').digest();
    return timingSafeEqual(this.passwordDigest, candidateDigest);
  }

  createSessionToken(nowMs: number = Date.now()): string {
    if (!this.signingKey) {
      return '';
    }
    const exp = nowMs + SESSION_TTL_MS;
    const nonce = randomBytes(12).toString('hex');
    const payload = `${exp}.${nonce}`;
    const sig = createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifySessionToken(token: string | undefined, nowMs: number = Date.now()): boolean {
    if (!this.enabled) {
      return true;
    }
    if (!token || !this.signingKey) {
      return false;
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return false;
    }
    const [expRaw, nonce, sig] = parts;
    if (!/^\d+$/u.test(expRaw) || !/^[a-f0-9]{24}$/u.test(nonce) || !sig) {
      return false;
    }
    const exp = Number(expRaw);
    if (!Number.isSafeInteger(exp) || exp <= nowMs) {
      return false;
    }
    const payload = `${expRaw}.${nonce}`;
    const expectedSig = createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  readCookie(req: Request): string | undefined {
    const raw = req.headers.cookie;
    if (!raw) return undefined;
    for (const pair of raw.split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const key = pair.slice(0, idx).trim();
      if (key === SESSION_COOKIE_NAME) {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      }
    }
    return undefined;
  }

  isAuthenticated(req: Request): boolean {
    if (!this.enabled) return true;
    return this.verifySessionToken(this.readCookie(req));
  }

  requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (this.isAuthenticated(req)) {
      next();
      return;
    }
    res.status(401).json({ error: '未登录或会话已过期，请先输入管理口令' });
  };
}
