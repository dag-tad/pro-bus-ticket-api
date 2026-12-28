import { Injectable } from '@nestjs/common';
import axios from 'axios';

/**
 * Chapa v2 (https://docs.chapa.global/docs/v2): hosted checkout and payment
 * verification. Test and live share this address; the key decides the mode.
 */
export const CHAPA_API_URL = 'https://api.chapa.global/v2/payments';

/** How long to wait for Chapa before giving up. */
export const CHAPA_TIMEOUT_MS = 15_000;

/**
 * The Chapa private key (CHAPA_TEST_PRIV_… or CHAPA_LIVE_PRIV_…, never the
 * public key), from the CHAPA_API_KEY setting. Empty when not set.
 */
export function chapaSecretKey(): string {
  return (process.env.CHAPA_API_KEY ?? '').trim();
}

/** One booking's hosted payment, in our terms. */
export interface ChapaPaymentRequest {
  /** Whole amount in ETB; sent to Chapa in cents. */
  amountCents: number;
  /** Our booking reference (BT-XXXXXXXX): Chapa allows at most 20 characters. */
  merchantReference: string;
  customerName: string;
  customerPhoneNumber: string;
  title: string;
  description: string;
  /** Where Chapa sends the passenger after paying. */
  returnUrl: string;
  /** Our booking id: the idempotency key and metadata. */
  bookingId: string;
}

/** Chapa's reply to a hosted payment, as this app reads it. */
export interface ChapaHostedPayment {
  checkoutUrl: string;
  /** Chapa's payment reference: the last segment of checkout_url. */
  reference: string;
  expiresAt: string | null;
}

/** The status values Chapa's verify API answers with (data.status). */
export type ChapaPaymentStatus =
  | 'SUCCESS'
  | 'PENDING'
  | 'FAILED'
  | 'CANCELLED'
  | 'INCOMPLETE'
  | 'BLOCKED'
  | 'AUTH_NEEDED';

/** Chapa's verify answer, as this app reads it. */
export interface ChapaVerification {
  status: string;
  /**
   * In cents. Includes Chapa's service fee when the customer pays it
   * (test mode, 2026-12-28: 251125 for a 245000 order with a 6125 fee).
   */
  amount: number | null;
  /** Chapa's fee in cents (service_fee). */
  serviceFee: number | null;
  currency: string | null;
  merchantReference: string | null;
  chapaReference: string | null;
  paymentMethod: string | null;
}

/** Ethiopian numbers in the international form Chapa documents (+2519…). */
export function chapaPhone(phone: string): string {
  const value = phone.trim();
  if (/^0[79]\d{8}$/.test(value)) return `+251${value.slice(1)}`;
  if (/^251[79]\d{8}$/.test(value)) return `+${value}`;
  return value;
}

/** First name and the rest, as Chapa's customer object wants them. */
export function chapaNames(fullName: string): {
  first_name: string;
  last_name: string;
} {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  return { first_name: first, last_name: parts.slice(1).join(' ') || first };
}

/** Chapa's payment reference: the last path segment of the checkout URL. */
export function chapaReferenceFrom(checkoutUrl: string): string | null {
  try {
    const url = new URL(checkoutUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const segment = url.pathname.split('/').filter(Boolean).pop();
    return segment ? decodeURIComponent(segment) : null;
  } catch {
    return null;
  }
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const number = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/**
 * Chapa's own reason for a failed call ("CODE: message"), never the request.
 * Empty when the reply is not Chapa's JSON error.
 */
export function chapaErrorDetail(error: unknown): string {
  const data = (error as { response?: { data?: unknown } })?.response?.data;
  if (!data || typeof data !== 'object') return '';
  const body = data as { message?: unknown; error?: { code?: unknown } };
  const code = text(body.error?.code);
  const message = text(body.message);
  return code || message ? ` (${code ?? ''}: ${message ?? ''})` : '';
}

/**
 * The Chapa calls, in one place: tests replace the client. Errors are thrown
 * to the caller, which decides what a failed call means.
 */
@Injectable()
export class ChapaClient {
  private headers() {
    return {
      Authorization: `Bearer ${chapaSecretKey()}`,
      'Content-Type': 'application/json',
    };
  }

  async createHostedPayment(
    payment: ChapaPaymentRequest,
  ): Promise<ChapaHostedPayment> {
    const result = await axios.post<{
      data?: { checkout_url?: unknown; expires_at?: unknown };
    }>(
      `${CHAPA_API_URL}/hosted`,
      {
        amount: payment.amountCents,
        currency: 'ETB',
        merchant_reference: payment.merchantReference,
        customer: {
          ...chapaNames(payment.customerName),
          phone_number: chapaPhone(payment.customerPhoneNumber),
        },
        return_url: payment.returnUrl,
        meta: { booking_id: payment.bookingId },
        customization: {
          title: payment.title,
          description: payment.description,
        },
      },
      {
        // One payment per booking: a retried call replays Chapa's first answer.
        headers: { ...this.headers(), 'Idempotency-Key': payment.bookingId },
        timeout: CHAPA_TIMEOUT_MS,
      },
    );

    const checkoutUrl = text(result.data?.data?.checkout_url);
    const reference = checkoutUrl ? chapaReferenceFrom(checkoutUrl) : null;
    if (!checkoutUrl || !reference) {
      throw new Error('Chapa returned no checkout_url');
    }
    return {
      checkoutUrl,
      reference,
      expiresAt: text(result.data?.data?.expires_at),
    };
  }

  /**
   * What Chapa says about a payment, by its reference or our merchant
   * reference. The only proof of payment this app accepts from Chapa.
   */
  async verifyPayment(reference: string): Promise<ChapaVerification> {
    const result = await axios.get<{ data?: Record<string, unknown> }>(
      `${CHAPA_API_URL}/${encodeURIComponent(reference)}/verify`,
      { headers: this.headers(), timeout: CHAPA_TIMEOUT_MS },
    );
    const data = result.data?.data ?? {};
    return {
      status: (text(data.status) ?? '').toUpperCase(),
      amount: number(data.amount),
      serviceFee: number(data.service_fee),
      currency: text(data.currency),
      merchantReference: text(data.merchant_reference),
      chapaReference: text(data.chapa_reference),
      paymentMethod: text(data.payment_method),
    };
  }
}
