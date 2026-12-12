import { expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { refundIncrement, validateReturnLines } from './refundIncrement.js';

const D = (n: number | string) => new Prisma.Decimal(n);
it.each([
  ['0.02', ['0.01', '0.00', '0.01']],
  ['10.01', ['3.34', '3.33', '3.34']],
  ['10.00', ['3.33', '3.34', '3.33']],
  ['10.02', ['3.34', '3.34', '3.34']],
] as const)('settles %s exactly across partial returns', (total, expected) => {
  let paid = D(0);
  for (let i = 0; i < 3; i++) {
    const amount = refundIncrement(D(total), D(3), D(i), paid, D(1));
    expect(amount.toFixed(2)).toBe(expected[i]);
    paid = paid.plus(amount);
  }
  expect(paid.eq(total)).toBe(true);
});
it('uses actual previous refunds and fractional quantities', () => {
  expect(refundIncrement(D('10.01'), D(3), D(2), D('6.68'), D(1)).toFixed(2)).toBe('3.33');
  expect(refundIncrement(D('10.01'), D('1.5'), D('0.75'), D('5.01'), D('0.75')).toFixed(2)).toBe('5.00');
});
it('rejects invalid quantities, excess payouts and duplicate sale lines', () => {
  for (const qty of [0, -1, 2, 0.00001]) {
    expect(() => refundIncrement(D(1), D(3), D(2), D('0.67'), D(qty))).toThrow();
  }
  expect(() => refundIncrement(D(1), D(3), D(2), D('1.01'), D(1))).toThrow();
  expect(() => validateReturnLines([{saleLineId:'a'}, {saleLineId:'a'}])).toThrow();
  expect(() => validateReturnLines([{saleLineId:'a'}, {saleLineId:'b'}])).not.toThrow();
});
