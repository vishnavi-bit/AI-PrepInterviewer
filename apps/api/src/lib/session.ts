// Session cookie: a signed JWT in an HttpOnly cookie. JavaScript on the page can never read it.
import type { NextFunction, Request, Response } from 'express';
import { signToken, verifyToken } from '../auth/jwt';
import { db, one } from './db';
import { unauthorized } from './errors';

export const SESSION_COOKIE = 'pp_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export async function startSession(res: Response, userId: string, sessionVersion = 0): Promise<void> {
  const token = await signToken({ userId, sessionVersion }, { expiresIn: `${SESSION_TTL_SECONDS}s` });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE),
    maxAge: SESSION_TTL_SECONDS * 1000,
    path: '/',
  });
}

export function endSession(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax' });
}

// Reads the signed session cookie and sets req.userId. Every private route goes through this.
export async function requireUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
  if (!token) {
    next(unauthorized());
    return;
  }
  let claims;
  try {
    claims = await verifyToken(token);
  } catch {
    next(unauthorized());
    return;
  }

  const user = await one(db(req), 'SELECT session_version FROM users WHERE id = ?', [claims.userId]);
  if (!user || Number(user.session_version ?? 0) !== Number(claims.claims.sessionVersion ?? 0)) {
    next(unauthorized());
    return;
  }
  (req as Request & { userId: string }).userId = claims.userId;
  next();
}

export function userIdOf(req: Request): string {
  const id = (req as Request & { userId?: string }).userId;
  if (!id) throw unauthorized();
  return id;
}
