/**
 * Checks the money rules behind "Edit order". Touches no database.
 *   npm run test-order-edit
 */
import assert from 'node:assert/strict';
import {
  buildOrderPayload,
  editWarnings,
  hasHalfPaidFlyer,
  keepPaidOut,
  keepSavedFlyerSide,
  kgByFlyer,
  moveCustomerRollup,
  orderToFormShape,
  payoutKey,
  type OrderEditInput,
} from '../src/features/orders/orderEdit';
import type { FlyerAssignment, Order, OrderItem } from '../src/types';

const paidAt = { seconds: 1, nanoseconds: 0 } as never;
const kg = (categoryId: string, weightKg: number, ratePerKg: number, extra: Partial<OrderItem> = {}): OrderItem => ({
  description: categoryId, categoryId, categoryName: categoryId, weightKg, ratePerKg,
  subtotal: weightKg * ratePerKg, ...extra,
});
const pcs = (n: number, rate: number, extra: Partial<OrderItem> = {}): OrderItem => ({
  description: 'phone', categoryId: 'phone', categoryName: 'phone', pricingMode: 'per_piece', weightKg: 0,
  ratePerKg: 0, pieceCount: n, ratePerPiece: rate, subtotal: n * rate, ...extra,
});
const asg = (flyerId: string, extra: Partial<FlyerAssignment>): FlyerAssignment => ({
  flyerId, flyerName: flyerId, weightKg: 0, payoutAmount: 0, ...extra,
});
function order(items: OrderItem[], flyerAssignments: FlyerAssignment[], extra: Partial<Order> = {}): Order {
  const totalAmount = items.reduce((s, i) => s + i.subtotal, 0);
  const totalPayout = flyerAssignments.reduce((s, a) => s + a.payoutAmount, 0);
  return {
    id: 'o', orderNumber: '1', trackingSlug: 'slug', customerId: 'c', customerName: 'C', customerPhone: '1',
    items, totalAmount, totalWeightKg: items.reduce((s, i) => s + i.weightKg, 0), flyerAssignments, totalPayout,
    profit: totalAmount - totalPayout, status: 'pending', statusHistory: [], photos: [],
    paymentInstructions: { enabledMethodIds: [] }, createdAt: paidAt, updatedAt: paidAt, ...extra,
  } as Order;
}
const rebuild = (o: Order, change?: (f: ReturnType<typeof orderToFormShape>) => void) => {
  const form = orderToFormShape(o);
  change?.(form);
  return buildOrderPayload({
    ...form, customerId: o.customerId, customerName: o.customerName, customerPhone: o.customerPhone,
    enabledMethodIds: [], notes: '',
  }) as OrderEditInput;
};
const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 0.011, `${what}: ${a} vs ${b}`);
let n = 0;
const test = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

const flat = order([kg('shoes', 6, 400), kg('clothes', 4, 300)], [asg('A', { weightKg: 10, payoutRatePerKg: 200, payoutAmount: 2000 })]);
const flatPartial = order([kg('shoes', 6, 400), kg('clothes', 4, 300)], [
  asg('A', { weightKg: 5, payoutRatePerKg: 200, payoutAmount: 1000 }),
  asg('B', { weightKg: 3, payoutRatePerKg: 250, payoutAmount: 750 }),
]);
const sameFlyerTwice = order([kg('shoes', 6, 400), kg('clothes', 4, 300)], [
  asg('A', { weightKg: 6, payoutRatePerKg: 350, payoutAmount: 2100 }),
  asg('A', { weightKg: 4, payoutRatePerKg: 200, payoutAmount: 800 }),
]);
const byCategory = order([kg('shoes', 6, 400), pcs(2, 900, { flyerRatePerPiece: 500 })], [
  asg('A', { weightKg: 6, categoryRates: [{ categoryId: 'shoes', ratePerKg: 350 }], payoutAmount: 3100 }),
]);
const split = order(
  [
    kg('shoes', 21, 400, { flyerSplits: [{ flyerId: 'A', weightKg: 12 }, { flyerId: 'B', weightKg: 8 }] }),
    pcs(3, 900, { flyerSplits: [{ flyerId: 'A', pieceCount: 1, ratePerPiece: 500 }, { flyerId: 'B', pieceCount: 2, ratePerPiece: 450 }] }),
  ],
  [
    asg('A', { weightKg: 21, flyerWeightKg: 12, categoryRates: [{ categoryId: 'shoes', ratePerKg: 300 }], payoutAmount: 4100, paidOutAt: paidAt }),
    asg('B', { weightKg: 21, flyerWeightKg: 8, categoryRates: [{ categoryId: 'shoes', ratePerKg: 310 }], payoutAmount: 3380 }),
  ],
);
const all = { flat, flatPartial, sameFlyerTwice, byCategory, split };

for (const [name, o] of Object.entries(all)) {
  test(`${name}: recalculating an unchanged order gives the saved payout and kg`, () => {
    const next = rebuild(o);
    close(next.totalPayout, o.totalPayout, 'payout');
    close(next.totalAmount, o.totalAmount, 'amount');
    for (const [id, v] of kgByFlyer(o.flyerAssignments)) close(kgByFlyer(next.flyerAssignments).get(id) ?? 0, v, `kg ${id}`);
  });
  test(`${name}: a text or customer-price edit keeps the flyer side exactly`, () => {
    const form = orderToFormShape(o);
    const key = payoutKey(form);
    form.items[0].description = 'renamed';
    form.items[0].subtotal += 50;
    assert.equal(payoutKey(form), key);
    const next = keepSavedFlyerSide(rebuild(o, (f) => { f.items[0].description = 'renamed'; f.items[0].subtotal += 50; }), o);
    assert.deepEqual(next.flyerAssignments, o.flyerAssignments);
    assert.equal(next.totalPayout, o.totalPayout);
    close(next.profit, o.profit + 50, 'profit');
    next.items.forEach((it, i) => assert.deepEqual(it.flyerSplits, o.items[i].flyerSplits));
  });
}

test('weight change is noticed and moves pay and kg', () => {
  const next = rebuild(byCategory, (f) => { f.items[0].weightKg = 8; f.items[0].subtotal = 3200; });
  close(next.totalPayout, 8 * 350 + 1000, 'payout');
  close(kgByFlyer(next.flyerAssignments).get('A')!, 8, 'kg');
});
test('paid-out mark survives for a flyer who stays, and only for them', () => {
  const next = keepPaidOut(rebuild(split).flyerAssignments, split);
  assert.equal(next[0].paidOutAt, paidAt);
  assert.equal(next[1].paidOutAt, undefined);
});
test('half-paid duplicate flyer is detected', () => {
  assert.equal(hasHalfPaidFlyer(sameFlyerTwice), false);
  assert.equal(hasHalfPaidFlyer({ ...sameFlyerTwice, flyerAssignments: [{ ...sameFlyerTwice.flyerAssignments[0], paidOutAt: paidAt }, sameFlyerTwice.flyerAssignments[1]] }), true);
});
test('warnings: only when money already moved', () => {
  const up = rebuild(byCategory, (f) => { f.items[0].subtotal += 100; });
  assert.deepEqual(editWarnings(byCategory, up), []);
  assert.equal(editWarnings({ ...byCategory, status: 'paid' }, up)[0].kind, 'paid_total');
  assert.equal(editWarnings({ ...byCategory, paymentProof: { uploadedAt: paidAt } }, up)[0].kind, 'proof_total');
  const noA = rebuild(split, (f) => { f.flyerAssignments.shift(); });
  assert.ok(editWarnings(split, noA).some((w) => w.kind === 'flyer_removed'));
});
test('customer totals: same customer, moved customer, paid order', () => {
  const c = { totalOrders: 3, totalSpent: 1000, outstandingBalance: 700 };
  assert.deepEqual(moveCustomerRollup(c, false, 500, 650), { totalOrders: 3, outstandingBalance: 850 });
  assert.deepEqual(moveCustomerRollup(c, false, 500, null), { totalOrders: 2, outstandingBalance: 200 });
  assert.deepEqual(moveCustomerRollup(c, true, null, 400), { totalOrders: 4, totalSpent: 1400 });
});
console.log(`\n${n} checks passed`);
