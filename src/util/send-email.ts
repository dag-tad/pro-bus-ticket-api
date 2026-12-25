import { Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';

/** How long to wait for the SMTP server before giving up. */
export const EMAIL_TIMEOUT_MS = 10_000;

const logger = new Logger('Email');

let transport: Transporter | null = null;

/** Only the first letter and the domain, for logs. */
function maskEmail(to: string): string {
  const [local, domain] = String(to ?? '').split('@');
  return domain ? `${local.slice(0, 1)}…@${domain}` : '…';
}

/**
 * The SMTP settings: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and
 * MAIL_FROM. Null when any is missing.
 */
function smtpSettings() {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, MAIL_FROM } =
    process.env;
  const port = Number(SMTP_PORT);
  if (
    !SMTP_HOST ||
    !SMTP_USER ||
    !SMTP_PASSWORD ||
    !MAIL_FROM ||
    !Number.isInteger(port) ||
    port <= 0
  ) {
    return null;
  }
  return {
    host: SMTP_HOST,
    port,
    user: SMTP_USER,
    pass: SMTP_PASSWORD,
    from: MAIL_FROM,
  };
}

/** Whether email can be sent at all (all SMTP settings are present). */
export function emailConfigured(): boolean {
  return smtpSettings() !== null;
}

/**
 * Sends one plain-text email. Never throws, like `sendSMS`: returns whether
 * the SMTP server accepted it. Without SMTP settings nothing is sent and false
 * is returned. Failures are logged without the text and with a masked address.
 */
export async function sendEmail(
  to: string,
  subject: string,
  text: string,
): Promise<boolean> {
  const settings = smtpSettings();
  if (!settings) {
    logger.warn(
      `Email to ${maskEmail(to)} not sent: SMTP settings are missing.`,
    );
    return false;
  }
  try {
    transport ??= nodemailer.createTransport({
      host: settings.host,
      port: settings.port,
      secure: settings.port === 465,
      auth: { user: settings.user, pass: settings.pass },
      connectionTimeout: EMAIL_TIMEOUT_MS,
      greetingTimeout: EMAIL_TIMEOUT_MS,
      socketTimeout: EMAIL_TIMEOUT_MS,
    });
    await transport.sendMail({ from: settings.from, to, subject, text });
    return true;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    logger.error(
      `Email to ${maskEmail(to)} failed: ${code ?? (error as Error)?.message ?? 'unknown error'}`,
    );
    return false;
  }
}
