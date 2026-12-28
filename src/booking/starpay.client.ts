import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { Agent } from 'https';
import { rootCertificates } from 'tls';

import { STARPAY_INTERMEDIATE_CA } from './starpay-ca';

/** How long to wait for StarPay to create an order before giving up. */
export const STARPAY_TIMEOUT_MS = 15_000;

/** StarPay's reply to an order; the app reads `data.payment_url` from it. */
export type StarPayCreateOrderResponse = {
  data?: { order_id?: unknown; [key: string]: unknown };
  [key: string]: unknown;
};

export interface StarPayOrderItem {
  productId: string;
  quantity: number;
  item_name: string;
  unit_price: number;
}

/** One booking's order, in our terms. */
export interface StarPayOrder {
  amount: number;
  description: string;
  customerName: string;
  customerPhoneNumber: string;
  items: StarPayOrderItem[];
  expiredAt: Date;
  /** Where StarPay sends the passenger after paying. */
  redirectUrl: string;
  /** Our booking id, so an order can be matched to its booking (F08). */
  orderReference: string;
}

/**
 * The StarPay calls, in one place (F58): the configuration, the request
 * shape and the timeout live here, and tests can replace the client. Errors
 * are thrown to the caller, which decides what a failed order means.
 */
/**
 * TLS for StarPay calls: Node's trusted roots plus the intermediate StarPay's
 * servers leave out (see starpay-ca.ts). Certificates are still verified.
 */
const starPayAgent = new Agent({
  ca: [...rootCertificates, STARPAY_INTERMEDIATE_CA],
});

/**
 * Text StarPay accepts in an order description (its 400 GEN_019, sandbox
 * 2026-12-27): "letters, numbers, spaces and / - & . , ' ( )". "->" reads
 * "to"; any other character becomes a space.
 */
export function starPayDescription(text: string): string {
  return text
    .replace(/\s*->\s*/g, ' to ')
    .replace(/[^\p{L}\p{N} /\-&.,'()]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Item names must not contain < or > (StarPay 400 GEN_019). */
export function starPayItemName(text: string): string {
  return text
    .replace(/\s*->\s*/g, ' to ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * StarPay accepts only the international form (+2519…); numbers are stored
 * as 09… (normalizeEthiopianPhone), which it refuses as "Invalid Phone Number".
 */
export function starPayPhone(phone: string): string {
  const value = phone.trim();
  return /^0[79]\d{8}$/.test(value) ? `+251${value.slice(1)}` : value;
}

// TEMP StarPay debug logging (2026-12-27): remove once the deployed 418 is
// solved. Never logs the API key; name and phone are masked.
const debugLogger = new Logger('StarPayDebug');

function debugMask(value: string): string {
  return value.length <= 4
    ? '***'
    : `${value.slice(0, 2)}***${value.slice(-2)}`;
}

function debugText(value: unknown): string {
  if (value === undefined) return '(none)';
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = '(unserializable)';
  }
  return text.length > 1500 ? `${text.slice(0, 1500)}…(truncated)` : text;
}

function debugHeaders(headers: unknown): string {
  if (!headers || typeof headers !== 'object') return '(none)';
  const entries = Object.entries(headers as Record<string, unknown>).filter(
    ([name]) => !/cookie|authorization|secret|key/i.test(name),
  );
  return debugText(Object.fromEntries(entries));
}

@Injectable()
export class StarPayClient {
  async createOrder(order: StarPayOrder): Promise<StarPayCreateOrderResponse> {
    const url = process.env.STARPAY_PAYMENT_URL!;
    const body = {
      amount: order.amount,
      description: starPayDescription(order.description),
      currency: 'ETB',
      customerName: order.customerName,
      customerPhoneNumber: starPayPhone(order.customerPhoneNumber),
      items: order.items.map((item) => ({
        ...item,
        item_name: starPayItemName(item.item_name),
      })),
      callbackURL: `${process.env.STARPAY_CALLBACK}/booking/payment-callback`,
      expiredAt: order.expiredAt,
      redirectUrl: order.redirectUrl,
      metadata: { order_reference: order.orderReference },
    };

    // TEMP debug: what we send (key only as present/length).
    const apiKey = process.env.STARPAY_API_KEY ?? '';
    debugLogger.log(
      `request url=${debugText(url)} apiKeyPresent=${apiKey.length > 0} apiKeyLength=${apiKey.length} apiKeyQuoted=${/^["']|["']$/.test(apiKey)} nodeEnv=${process.env.NODE_ENV ?? '(unset)'}`,
    );
    debugLogger.log(
      `request body=${debugText({
        ...body,
        customerName: debugMask(body.customerName),
        customerPhoneNumber: debugMask(body.customerPhoneNumber),
        items: body.items.map((item) => ({
          ...item,
          item_name: debugMask(item.item_name),
        })),
      })}`,
    );

    const startedAt = Date.now();
    try {
      const result = await axios.post<StarPayCreateOrderResponse>(url, body, {
        headers: {
          'x-api-secret': process.env.STARPAY_API_KEY,
        },
        timeout: STARPAY_TIMEOUT_MS,
        httpsAgent: starPayAgent,
      });
      // TEMP debug: StarPay's reply.
      debugLogger.log(
        `response status=${result.status} ms=${Date.now() - startedAt} headers=${debugHeaders(result.headers)}`,
      );
      debugLogger.log(`response body=${debugText(result.data)}`);
      return result.data;
    } catch (error) {
      // TEMP debug: everything about the failure except secrets.
      const failure = error as {
        message?: string;
        code?: string;
        response?: { status?: number; headers?: unknown; data?: unknown };
      };
      debugLogger.error(
        `failure ms=${Date.now() - startedAt} message=${debugText(failure?.message)} code=${failure?.code ?? '(none)'} status=${failure?.response?.status ?? '(no response)'}`,
      );
      debugLogger.error(
        `failure headers=${debugHeaders(failure?.response?.headers)}`,
      );
      debugLogger.error(`failure body=${debugText(failure?.response?.data)}`);
      throw error;
    }
  }
}
