/**
 * Customer cancellation policy. The order endpoints enforce it and the order responses carry
 * its result, so the app shows customers exactly the rule the API applies.
 *
 * - Waiting for card payment: cancel at any time. Nothing has been charged.
 * - Waiting for the restaurant to accept: cancel at any time, free. A card payment is refunded in full.
 * - Accepted, being prepared, or ready, with no rider yet: ask the restaurant to cancel. If it
 *   agrees, the order is cancelled and a card payment is refunded in full. One request per
 *   order; a request can be withdrawn while the restaurant has not answered.
 * - With the rider, delivered, or cancelled: cannot be cancelled. Support can help.
 *
 * There is never a cancellation fee.
 */

export const cancellationRequestStatuses = ['PENDING', 'APPROVED', 'DECLINED', 'WITHDRAWN'] as const;
export type CancellationRequestStatus = (typeof cancellationRequestStatuses)[number];

/** What the customer can do about cancelling right now. */
export type CustomerCancellationAction = 'CANCEL' | 'REQUEST' | 'WITHDRAW_REQUEST';

/** What happens to the money if the order is cancelled through the available action. */
export type CancellationRefund = 'NOT_CHARGED' | 'FULL_REFUND' | 'NOTHING_TO_REFUND';

export type CancellationPolicyOrder = {
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  totalCents: number | string;
  riderUserId?: string | null;
  cancellationRequestStatus?: string | null;
};

export type CustomerCancellation = {
  action: CustomerCancellationAction | null;
  refund: CancellationRefund | null;
  message: string;
};

/** Statuses after the restaurant accepted the order and before a rider collects it. */
export const acceptedKitchenStatuses = ['CONFIRMED', 'PREPARING', 'READY'] as const;

function isAcceptedByKitchen(order: CancellationPolicyOrder) {
  return (acceptedKitchenStatuses as readonly string[]).includes(order.status) && !order.riderUserId;
}

function refundFor(order: CancellationPolicyOrder): CancellationRefund {
  if (order.paymentMethod === 'STRIPE' && order.paymentStatus === 'UNPAID') return 'NOT_CHARGED';
  const holdsCardPayment =
    order.paymentMethod === 'STRIPE' &&
    (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIALLY_REFUNDED') &&
    Number(order.totalCents) > 0;
  return holdsCardPayment ? 'FULL_REFUND' : 'NOTHING_TO_REFUND';
}

export function customerCancellationFor(order: CancellationPolicyOrder): CustomerCancellation {
  const refund = refundFor(order);
  const refundClause = refund === 'FULL_REFUND' ? 'your card payment is refunded in full' : 'you pay nothing';

  if (order.status === 'CANCELLED') return { action: null, refund: null, message: 'This order was cancelled.' };
  if (order.status === 'DELIVERED') {
    return {
      action: null,
      refund: null,
      message: 'Delivered orders cannot be cancelled. Contact support if something was wrong with your order.',
    };
  }
  if (order.status === 'PICKED_UP' || order.riderUserId) {
    return {
      action: null,
      refund: null,
      message: 'Your rider has the order, so it can no longer be cancelled. Contact support if something is wrong.',
    };
  }
  if (order.status === 'PENDING') {
    if (refund === 'NOT_CHARGED') {
      return {
        action: 'CANCEL',
        refund,
        message: 'You have not been charged. You can cancel at any time before you pay.',
      };
    }
    return {
      action: 'CANCEL',
      refund,
      message:
        refund === 'FULL_REFUND'
          ? 'Free cancellation until the restaurant accepts your order. Your card payment is refunded in full.'
          : 'Free cancellation until the restaurant accepts your order.',
    };
  }
  if (isAcceptedByKitchen(order)) {
    switch (order.cancellationRequestStatus) {
      case 'PENDING':
        return {
          action: 'WITHDRAW_REQUEST',
          refund,
          message: `The restaurant is deciding. If it agrees, ${refundClause}.`,
        };
      case 'DECLINED':
        return {
          action: null,
          refund: null,
          message:
            'Your cancellation request was declined, so the order is going ahead. Contact support if there is a problem.',
        };
      default:
        return {
          action: 'REQUEST',
          refund,
          message: `The restaurant has accepted your order, so it can only be cancelled if the restaurant agrees. If it does, ${refundClause}.`,
        };
    }
  }
  return { action: null, refund: null, message: 'This order can no longer be cancelled.' };
}

/** Why the customer cannot take `attempted` on this order, or undefined when they can. */
export function customerCancellationError(order: CancellationPolicyOrder, attempted: CustomerCancellationAction) {
  const allowed = customerCancellationFor(order);
  if (allowed.action === attempted) return undefined;
  if (attempted === 'CANCEL' && allowed.action === 'REQUEST') {
    return 'The restaurant has already accepted this order, so it cannot be cancelled straight away. Ask the restaurant to cancel it instead.';
  }
  if (attempted === 'REQUEST' && allowed.action === 'CANCEL') {
    return 'The restaurant has not accepted this order yet, so you can cancel it straight away.';
  }
  if (allowed.action === 'WITHDRAW_REQUEST') {
    return 'You already asked the restaurant to cancel this order. It will answer shortly.';
  }
  if (attempted === 'WITHDRAW_REQUEST') return 'There is no open cancellation request for this order.';
  return allowed.message;
}

/** True when the restaurant can approve or decline the customer's cancellation request. */
export function hasOpenCancellationRequest(order: CancellationPolicyOrder) {
  return isAcceptedByKitchen(order) && order.cancellationRequestStatus === 'PENDING';
}
