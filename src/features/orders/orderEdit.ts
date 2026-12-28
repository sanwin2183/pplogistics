import type { FlyerAssignment, FlyerSplit, Order, OrderItem } from '../../types';
import {
  calcAssignmentPayout,
  calcTotalFlyerWeight,
  getFlyerPieceCount,
  getFlyerPieceRate,
  getFlyerWeightKg,
  groupItemsByCategory,
  isPerPieceItem,
} from './orderHelpers';

/**
 * Pure logic behind "Edit order". No Firebase, no React: everything that
 * decides money lives here so it can be tested on its own
 * (npm run test-order-edit).
 */

/** The slice of the order form that decides what flyers are paid. */
export interface OrderFormShape {
  items: OrderItem[];
  flyerAssignments: FlyerAssignment[];
}

export interface OrderEditInput {
  customerId: string;
  customerName: string;
  customerPhone: string;
  items: OrderItem[];
  totalWeightKg: number;
  totalAmount: number;
  flyerAssignments: FlyerAssignment[];
  totalPayout: number;
  profit: number;
  paymentInstructions: { enabledMethodIds: string[] };
  notes?: string;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Capacity basis. MUST match useCreateOrder / useDeleteOrder / recomputeRollups. */
export function kgByFlyer(assignments: FlyerAssignment[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of assignments) {
    out.set(a.flyerId, (out.get(a.flyerId) ?? 0) + (a.flyerWeightKg ?? a.weightKg));
  }
  return out;
}

/** Millis of a Firestore timestamp (0 when absent), for the stale-edit check. */
export function tsMillis(ts: unknown): number {
  const t = ts as { toMillis?: () => number; seconds?: number; nanoseconds?: number } | null | undefined;
  if (!t) return 0;
  if (typeof t.toMillis === 'function') return t.toMillis();
  return (t.seconds ?? 0) * 1000 + Math.floor((t.nanoseconds ?? 0) / 1e6);
}

/** Orders saved with the same flyer on several rows (old per-category workaround). */
function rowsByFlyer(order: Order): Map<string, FlyerAssignment[]> {
  const rows = new Map<string, FlyerAssignment[]>();
  for (const a of order.flyerAssignments) rows.set(a.flyerId, [...(rows.get(a.flyerId) ?? []), a]);
  return rows;
}

/**
 * Saved order → form values. Keeps the saved rates (never the category or
 * flyer defaults) and translates the older shapes so that recalculating
 * gives the same payout:
 *   - flat payoutRatePerKg → the same rate on every category, with the
 *     flyer's kg shared out in proportion (old orders allowed a flyer to
 *     carry only part of the order);
 *   - several rows for one flyer → one row.
 */
export function orderToFormShape(order: Order): OrderFormShape {
  const rows = rowsByFlyer(order);
  const flyerIds = [...rows.keys()];
  const customerKg = order.items.reduce((s, it) => s + (isPerPieceItem(it) ? 0 : it.weightKg || 0), 0);
  const categoryIds = [
    ...new Set(order.items.filter((it) => !isPerPieceItem(it) && it.categoryId).map((it) => it.categoryId)),
  ];

  const flat = new Map<string, { share: number; rate: number }>();
  const flyerAssignments: FlyerAssignment[] = flyerIds.map((flyerId) => {
    const group = rows.get(flyerId)!;
    const isFlat = group.every((a) => !a.categoryRates?.length && typeof a.payoutRatePerKg === 'number');
    let categoryRates;
    if (isFlat) {
      const kg = group.reduce((s, a) => s + (a.weightKg || 0), 0);
      const pay = group.reduce((s, a) => s + (a.weightKg || 0) * (a.payoutRatePerKg ?? 0), 0);
      const rate = kg > 0 ? pay / kg : (group[0].payoutRatePerKg ?? 0);
      flat.set(flyerId, { share: customerKg > 0 ? kg / customerKg : 0, rate });
      categoryRates = categoryIds.map((categoryId) => ({ categoryId, ratePerKg: rate }));
    } else {
      // Each saved row paid its own rate on the category's kg, so rates add up.
      const sum = new Map<string, number>();
      for (const a of group) {
        for (const cr of a.categoryRates ?? []) {
          sum.set(cr.categoryId, (sum.get(cr.categoryId) ?? 0) + (Number(cr.ratePerKg) || 0));
        }
      }
      categoryRates = [...sum].map(([categoryId, ratePerKg]) => ({ categoryId, ratePerKg }));
    }
    return {
      flyerId,
      flyerName: group[0].flyerName,
      weightKg: order.totalWeightKg,
      flyerWeightKg: kgByFlyer(group).get(flyerId) ?? 0,
      categoryRates,
      payoutAmount: group.reduce((s, a) => s + (a.payoutAmount || 0), 0),
    };
  });

  const flyerKg = (it: OrderItem, flyerId: string) => {
    const f = flat.get(flyerId);
    return f && !it.flyerSplits ? (it.weightKg || 0) * f.share : getFlyerWeightKg(it, flyerId);
  };
  // Every saved row for a flyer paid the per-piece items once each.
  const pieceRate = (it: OrderItem, flyerId: string) =>
    getFlyerPieceRate(it, flyerId) * rows.get(flyerId)!.length;

  const items = order.items.map((it): OrderItem => {
    const isPiece = isPerPieceItem(it);
    const base: OrderItem = {
      description: it.description,
      categoryId: it.categoryId,
      categoryName: it.categoryName,
      pricingMode: isPiece ? 'per_piece' : 'per_kg',
      weightKg: it.weightKg ?? 0,
      ratePerKg: it.ratePerKg ?? 0,
      pieceCount: it.pieceCount ?? 0,
      ratePerPiece: it.ratePerPiece ?? 0,
      flyerRatePerPiece: 0,
      subtotal: it.subtotal,
    };
    if (flyerIds.length === 1) {
      const id = flyerIds[0];
      if (isPiece) {
        const n = getFlyerPieceCount(it, id);
        // Blank = "same as customer", so it follows if the owner changes the quantity.
        if (n !== (it.pieceCount ?? 0)) base.flyerPieceCount = n;
        base.flyerRatePerPiece = pieceRate(it, id);
      } else {
        const kg = flyerKg(it, id);
        if (Math.abs(kg - (it.weightKg || 0)) > 1e-9) base.flyerWeightKg = kg;
      }
    } else if (flyerIds.length > 1) {
      base.flyerSplits = flyerIds.map(
        (flyerId): FlyerSplit =>
          isPiece
            ? { flyerId, pieceCount: getFlyerPieceCount(it, flyerId), ratePerPiece: pieceRate(it, flyerId) }
            : { flyerId, weightKg: flyerKg(it, flyerId) },
      );
    }
    return base;
  });

  return { items, flyerAssignments };
}

/**
 * Fingerprint of everything that affects flyer pay or capacity. While it is
 * unchanged, an edit keeps the saved flyer figures exactly as they are, so
 * fixing a description or a customer price can never shift an old payout.
 */
export function payoutKey(form: OrderFormShape): string {
  const n = (v: unknown) => (v === '' || v == null ? null : Number(v));
  return JSON.stringify([
    form.items.map((it) => {
      const piece = isPerPieceItem(it);
      return [
        it.categoryId,
        piece,
        piece ? n(it.pieceCount) : n(it.weightKg),
        piece ? n(it.flyerPieceCount) : n(it.flyerWeightKg),
        piece ? n(it.flyerRatePerPiece) || 0 : 0,
        (it.flyerSplits ?? []).map((s) =>
          piece ? [s.flyerId, n(s.pieceCount), n(s.ratePerPiece)] : [s.flyerId, n(s.weightKg)],
        ),
      ];
    }),
    form.flyerAssignments.map((a) => [
      a.flyerId,
      (a.categoryRates ?? []).map((cr) => [cr.categoryId, n(cr.ratePerKg) || 0]),
    ]),
  ]);
}

/** Same item text/prices from the form, flyer side copied from the saved order. */
export function keepSavedFlyerSide(input: OrderEditInput, saved: Order): OrderEditInput {
  return {
    ...input,
    items: input.items.map((it, i) => {
      const next = { ...it };
      delete next.flyerSplits;
      delete next.flyerWeightKg;
      delete next.flyerPieceCount;
      delete next.flyerRatePerPiece;
      const old = saved.items[i];
      if (old.flyerSplits !== undefined) next.flyerSplits = old.flyerSplits;
      if (old.flyerWeightKg !== undefined) next.flyerWeightKg = old.flyerWeightKg;
      if (old.flyerPieceCount !== undefined) next.flyerPieceCount = old.flyerPieceCount;
      if (old.flyerRatePerPiece !== undefined) next.flyerRatePerPiece = old.flyerRatePerPiece;
      return next;
    }),
    flyerAssignments: saved.flyerAssignments,
    totalPayout: saved.totalPayout,
    profit: input.totalAmount - saved.totalPayout,
  };
}

/** Carry "paid out" over for flyers who stay on the order. */
export function keepPaidOut(next: FlyerAssignment[], saved: Order): FlyerAssignment[] {
  const rows = rowsByFlyer(saved);
  return next.map((a) => {
    const old = rows.get(a.flyerId);
    if (!old || !old.every((r) => r.paidOutAt)) return a;
    return { ...a, paidOutAt: old[0].paidOutAt };
  });
}

/** Same flyer saved twice with only one row paid: can't be merged safely. */
export function hasHalfPaidFlyer(order: Order): boolean {
  return [...rowsByFlyer(order).values()].some(
    (r) => r.some((a) => a.paidOutAt) && !r.every((a) => a.paidOutAt),
  );
}

export type EditWarning =
  | { kind: 'paid_total' | 'proof_total'; from: number; to: number }
  | { kind: 'flyer_paid'; flyerName: string; from: number; to: number }
  | { kind: 'flyer_removed'; flyerName: string; from: number };

/** Edits that touch money which has already moved. The form confirms these first. */
export function editWarnings(saved: Order, next: OrderEditInput): EditWarning[] {
  const out: EditWarning[] = [];
  if (!near(saved.totalAmount, next.totalAmount) && (saved.status === 'paid' || saved.paymentProof)) {
    out.push({
      kind: saved.status === 'paid' ? 'paid_total' : 'proof_total',
      from: saved.totalAmount,
      to: next.totalAmount,
    });
  }
  for (const [flyerId, group] of rowsByFlyer(saved)) {
    if (!group.some((a) => a.paidOutAt)) continue;
    const from = group.reduce((s, a) => s + (a.payoutAmount || 0), 0);
    const now = next.flyerAssignments.filter((a) => a.flyerId === flyerId);
    const flyerName = group[0].flyerName;
    if (!now.length) out.push({ kind: 'flyer_removed', flyerName, from });
    else {
      const to = now.reduce((s, a) => s + (a.payoutAmount || 0), 0);
      if (!near(from, to)) out.push({ kind: 'flyer_paid', flyerName, from, to });
    }
  }
  return out;
}

export interface CustomerRollup {
  totalOrders?: number;
  totalSpent?: number;
  outstandingBalance?: number;
}

/**
 * Take the saved order out of a rollup and/or put the edited one in. Paid
 * orders live in totalSpent, all others in outstandingBalance, exactly as in
 * useCreateOrder / useUpdateOrderStatus / useDeleteOrder.
 */
export function moveCustomerRollup(
  prev: CustomerRollup,
  paid: boolean,
  remove: number | null,
  add: number | null,
): CustomerRollup {
  const field = paid ? 'totalSpent' : 'outstandingBalance';
  return {
    totalOrders: Math.max(0, (prev.totalOrders ?? 0) - (remove === null ? 0 : 1) + (add === null ? 0 : 1)),
    [field]: Math.max(0, (prev[field] ?? 0) - (remove ?? 0) + (add ?? 0)),
  };
}

/** Drop keys whose value is `undefined`. Firebase SDK v11 rejects
 *  writes that contain literal `undefined` field values (CLAUDE.md
 *  §10), and optional schema fields (pieceCount, ratePerPiece,
 *  flyerWeightKg, flyerPieceCount, flyerRatePerPiece) all land as
 *  undefined when not applicable to the current item. */
function omitUndefined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

/** Validated form values, as submitted. */
export interface OrderFormValues extends OrderFormShape {
  customerId: string;
  customerName: string;
  customerPhone: string;
  enabledMethodIds: string[];
  notes?: string;
}

/** Form values → the document fields to save. Used by both create and edit. */
export function buildOrderPayload(data: OrderFormValues) {
  const totalAmount = data.items.reduce((s, it) => s + (Number(it.subtotal) || 0), 0);
  const totalWeight = data.items.reduce((s, it) => s + (Number(it.weightKg) || 0), 0);

  // ── Materialize per-item per-flyer splits (the canonical
  //    flyer-side allocation) and recompute every denorm from them. ──
  // Picked (non-empty, distinct) flyer ids decide single vs multi.
  const submitFlyerIds: string[] = [];
  {
    const seen = new Set<string>();
    for (const a of data.flyerAssignments) {
      if (a.flyerId && !seen.has(a.flyerId)) {
        seen.add(a.flyerId);
        submitFlyerIds.push(a.flyerId);
      }
    }
  }
  const submitMulti = submitFlyerIds.length >= 2;

  // Build the PERSISTED item shape: resolve flyerSplits to concrete
  // numbers and DROP the transient single-flyer holders
  // (flyerWeightKg / flyerPieceCount are never written on new orders;
  // they're legacy read-only fallback only).
  const materializedItems: OrderItem[] = (data.items as OrderItem[]).map((it) => {
    const isPiece = (it.pricingMode ?? 'per_kg') === 'per_piece';
    let flyerSplits: FlyerSplit[] | undefined;
    if (submitFlyerIds.length === 0) {
      flyerSplits = undefined; // no carrier yet → no payout basis
    } else if (!submitMulti) {
      // Single flyer: resolve the holder (blank ⇒ customer qty) so
      // the single-flyer path feels identical to today.
      const fid = submitFlyerIds[0];
      flyerSplits = isPiece
        ? [
            {
              flyerId: fid,
              pieceCount: it.flyerPieceCount ?? it.pieceCount ?? 0,
              // Single-flyer per-piece rate lives in the legacy holder;
              // materialize it into the split so the canonical rate is
              // on flyerSplits[].ratePerPiece for all new orders.
              ratePerPiece: Number(it.flyerRatePerPiece) || 0,
            },
          ]
        : [{ flyerId: fid, weightKg: it.flyerWeightKg ?? it.weightKg ?? 0 }];
    } else {
      // Multi flyer: one concrete entry per picked flyer (blank ⇒ 0,
      // independent of customer qty — no sum-to-customer check). Each
      // per-piece entry carries THIS FLYER'S ratePerPiece from the grid
      // (falling back to the legacy item rate if never set per-flyer).
      const byId = new Map((it.flyerSplits ?? []).map((s) => [s.flyerId, s]));
      flyerSplits = submitFlyerIds.map((fid) => {
        const ex = byId.get(fid);
        return isPiece
          ? {
              flyerId: fid,
              pieceCount: Number(ex?.pieceCount) || 0,
              ratePerPiece: Number(ex?.ratePerPiece ?? it.flyerRatePerPiece) || 0,
            }
          : { flyerId: fid, weightKg: Number(ex?.weightKg) || 0 };
      });
    }
    // Per-piece items now carry the rate per-flyer on flyerSplits, so
    // multi-flyer orders DON'T write the deprecated order-global
    // item.flyerRatePerPiece (kept only as the single-flyer / legacy
    // fallback). Per-kg items never have it.
    const legacyPieceRate = isPiece && !submitMulti ? it.flyerRatePerPiece : undefined;
    return {
      description: it.description,
      categoryId: it.categoryId,
      categoryName: it.categoryName,
      pricingMode: it.pricingMode ?? 'per_kg',
      weightKg: it.weightKg,
      ratePerKg: it.ratePerKg,
      pieceCount: it.pieceCount,
      ratePerPiece: it.ratePerPiece,
      flyerRatePerPiece: legacyPieceRate,
      flyerSplits,
      subtotal: it.subtotal,
    } as OrderItem;
  });

  // Customer category set — prune rates whose category left the order.
  const validCategoryIds = new Set(
    groupItemsByCategory(materializedItems).map((g) => g.categoryId),
  );

  // Per-assignment denorm — flyerWeightKg AND payoutAmount are both
  // computed over the SAME materialized items + same flyerId (#2
  // hazard: the capacity basis and the payout basis can never
  // drift apart). calcAssignmentPayout reads assignment.flyerId
  // internally; calcTotalFlyerWeight is the matching per-flyer sum.
  const finalAssignments = data.flyerAssignments.map((a) => {
    const pruned = (a.categoryRates ?? []).filter((cr) => validCategoryIds.has(cr.categoryId));
    const forCalc = { ...a, categoryRates: pruned } as FlyerAssignment;
    return {
      ...a,
      categoryRates: pruned,
      // weightKg stays the CUSTOMER total (billed display +
      // revenueByRoute basis). flyerWeightKg is THIS FLYER'S portion.
      weightKg: totalWeight,
      flyerWeightKg: calcTotalFlyerWeight(materializedItems, a.flyerId),
      payoutAmount: +calcAssignmentPayout(forCalc, materializedItems).toFixed(2),
    };
  });
  const recomputedTotalPayout = finalAssignments.reduce((s, a) => s + a.payoutAmount, 0);
  const recomputedProfit = totalAmount - recomputedTotalPayout;

  // Strip undefined optional fields per item/assignment before
  // write — Firebase SDK v11 rejects literal undefined values
  // (CLAUDE.md §10). flyerSplits entries are concrete numbers; the
  // transient single-flyer holders are already gone from the
  // materialized shape (never persisted).
  const cleanedItems = materializedItems.map((it) => omitUndefined(it));
  const cleanedAssignments = finalAssignments.map((a) => omitUndefined(a));

  return {
    customerId: data.customerId,
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    items: cleanedItems,
    totalWeightKg: totalWeight,
    totalAmount,
    flyerAssignments: cleanedAssignments,
    totalPayout: recomputedTotalPayout,
    profit: recomputedProfit,
    paymentInstructions: { enabledMethodIds: data.enabledMethodIds },
    notes: data.notes,
  };
}
