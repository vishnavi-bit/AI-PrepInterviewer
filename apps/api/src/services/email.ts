// Transactional email: welcome, password reset and password-changed messages.
// SMTP uses Firebase parameters when configured there, or environment variables for local development.
import nodemailer, { type Transporter } from 'nodemailer';

export interface OutgoingMail { to: string; subject: string; text: string; html: string }
interface SmtpSettings { host: string; port: string; from: string }

export class MailNotConfiguredError extends Error {}

let transporter: Transporter | undefined;
let captured: OutgoingMail[] = [];
let firebaseSmtpSettings: SmtpSettings | undefined;
const PRODUCTION_FRONTEND_URL = 'https://ai-interview-now.web.app';

export function configureSmtpSettings(settings: SmtpSettings | undefined): void {
  firebaseSmtpSettings = settings;
  transporter = undefined;
}

function smtpHost(): string | undefined {
  return (firebaseSmtpSettings?.host ?? process.env.SMTP_HOST)?.trim();
}

function smtpPortSetting(): string | undefined {
  return (firebaseSmtpSettings?.port ?? process.env.SMTP_PORT)?.trim();
}

function smtpFrom(): string | undefined {
  return (firebaseSmtpSettings?.from ?? process.env.MAIL_FROM)?.trim();
}

function usingTestMemoryTransport(): boolean {
  return process.env.NODE_ENV !== 'production'
    && Boolean(process.env.JEST_WORKER_ID)
    && process.env.MAIL_TRANSPORT === 'memory';
}

function smtpCredentialsAreComplete(): boolean {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  return Boolean(user) === Boolean(pass);
}

function smtpPort(): number {
  const raw = smtpPortSetting();
  const port = raw ? Number(raw) : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailNotConfiguredError('SMTP_PORT must be a valid port number.');
  }
  return port;
}

export function mailConfigurationIssues(): string[] {
  if (usingTestMemoryTransport()) return [];

  const issues: string[] = [];
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  const rawPort = smtpPortSetting();
  const port = rawPort ? Number(rawPort) : 587;

  if (!smtpHost()) issues.push('SMTP_HOST');
  if (!smtpFrom()) issues.push('MAIL_FROM');
  if (Boolean(user) !== Boolean(pass) || (process.env.NODE_ENV === 'production' && !user)) {
    issues.push('SMTP_USER and SMTP_PASS');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) issues.push('SMTP_PORT');
  try {
    frontendUrl('/login');
  } catch {
    issues.push('FRONTEND_URL');
  }
  return issues;
}

export function mailConfigured(): boolean {
  return mailConfigurationIssues().length === 0;
}

export function passwordResetTokenTtlMinutes(): number {
  const raw = process.env.PASSWORD_RESET_TOKEN_TTL_MINUTES?.trim();
  const minutes = raw ? Number(raw) : 60;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    throw new Error('PASSWORD_RESET_TOKEN_TTL_MINUTES must be an integer between 1 and 10080.');
  }
  return minutes;
}

export function warnIfMailUnavailable(): void {
  const issues = mailConfigurationIssues();
  if (process.env.NODE_ENV === 'production' && issues.length) {
    console.warn('Email delivery is not configured. Missing or invalid settings:', issues);
  }
}

function isDeployedRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);
}

function firebaseHostingOrigin(): string | undefined {
  if (!isDeployedRuntime()) return undefined;
  const projectId = process.env.GCLOUD_PROJECT?.trim();
  return projectId ? `https://${projectId}.web.app` : PRODUCTION_FRONTEND_URL;
}

function getTransporter(): Transporter {
  if (!transporter) {
    const host = smtpHost();
    const from = smtpFrom();
    const user = process.env.SMTP_USER?.trim();
    const pass = process.env.SMTP_PASS;
    if (!host || !from) {
      throw new MailNotConfiguredError('Email is not configured: set SMTP_HOST and MAIL_FROM on the API server.');
    }
    if (Boolean(user) !== Boolean(pass)) {
      throw new MailNotConfiguredError('Email credentials are incomplete: set both SMTP_USER and SMTP_PASS, or leave both empty for an unauthenticated relay.');
    }
    const port = smtpPort();
    transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      tls: { minVersion: 'TLSv1.2' },
      auth: user ? { user, pass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
}

export async function sendMail(message: OutgoingMail): Promise<void> {
  if (usingTestMemoryTransport()) {
    captured.push(message);
    return;
  }
  if (!mailConfigured()) {
    const issues = mailConfigurationIssues();
    throw new MailNotConfiguredError(`Email configuration is incomplete. Missing or invalid settings: ${issues.join(', ') || 'SMTP configuration'}.`);
  }
  const t = getTransporter();
  await t.sendMail({ from: smtpFrom(), to: message.to, subject: message.subject, text: message.text, html: message.html });
}

// Test helpers.
export function sentMail(): OutgoingMail[] {
  return captured;
}
export function resetSentMail(): void {
  captured = [];
}

function frontendUrl(path: string): string {
  const configuredBase = process.env.FRONTEND_URL?.trim() || firebaseHostingOrigin();
  if (!configuredBase) throw new MailNotConfiguredError('Email links are not configured: set FRONTEND_URL to the web app URL.');
  let url: URL;
  try {
    url = new URL(configuredBase);
  } catch {
    throw new MailNotConfiguredError('FRONTEND_URL must be a valid public web app URL.');
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (localHost && isDeployedRuntime()) {
    const origin = firebaseHostingOrigin();
    if (!origin) throw new MailNotConfiguredError('FRONTEND_URL must be the public HTTPS web app URL in production.');
    url = new URL(origin);
  }
  if ((isDeployedRuntime() && url.protocol !== 'https:') || (!localHost && url.protocol !== 'https:')) {
    throw new MailNotConfiguredError('FRONTEND_URL must use HTTPS outside local development.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new MailNotConfiguredError('FRONTEND_URL must not contain credentials, a query, or a fragment.');
  }
  const basePath = url.pathname.replace(/\/$/, '');
  url.pathname = `${basePath}${path}`;
  return url.toString();
}

export function resetPasswordLink(token: string): string {
  const url = new URL(frontendUrl('/reset-password'));
  url.searchParams.set('token', token);
  return url.toString();
}

const APP_NAME = 'AI PrepInterviewer';

function layout(title: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;background:#070B1F;font-family:Arial,Helvetica,sans-serif;color:#EEF2FF;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px;background:#070B1F;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#0E1433;border:1px solid #2A3570;border-radius:20px;padding:36px;">
        <tr><td style="font-size:13px;letter-spacing:0.14em;text-transform:uppercase;color:#22D3EE;">${APP_NAME}</td></tr>
        <tr><td style="padding:14px 0 8px;font-size:24px;font-weight:bold;color:#FFFFFF;">${title}</td></tr>
        <tr><td style="font-size:15px;line-height:1.7;color:#C7CEEA;">${body}</td></tr>
        <tr><td style="padding-top:28px;font-size:12px;line-height:1.6;color:#8790B8;border-top:1px solid #2A3570;">You are receiving this because of activity on your ${APP_NAME} account. AI scores are practice estimates and do not guarantee hiring outcomes.</td></tr>
      </table>
    </td></tr>
  </table></body></html>`;
}

export function welcomeMessage(to: string, name: string): OutgoingMail {
  const loginUrl = frontendUrl('/login');
  const text = `Hi ${name},\n\nThank you for registering! Welcome to ${APP_NAME}. Your account has been created successfully.\n\nPractise for your next interview with resume-based questions, realistic mock interviews, and feedback to help you improve your answers.\n\nLog in: ${loginUrl}\n\n- The ${APP_NAME} team`;
  return {
    to,
    subject: `Welcome to ${APP_NAME}!`,
    text,
    html: layout(`Welcome to ${APP_NAME}, ${escapeHtml(name)}!`, `<p style="margin:0 0 14px;">Thank you for registering! Your ${APP_NAME} account has been created successfully.</p><p style="margin:0 0 20px;">Practise for your next interview with resume-based questions, realistic mock interviews, and feedback to help you improve your answers.</p><p style="margin:0;"><a href="${escapeHtml(loginUrl)}" style="display:inline-block;padding:13px 24px;border-radius:999px;background:linear-gradient(120deg,#22D3EE,#8B5CF6,#EC4899);color:#FFFFFF;text-decoration:none;font-weight:bold;">Log in to your account</a></p>`),
  };
}

export function resetMessage(to: string, name: string, link: string, minutes: number): OutgoingMail {
  const text = `Hi ${name},\n\nWe received a request to reset your ${APP_NAME} password. Open this link to choose a new password. It works once and expires in ${minutes} minutes:\n\n${link}\n\nIf you did not ask for this, you can ignore this email. Your password will not change.`;
  return {
    to,
    subject: `Reset your ${APP_NAME} password`,
    text,
    html: layout('Reset your password', `<p style="margin:0 0 14px;">Hi ${escapeHtml(name)}, we received a request to reset your password.</p><p style="margin:0 0 22px;"><a href="${link}" style="display:inline-block;padding:13px 24px;border-radius:999px;background:linear-gradient(120deg,#22D3EE,#8B5CF6,#EC4899);color:#FFFFFF;text-decoration:none;font-weight:bold;">Choose a new password</a></p><p style="margin:0 0 10px;font-size:13px;color:#8790B8;">This link works once and expires in ${minutes} minutes. If you did not ask for this, ignore this email.</p><p style="margin:0;font-size:12px;word-break:break-all;color:#8790B8;">${link}</p>`),
  };
}

export function passwordChangedMessage(to: string, name: string): OutgoingMail {
  const text = `Hi ${name},\n\nThe password for your ${APP_NAME} account was just changed. If this was you, no action is needed. If it was not, reset your password right away and contact us.`;
  return {
    to,
    subject: `Your ${APP_NAME} password was changed`,
    text,
    html: layout('Your password was changed', `<p style="margin:0 0 14px;">Hi ${escapeHtml(name)}, the password for your account was just changed.</p><p style="margin:0;">If this was you, no action is needed. If it was not, reset your password right away.</p>`),
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}
