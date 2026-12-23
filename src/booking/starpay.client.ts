import { Injectable } from '@nestjs/common';
import axios from 'axios';

/** How long to wait for StarPay to create an order before giving up. */
export const STARPAY_TIMEOUT_MS = 15_000;

/** StarPay's reply to an order; the app reads `data.payment_url` from it. */
export type StarPayCreateOrderResponse = {
  data?: { order_id?: unknown };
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
@Injectable()
export class StarPayClient {
  async createOrder(order: StarPayOrder): Promise<StarPayCreateOrderResponse> {
    const result = await axios.post<StarPayCreateOrderResponse>(
      process.env.STARPAY_PAYMENT_URL!,
      {
        amount: order.amount,
        description: order.description,
        currency: 'ETB',
        customerName: order.customerName,
        customerPhoneNumber: order.customerPhoneNumber,
        items: order.items,
        callbackURL: `${process.env.STARPAY_CALLBACK}/booking/payment-callback`,
        expiredAt: order.expiredAt,
        redirectUrl: order.redirectUrl,
        metadata: { order_reference: order.orderReference },
      },
      {
        headers: {
          'x-api-secret': process.env.STARPAY_API_KEY,
        },
        timeout: STARPAY_TIMEOUT_MS,
      },
    );
    return result.data;
  }
}
