// Session cookie: a signed JWT in an HttpOnly cookie. JavaScript on the page can never read it.
import type { NextFunction, Request, Response } from 'express';
import { errors as joseErrors } from 'jose';
import { AuthConfigError, signToken, verifyToken } from '../auth/jwt';
import { db, one } from './db';
import { unauthorized } from './errors';

export const SESSION_COOKIE_NAME = '__session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE),
    path: '/',
  };
}

export async function startSession(res: Response, userId: string, sessionVersion = 0): Promise<void> {
  const token = await signToken({ userId, sessionVersion }, { expiresIn: `${SESSION_TTL_SECONDS}s` });
  res.cookie(SESSION_COOKIE_NAME, token, {
    ...sessionCookieOptions(),
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
}

export function endSession(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions());
}

function sessionFailureReason(error: unknown): string {
  if (error instanceof AuthConfigError) return 'jwt_configuration_error';
  if (error instanceof joseErrors.JWTExpired) return 'expired';
  if (error instanceof joseErrors.JWSSignatureVerificationFailed) return 'invalid_signature';
  if (error instanceof joseErrors.JWTClaimValidationFailed) return 'invalid_claims';
  if (error instanceof joseErrors.JWTInvalid) return 'malformed_token';
  return 'verification_failed';
}

function logSessionFailure(req: Request, reason: string): void {
  console.warn('Session authentication rejected.', {
    reason,
    method: req.method,
    endpoint: typeof req.route?.path === 'string' ? req.route.path : 'unknown',
    cookieHeaderPresent: Boolean(req.headers.cookie),
  });
}

// Reads the signed session cookie and sets req.userId. Every private route goes through this.
export async function requireUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE_NAME];
  if (!token) {
    logSessionFailure(req, 'missing_cookie');
    next(unauthorized());
    return;
  }
  let claims;
  try { claims = await verifyToken(token); } catch (error) {
    logSessionFailure(req, sessionFailureReason(error));
    next(unauthorized());
    return;
  }

  const user = await one(db(req), 'SELECT session_version FROM users WHERE id = ?', [claims.userId]);
  if (!user) {
    logSessionFailure(req, 'account_missing');
    next(unauthorized());
    return;
  }
  if (Number(user.session_version ?? 0) !== Number(claims.claims.sessionVersion ?? 0)) {
    logSessionFailure(req, 'session_revoked');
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
