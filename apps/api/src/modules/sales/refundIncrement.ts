import { Prisma } from '@prisma/client';
import { conflict } from '../../lib/errors.js';

export function validateReturnLines(lines: { saleLineId: string }[]) {
  if (new Set(lines.map(line => line.saleLineId)).size !== lines.length) {
    throw conflict('Return lines must be unique');
  }
}

// Round the cumulative entitlement once, then subtract actual prior payouts.
// The last return settles the remaining cents, including legacy rounding drift.
export function refundIncrement(
  total: Prisma.Decimal, sold: Prisma.Decimal, returned: Prisma.Decimal,
  paid: Prisma.Decimal, quantity: Prisma.Decimal,
) {
  const cumulative = returned.plus(quantity);
  if (!quantity.isFinite() || quantity.lte(0) || quantity.decimalPlaces() > 4 ||
      sold.lte(0) || returned.lt(0) || cumulative.gt(sold)) {
    throw conflict('Invalid return quantity');
  }
  const due = cumulative.eq(sold) ? total : total.mul(cumulative).div(sold);
  const amount = due.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).minus(paid);
  if (paid.lt(0) || amount.lt(0) || amount.decimalPlaces() > 2 || paid.plus(amount).gt(total.toDecimalPlaces(2))) {
    throw conflict('Prior refunds require reconciliation');
  }
  return amount;
}
