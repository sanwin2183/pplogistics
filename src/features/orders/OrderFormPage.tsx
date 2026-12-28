import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useForm, useFieldArray, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { ArrowLeft, Plus, Trash2, Check, User, ChevronsUpDown, Search } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Checkbox } from '../../components/ui/checkbox';
import { Separator } from '../../components/ui/separator';
import { FullPageSpinner } from '../../components/Spinner';
import { MoneyDisplay } from '../../components/MoneyDisplay';
import { fmtKg, fmtMoney, toDate } from '../../lib/formatters';
import { ROUTE_LABELS } from '../../lib/status';
import { useCustomers } from '../customers/useCustomers';
import { useCategories } from '../categories/useCategories';
import { useFlyers, useUpcomingFlyers } from '../flyers/useFlyers';
import { useSettings } from '../settings/useSettings';
import { useCreateOrder, useOrderForEdit, useUpdateOrder } from './useOrders';
import {
  buildOrderPayload,
  editWarnings,
  hasHalfPaidFlyer,
  keepPaidOut,
  keepSavedFlyerSide,
  kgByFlyer,
  orderToFormShape,
  payoutKey,
  type EditWarning,
  type OrderEditInput,
  type OrderFormValues,
} from './orderEdit';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '../../components/ui/dialog';
import {
  calcAssignmentPayout,
  calcTotalFlyerWeight,
  getFlyerPieceCount,
  getFlyerPieceRate,
  groupItemsByCategory,
  groupItemsByCategoryFlyerKg,
} from './orderHelpers';
import { CategoriesPage } from '../categories/CategoriesPage';
import { CustomerFormSheet } from '../customers/CustomerFormSheet';
import { firstFieldError, type FieldErrorHit } from '../../lib/forms';
import type { FlyerAssignment, FlyerSplit, Order, OrderItem } from '../../types';
import dayjs from 'dayjs';

// Field-named validation messages.
//
// Before: bare 'Required' strings produced a toast that said only "Required"
// with no field name, and per-row inline errors joined to "Required · ..."
// equally anonymous. The schema is now the single source of truth for what
// the failing field is called, so both the toast and the inline error stay
// in sync — and any walker (see firstFieldError in lib/forms) can surface
// them verbatim.
// Items have two pricing modes. Per-kg requires weight ≥ 0.01 + rate ≥ 0.
// Per-piece requires pieceCount ≥ 1 + ratePerPiece ≥ 0 + flyerRatePerPiece
// ≥ 0 (the flyer rate is typed by the owner — no prefill from flyer.
// ratePerKg, since there's no per-piece equivalent on the flyer doc).
// Validation is mode-aware via superRefine so an item only has to satisfy
// the constraints of its current mode.
// Optional flyer-qty preprocessor: empty string / null / undefined →
// undefined (so the schema's .optional() accepts it cleanly and the
// field is OMITTED on save). Any numeric input is coerced to a number.
// Blank means "same as customer qty" — see getFlyerWeightKg /
// getFlyerPieceCount in orderHelpers.ts.
const optionalNonNegNumber = z.preprocess(
  (v) => (v === '' || v == null ? undefined : Number(v)),
  z.number().min(0).optional(),
);

const itemSchema = z
  .object({
    description: z.string().min(1, 'Description is required'),
    categoryId: z.string().min(1, 'Category is required'),
    categoryName: z.string(),
    pricingMode: z.enum(['per_kg', 'per_piece']).default('per_kg'),
    weightKg: z.coerce.number().min(0, 'Weight must be at least 0'),
    ratePerKg: z.coerce.number().min(0, 'Rate must be at least 0'),
    pieceCount: z.coerce.number().min(0, 'Pieces must be at least 0').optional(),
    ratePerPiece: z.coerce.number().min(0, 'Rate must be at least 0').optional(),
    flyerRatePerPiece: z.coerce.number().min(0, 'Flyer rate must be at least 0').optional(),
    // TRANSIENT single-flyer holders (per-item per-flyer split,
    // 2026-06-09). Used ONLY as the form's editing buffer when 0/1 flyer
    // is assigned — the single "Flyer kg" / "Flyer pcs" input binds here,
    // blank = "same as customer qty" via the accessor's legacy fallback.
    // NEVER persisted: at submit they're materialized into `flyerSplits`
    // and dropped from the written item.
    flyerWeightKg: optionalNonNegNumber,
    flyerPieceCount: optionalNonNegNumber,
    // CANONICAL per-flyer allocation. Populated/maintained only in
    // multi-flyer mode (2+ assigned flyers); one entry per flyer. Blank
    // entry ⇒ that flyer carries 0 of this item (NO sum-to-customer
    // validation — splits are independent of customer qty).
    flyerSplits: z
      .array(
        z.object({
          flyerId: z.string(),
          weightKg: optionalNonNegNumber,
          pieceCount: optionalNonNegNumber,
          // Per-flyer ฿/piece for this item (2026-06-10). Each flyer's own
          // per-piece rate, the analog of assignment.categoryRates.
          ratePerPiece: optionalNonNegNumber,
        }),
      )
      .optional(),
    subtotal: z.coerce.number(),
  })
  .superRefine((it, ctx) => {
    if (it.pricingMode === 'per_piece') {
      if ((it.pieceCount ?? 0) < 1) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pieceCount'], message: 'Pieces must be at least 1' });
      }
    } else {
      if ((it.weightKg ?? 0) < 0.01) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['weightKg'], message: 'Weight must be at least 0.01 kg' });
      }
    }
  });

// Per-category flyer rate row. categoryId references one of the order's
// items' categories. ratePerKg is editable per row.
const categoryRateSchema = z.object({
  categoryId: z.string().min(1, 'Category is required'),
  ratePerKg: z.coerce.number().min(0, 'Rate must be at least 0'),
});

// New assignment shape — single weight (auto-derived from order total)
// + array of per-category rates. The single payoutRatePerKg input is GONE,
// replaced by the per-category rate rows.
//
// `weightKg` minimum is 0 (NOT 0.01) — a per-piece-only order has
// totalWeight = 0 and so assignment.weightKg = 0; rejecting that would
// block flyer assignment on any piece-only order. The form computes
// per-piece payout from item.flyerRatePerPiece (Option A), so an
// assignment with weightKg=0 + a non-zero piece-side payoutAmount is
// legitimate, not a malformed row.
const assignmentSchema = z.object({
  flyerId: z.string().min(1, 'Flyer is required'),
  flyerName: z.string(),
  /** Customer-side denormalised total (order customer total). */
  weightKg: z.coerce.number().min(0, 'Weight must be at least 0'),
  /** THIS FLYER'S flyer-side portion (Σ of their per-item splits),
   *  recomputed at submit. Drives flyer.kgUsed deltas in the
   *  create/delete transactions. Optional so legacy rows read cleanly. */
  flyerWeightKg: optionalNonNegNumber,
  categoryRates: z.array(categoryRateSchema),
  payoutAmount: z.coerce.number(),
});

// No flyer-vs-customer weight refine: per-item per-flyer splits are
// INDEPENDENT of the customer quantity (each portion is just what we pay
// that flyer), so there is deliberately no sum-to-customer validation.
const schema = z.object({
  customerId: z.string().min(1, 'Pick a customer'),
  customerName: z.string(),
  customerPhone: z.string(),
  items: z.array(itemSchema).min(1, 'Add at least one item'),
  flyerAssignments: z.array(assignmentSchema),
  enabledMethodIds: z.array(z.string()),
  notes: z.string().optional(),
});

type FormData = z.infer<typeof schema>;

/** /orders/new and /orders/:id/edit share one form. */
export function OrderFormPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <EditOrderForm key={id} id={id} /> : <OrderForm />;
}

/** Loads the order first, so the form starts filled in instead of being reset later. */
function EditOrderForm({ id }: { id: string }) {
  const { data: order, isLoading, error } = useOrderForEdit(id);
  if (isLoading) return <FullPageSpinner />;
  if (error || !order) {
    return <p className="p-6 text-sm text-muted-foreground">Couldn&apos;t open this order. Go back and try again.</p>;
  }
  return <OrderForm order={order} />;
}

function OrderForm({ order }: { order?: Order }) {
  const navigate = useNavigate();

  const { data: customers } = useCustomers();
  const { data: categories } = useCategories();
  const { data: upcomingFlyers } = useUpcomingFlyers();
  const { data: allFlyers } = useFlyers();
  const { data: settings } = useSettings();
  const create = useCreateOrder();
  const update = useUpdateOrder();

  // Edit mode: what the form started with, and which flyers were on the order.
  const [initial] = useState(() => (order ? orderToFormShape(order) : undefined));
  const [pendingEdit, setPendingEdit] = useState<{ input: OrderEditInput; warnings: EditWarning[] } | null>(null);
  const savedKg = useMemo(() => kgByFlyer(order?.flyerAssignments ?? []), [order]);
  // Finished trips drop out of the upcoming list, but a flyer already on
  // this order must stay selectable.
  const flyers = useMemo(() => {
    if (!order) return upcomingFlyers;
    if (!upcomingFlyers || !allFlyers) return undefined;
    const listed = new Set(upcomingFlyers.map((f) => f.id));
    return [...upcomingFlyers, ...allFlyers.filter((f) => savedKg.has(f.id) && !listed.has(f.id))];
  }, [order, upcomingFlyers, allFlyers, savedKg]);

  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [showCategories, setShowCategories] = useState(false);

  // The default category we slot into new item rows. Prefer "Other" by name
  // (the seeded catch-all) and fall back to the first alphabetical category
  // if the owner renamed it. addItem() preloads this so a row that the owner
  // leaves alone still passes validation — kills the silent-trap where
  // description/weight/rate look filled but categoryId is empty.
  const defaultCategory = useMemo(
    () => categories?.find((c) => c.name === 'Other') ?? categories?.[0],
    [categories],
  );

  const defaultEnabledMethods = useMemo(() => settings?.payment.methods.filter((m) => m.isActive).map((m) => m.id) ?? [], [settings]);

  // Per-row scroll targets. Indexed by useFieldArray position; we rebuild
  // these every render so removed rows don't leave dangling refs. Used by
  // the onInvalid handler to scroll the first errored row into view —
  // critical on mobile where the offending row is often offscreen below
  // the sticky bottom Submit bar.
  const itemRowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const flyerRowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const customerSectionRef = useRef<HTMLElement | null>(null);

  // Track which item rows the owner has explicitly picked a category for, so
  // we only show the "still on Other (default)" nudge on rows that the owner
  // never touched. Keyed by stable useFieldArray field.id so adding/removing
  // rows doesn't reshuffle the set.
  const [touchedCategoryRows, setTouchedCategoryRows] = useState<Set<string>>(new Set());

  const {
    register,
    handleSubmit,
    control,
    watch,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: order && initial ? {
      customerId: order.customerId,
      customerName: order.customerName,
      customerPhone: order.customerPhone ?? '',
      items: initial.items as FormData['items'],
      flyerAssignments: initial.flyerAssignments as FormData['flyerAssignments'],
      enabledMethodIds: order.paymentInstructions?.enabledMethodIds ?? [],
      notes: order.notes ?? '',
    } : {
      customerId: '',
      customerName: '',
      customerPhone: '',
      items: [],
      flyerAssignments: [],
      enabledMethodIds: defaultEnabledMethods,
      notes: '',
    },
  });

  const items = useFieldArray({ control, name: 'items' });
  const assignments = useFieldArray({ control, name: 'flyerAssignments' });

  const watchedItems = watch('items');
  const watchedAssignments = watch('flyerAssignments');
  const totalAmount = watchedItems.reduce((s, it) => s + (Number(it.subtotal) || 0), 0);
  const totalWeight = watchedItems.reduce((s, it) => s + (Number(it.weightKg) || 0), 0);

  // Distinct picked (non-empty) flyer ids across assignments, in order.
  // 2+ ⇒ multi-flyer mode: each item shows a per-flyer allocation grid
  // and flyerSplits becomes the editing storage. 0/1 ⇒ single-flyer
  // mode: each item keeps one optional "Flyer kg/pcs" input bound to the
  // transient holder (today's behaviour, unchanged in feel).
  const pickedFlyers = useMemo(() => {
    const out: { flyerId: string; flyerName: string }[] = [];
    const seen = new Set<string>();
    for (const a of watchedAssignments) {
      if (a?.flyerId && !seen.has(a.flyerId)) {
        seen.add(a.flyerId);
        out.push({ flyerId: a.flyerId, flyerName: a.flyerName || a.flyerId });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedAssignments.map((a) => a?.flyerId).join('|')]);
  const pickedFlyerIds = pickedFlyers.map((f) => f.flyerId);
  const multiFlyer = pickedFlyerIds.length >= 2;

  // Live payout = Σ calcAssignmentPayout(a, items) — always fresh
  // regardless of whether a category rate, a per-piece rate, or an
  // item-split quantity changed, because it reads through the
  // flyerId-scoped accessors. Profit preview + the per-assignment Payout
  // line both use this; the canonical values are recomputed at submit.
  const livePayoutTotal = watchedAssignments.reduce(
    (s, a) => s + calcAssignmentPayout(a as FlyerAssignment, watchedItems as OrderItem[]),
    0,
  );
  // Nothing flyer-related changed yet: show the saved payout, which is also
  // what will be kept on save.
  const flyerSideUntouched = (form: { items: unknown; flyerAssignments: unknown }) =>
    !!initial &&
    payoutKey({ items: form.items as OrderItem[], flyerAssignments: form.flyerAssignments as FlyerAssignment[] }) ===
      payoutKey(initial);
  const totalPayout =
    order && flyerSideUntouched({ items: watchedItems, flyerAssignments: watchedAssignments })
      ? order.totalPayout
      : livePayoutTotal;
  const profit = totalAmount - totalPayout;

  // Keep item.flyerSplits in sync with the picked-flyer set. Multi-flyer:
  // ensure one entry per picked flyer, migrating the single-flyer holder
  // into flyer A's cell on the 1→2 transition and dropping removed
  // flyers' entries. Single/zero: clear flyerSplits, collapsing the lone
  // remaining value back into the transient holder so nothing is lost.
  // Guarded to write only on real changes (no setValue loop).
  const flyerIdsKey = pickedFlyerIds.join('|');
  const itemModesKey = watchedItems.map((it) => it.pricingMode ?? 'per_kg').join(',');
  useEffect(() => {
    watchedItems.forEach((it, i) => {
      const isPiece = (it.pricingMode ?? 'per_kg') === 'per_piece';
      if (multiFlyer) {
        const cur = it.flyerSplits ?? [];
        const byId = new Map(cur.map((s) => [s.flyerId, s]));
        const next: FlyerSplit[] = pickedFlyerIds.map((fid) => {
          const ex = byId.get(fid);
          if (ex) {
            // Preserve any value the owner already entered for this flyer —
            // for per-piece that includes the per-flyer ratePerPiece, so
            // adding/removing another flyer doesn't drop this flyer's rate.
            return isPiece
              ? { flyerId: fid, pieceCount: ex.pieceCount, ratePerPiece: ex.ratePerPiece }
              : { flyerId: fid, weightKg: ex.weightKg };
          }
          // Newly-picked flyers (incl. flyer A on the 1→2 transition) start
          // BLANK (undefined) — the owner allocates each from zero, so the
          // grid never implies the splits must sum to the customer qty.
          // Blank materializes as 0 at submit (materializer does Number(..)
          // || 0), so a flyer left blank carries 0 of this item — intended.
          return isPiece ? { flyerId: fid, pieceCount: undefined } : { flyerId: fid, weightKg: undefined };
        });
        const same =
          cur.length === next.length &&
          next.every((n, k) => cur[k]?.flyerId === n.flyerId) &&
          next.every((n, k) =>
            isPiece ? cur[k]?.pieceCount === n.pieceCount : cur[k]?.weightKg === n.weightKg,
          );
        if (!same) setValue(`items.${i}.flyerSplits`, next, { shouldDirty: true });
      } else if (it.flyerSplits && it.flyerSplits.length) {
        if (pickedFlyerIds.length === 1) {
          const s = it.flyerSplits.find((x) => x.flyerId === pickedFlyerIds[0]) ?? it.flyerSplits[0];
          if (isPiece) {
            setValue(`items.${i}.flyerPieceCount`, s?.pieceCount);
            // Preserve the surviving flyer's per-piece rate into the legacy
            // single-flyer holder so collapsing 2→1 doesn't lose it.
            setValue(`items.${i}.flyerRatePerPiece`, s?.ratePerPiece ?? 0);
          } else {
            setValue(`items.${i}.flyerWeightKg`, s?.weightKg);
          }
        }
        setValue(`items.${i}.flyerSplits`, undefined, { shouldDirty: true });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiFlyer, flyerIdsKey, itemModesKey, watchedItems.length]);

  async function saveEdit(input: OrderEditInput) {
    if (!order) return;
    try {
      await update.mutateAsync({ loaded: order, input });
      setPendingEdit(null);
      toast.success('Order updated');
      navigate(`/orders/${order.id}`, { replace: true });
    } catch {
      // useUpdateOrder.onError already toasted; keep the form as typed.
      setPendingEdit(null);
    }
  }

  if (!customers || !categories || !flyers || !settings) return <FullPageSpinner />;

  const onSubmit = handleSubmit(
    async (data) => {
      try {
        const payload = buildOrderPayload(data as OrderFormValues);
        if (order) {
          const untouched = flyerSideUntouched(data);
          if (!untouched && hasHalfPaidFlyer(order)) {
            toast.error('One flyer is on this order twice and only half paid. Mark that trip fully paid or unpaid first.');
            return;
          }
          const input: OrderEditInput = untouched
            ? keepSavedFlyerSide({ ...payload, notes: data.notes ?? '' }, order)
            : {
                ...payload,
                flyerAssignments: keepPaidOut(payload.flyerAssignments, order),
                notes: data.notes ?? '',
              };
          const warnings = editWarnings(order, input);
          if (warnings.length) setPendingEdit({ input, warnings });
          else await saveEdit(input);
          return;
        }
        const { id: newId } = await create.mutateAsync(payload);
        toast.success('Order created');
        navigate(`/orders/${newId}`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : 'Failed');
      }
    },
    // Validation-failure handler — surface the FIRST problem as a labeled
    // toast AND scroll the offending row into view. Before: bare "Required"
    // toast, no idea which field or row; on a long form the inline error
    // was often offscreen below the sticky submit bar.
    (errs) => {
      const hit = firstFieldError(errs);
      if (hit) {
        toast.error(labelForError(hit));
        scrollToError(hit);
      } else {
        toast.error('Please fix the highlighted fields');
      }
      // Helpful for diagnosing edge cases via remote debugging.
      console.warn('[OrderForm] invalid:', errs);
    },
  );

  /** Format a path-aware FieldErrorHit into a toast-ready label that names
   *  the row + field. e.g. ['items', 2, 'categoryId'] → "Item 3: Category is required". */
  function labelForError(hit: FieldErrorHit): string {
    const [k0, k1] = hit.path;
    if (k0 === 'items' && typeof k1 === 'number') return `Item ${k1 + 1}: ${hit.message}`;
    if (k0 === 'flyerAssignments' && typeof k1 === 'number') return `Flyer assignment ${k1 + 1}: ${hit.message}`;
    return hit.message;
  }

  /** Scroll the user to whatever needs fixing. block:'center' lands the row
   *  mid-screen above the sticky submit bar. Falls back to scrollTop(0) for
   *  top-level errors (e.g. customer not picked). */
  function scrollToError(hit: FieldErrorHit) {
    const [k0, k1] = hit.path;
    let el: HTMLElement | null = null;
    if (k0 === 'items' && typeof k1 === 'number') el = itemRowRefs.current[k1] ?? null;
    else if (k0 === 'flyerAssignments' && typeof k1 === 'number') el = flyerRowRefs.current[k1] ?? null;
    else if (k0 === 'customerId') el = customerSectionRef.current;
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /** Patch one flyer's split entry for one item (multi-flyer grid). MERGES
   *  the patch into the existing entry so writing the qty cell preserves
   *  the per-flyer ratePerPiece and vice versa. Blank (undefined) fields
   *  read back blank; getFlyer* accessors treat them as 0. */
  function setItemSplit(itemIdx: number, flyerId: string, patch: Partial<FlyerSplit>) {
    const it = watchedItems[itemIdx];
    const cur: FlyerSplit[] = it?.flyerSplits ?? [];
    const existing = cur.find((s) => s.flyerId === flyerId);
    const merged: FlyerSplit = { ...existing, flyerId, ...patch };
    const next = existing
      ? cur.map((s) => (s.flyerId === flyerId ? merged : s))
      : [...cur, merged];
    setValue(`items.${itemIdx}.flyerSplits`, next, { shouldDirty: true });
  }

  function addItem() {
    // New items default to per-kg mode (the original model). Owner can
    // flip to per-piece via the row toggle.
    items.append({
      description: '',
      categoryId: defaultCategory?.id ?? '',
      categoryName: defaultCategory?.name ?? '',
      pricingMode: 'per_kg',
      weightKg: 0,
      ratePerKg: defaultCategory?.defaultRatePerKg ?? 0,
      subtotal: 0,
    });
  }

  function addAssignment() {
    // weightKg = customer total (denorm). flyerWeightKg + payoutAmount are
    // recomputed at submit from the materialized per-flyer splits, so 0
    // here. categoryRates seeded one zero-rate row per distinct category;
    // picking a flyer prefills the flat ratePerKg. The sync effect seeds
    // each item's flyerSplits once a 2nd flyer is picked.
    const groups = groupItemsByCategory(watchedItems as OrderItem[]);
    assignments.append({
      flyerId: '',
      flyerName: '',
      weightKg: totalWeight,
      flyerWeightKg: 0,
      categoryRates: groups.map((g) => ({ categoryId: g.categoryId, ratePerKg: 0 })),
      payoutAmount: 0,
    });
  }

  return (
    <div className="space-y-5 pb-32">
      <div className="-ml-2 flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" onClick={() => navigate(-1)} aria-label="Back">
          <ArrowLeft />
        </Button>
        <h1 className="text-xl font-semibold tracking-tight">
          {order ? `Edit #${order.orderNumber}` : 'New order'}
        </h1>
      </div>
      <p className="-mt-3 text-xs text-muted-foreground">
        {order
          ? 'The tracking link stays the same and shows the changes.'
          : 'Customer → items → assign flyers → save.'}
      </p>

      <form onSubmit={onSubmit} className="space-y-6">
        {/* --- 1. Customer --- */}
        <section ref={customerSectionRef} className="card-soft p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Customer</h2>
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowNewCustomer(true)}>
              <Plus /> New
            </Button>
          </div>
          <CustomerPicker
            customers={
              order && !customers.some((c) => c.id === order.customerId)
                ? [{ id: order.customerId, name: order.customerName, phone: order.customerPhone ?? '', type: '' }, ...customers]
                : customers
            }
            value={watch('customerId')}
            onSelect={(c) => {
              setValue('customerId', c.id);
              setValue('customerName', c.name);
              setValue('customerPhone', c.phone);
            }}
          />
          {errors.customerId && <p className="mt-1 text-xs text-destructive">{errors.customerId.message}</p>}
        </section>

        {/* --- 2. Items --- */}
        <section className="card-soft p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Items</h2>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={addItem}
              disabled={categories.length === 0}
            >
              <Plus /> Add item
            </Button>
          </div>

          {/* Empty-state — no categories seeded, dropdown would be unfillable.
              We hide Add buttons (disabled above + replaced empty-row CTA) and
              point the owner at /categories instead of letting them open an
              empty Select that can never satisfy the required rule. */}
          {categories.length === 0 && (
            <div className="rounded-lg border border-dashed border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              No categories yet — add them in{' '}
              <Link to="/categories" className="font-medium text-primary underline-offset-2 hover:underline">
                Settings → Categories
              </Link>{' '}
              before creating an order.
            </div>
          )}

          {!items.fields.length && categories.length > 0 && (
            <button
              type="button"
              onClick={addItem}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-secondary/30 py-6 text-sm text-muted-foreground transition-colors hover:bg-secondary"
            >
              <Plus className="h-4 w-4" /> Add first item
            </button>
          )}

          <div className="space-y-3">
            {items.fields.map((field, i) => {
              const item = watchedItems[i];
              const itemError = errors.items?.[i];
              const categoryInvalid = !!itemError?.categoryId;
              // Untouched-Other nudge: the row is still on its preloaded
              // default category (Other) AND the owner has never tapped the
              // dropdown. Not an error — soft hint so glancing down a
              // multi-row order surfaces "Other" rows for review.
              const isUntouchedOther =
                !order &&
                !!defaultCategory &&
                item?.categoryId === defaultCategory.id &&
                !touchedCategoryRows.has(field.id);
              return (
                <div
                  key={field.id}
                  ref={(el) => {
                    itemRowRefs.current[i] = el;
                  }}
                  className="space-y-2 rounded-lg border border-border p-3"
                >
                  <div className="flex items-start gap-2">
                    <div className="flex-1">
                      <Input
                        placeholder="Description (e.g. T-shirts)"
                        aria-invalid={!!itemError?.description || undefined}
                        className={cn(
                          itemError?.description && 'border-destructive focus:border-destructive',
                        )}
                        {...register(`items.${i}.description`)}
                      />
                    </div>
                    <Button type="button" variant="ghost" size="icon-sm" onClick={() => items.remove(i)} aria-label="Remove">
                      <Trash2 />
                    </Button>
                  </div>
                  {/*
                    Mode toggle + the mode-specific input pair. Per-kg mode
                    keeps the original weight + rate layout. Per-piece mode
                    swaps to a piece count + rate-per-piece layout. The
                    subtotal recomputes off whichever mode is active.

                    Toggling mode RESETS the inactive-mode fields to 0 so
                    they don't carry stale data into storage. The flyer-side
                    per-piece rate (`flyerRatePerPiece`) is typed in the
                    flyer assignment section, not here — same place all
                    other flyer rates live.
                  */}
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="col-span-2 sm:col-span-2">
                      <Controller
                        control={control}
                        name={`items.${i}.categoryId`}
                        render={({ field: f }) => (
                          <Select
                            value={f.value}
                            onValueChange={(v) => {
                              const cat = categories.find((c) => c.id === v);
                              if (cat) {
                                f.onChange(cat.id);
                                setValue(`items.${i}.categoryId`, cat.id);
                                setValue(`items.${i}.categoryName`, cat.name);
                                // Only prefill the per-kg rate; per-piece
                                // categories don't have a default piece rate
                                // (we don't model that).
                                if (item?.pricingMode !== 'per_piece') {
                                  setValue(`items.${i}.ratePerKg`, cat.defaultRatePerKg);
                                  const w = Number(watch(`items.${i}.weightKg`)) || 0;
                                  setValue(`items.${i}.subtotal`, +(cat.defaultRatePerKg * w).toFixed(2));
                                }
                                setTouchedCategoryRows((prev) => {
                                  if (prev.has(field.id)) return prev;
                                  const next = new Set(prev);
                                  next.add(field.id);
                                  return next;
                                });
                              }
                            }}
                          >
                            <SelectTrigger
                              aria-invalid={categoryInvalid || undefined}
                              className={cn(
                                categoryInvalid &&
                                  'border-destructive ring-2 ring-destructive/20 focus:border-destructive',
                              )}
                            >
                              <SelectValue placeholder="Category" />
                            </SelectTrigger>
                            <SelectContent>
                              {categories.map((c) => (
                                <SelectItem key={c.id} value={c.id}>
                                  {c.name} <span className="ml-2 text-muted-foreground">{fmtMoney(c.defaultRatePerKg)}/kg</span>
                                </SelectItem>
                              ))}
                              {/* Category was deleted: keep showing the saved name. */}
                              {item?.categoryId && !categories.some((c) => c.id === item.categoryId) && (
                                <SelectItem value={item.categoryId}>{item.categoryName || 'Deleted category'}</SelectItem>
                              )}
                            </SelectContent>
                          </Select>
                        )}
                      />
                      <button
                        type="button"
                        onClick={() => setShowCategories(true)}
                        className="py-1.5 text-xs font-medium text-primary hover:underline"
                      >
                        + Add or remove categories
                      </button>
                      {isUntouchedOther && (
                        <p className="mt-1 text-[11px] italic text-muted-foreground">
                          Default — change if a specific category fits
                        </p>
                      )}
                    </div>
                    {/* Mode toggle — kg / pieces. Spans both unit columns on
                        the 4-col grid by stacking above the mode-specific
                        inputs below. */}
                    <div className="col-span-2 sm:col-span-2 flex items-center gap-2 text-xs">
                      <span className="text-muted-foreground">Charge</span>
                      <Controller
                        control={control}
                        name={`items.${i}.pricingMode`}
                        render={({ field: f }) => (
                          <Select
                            value={f.value ?? 'per_kg'}
                            onValueChange={(v) => {
                              const next = v as 'per_kg' | 'per_piece';
                              f.onChange(next);
                              if (next === 'per_piece') {
                                // Switching INTO per_piece: zero out kg-side
                                // fields so kgUsed rollups & summing readers
                                // exclude this item. Also clear the
                                // flyerWeightKg override (stale data from
                                // the previous mode).
                                setValue(`items.${i}.weightKg`, 0);
                                setValue(`items.${i}.ratePerKg`, 0);
                                setValue(`items.${i}.flyerWeightKg`, undefined);
                                setValue(`items.${i}.pieceCount`, 1);
                                setValue(`items.${i}.ratePerPiece`, 0);
                                setValue(`items.${i}.flyerRatePerPiece`, 0);
                                setValue(`items.${i}.flyerPieceCount`, undefined);
                                setValue(`items.${i}.subtotal`, 0);
                              } else {
                                // Switching INTO per_kg: clear per-piece-
                                // only fields (including flyerPieceCount)
                                // and restore the category's default rate
                                // so the row passes validation.
                                const cat = categories.find((c) => c.id === item?.categoryId);
                                setValue(`items.${i}.pieceCount`, 0);
                                setValue(`items.${i}.ratePerPiece`, 0);
                                setValue(`items.${i}.flyerRatePerPiece`, 0);
                                setValue(`items.${i}.flyerPieceCount`, undefined);
                                setValue(`items.${i}.weightKg`, 0);
                                setValue(`items.${i}.ratePerKg`, cat?.defaultRatePerKg ?? 0);
                                setValue(`items.${i}.flyerWeightKg`, undefined);
                                setValue(`items.${i}.subtotal`, 0);
                              }
                            }}
                          >
                            <SelectTrigger className="h-8 w-[8.5rem] text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="per_kg">per kg</SelectItem>
                              <SelectItem value="per_piece">per piece</SelectItem>
                            </SelectContent>
                          </Select>
                        )}
                      />
                    </div>
                    {item?.pricingMode === 'per_piece' ? (
                      <>
                        <Input
                          type="number"
                          step="1"
                          min={1}
                          inputMode="numeric"
                          placeholder="pieces"
                          aria-invalid={!!itemError?.pieceCount || undefined}
                          className={cn(
                            itemError?.pieceCount && 'border-destructive focus:border-destructive',
                          )}
                          {...register(`items.${i}.pieceCount`, {
                            onChange: (e) => {
                              const p = Number(e.target.value) || 0;
                              const r = Number(watch(`items.${i}.ratePerPiece`)) || 0;
                              setValue(`items.${i}.subtotal`, +(p * r).toFixed(2));
                            },
                          })}
                        />
                        <Input
                          type="number"
                          step="any"
                          min={0}
                          inputMode="decimal"
                          placeholder="THB/piece"
                          aria-invalid={!!itemError?.ratePerPiece || undefined}
                          className={cn(
                            itemError?.ratePerPiece && 'border-destructive focus:border-destructive',
                          )}
                          {...register(`items.${i}.ratePerPiece`, {
                            onChange: (e) => {
                              const r = Number(e.target.value) || 0;
                              const p = Number(watch(`items.${i}.pieceCount`)) || 0;
                              setValue(`items.${i}.subtotal`, +(p * r).toFixed(2));
                            },
                          })}
                        />
                        {/* Single-flyer pieces holder. Only shown with
                            0/1 flyer; with 2+ flyers the per-flyer
                            allocation grid below replaces it. Blank = same
                            as customer pieces (placeholder shows the
                            fallback). Flyer payout only — not the subtotal. */}
                        {!multiFlyer && (
                          <div className="col-span-2 sm:col-span-2 space-y-0.5">
                            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                              Flyer pcs (optional)
                            </span>
                            <Input
                              type="number"
                              step="1"
                              min={0}
                              inputMode="numeric"
                              placeholder={`Same as customer (${Number(item?.pieceCount) || 0})`}
                              {...register(`items.${i}.flyerPieceCount`, {
                                // Blank → undefined so getFlyerPieceCount
                                // falls back to customer pieceCount. Any
                                // typed digit becomes a Number.
                                setValueAs: (v) =>
                                  v === '' || v == null ? undefined : Number(v),
                              })}
                            />
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <Input
                          type="number"
                          step="any"
                          min={0}
                          inputMode="decimal"
                          placeholder="kg"
                          aria-invalid={!!itemError?.weightKg || undefined}
                          className={cn(
                            itemError?.weightKg && 'border-destructive focus:border-destructive',
                          )}
                          {...register(`items.${i}.weightKg`, {
                            onChange: (e) => {
                              const w = Number(e.target.value) || 0;
                              const r = Number(watch(`items.${i}.ratePerKg`)) || 0;
                              setValue(`items.${i}.subtotal`, +(w * r).toFixed(2));
                            },
                          })}
                        />
                        <Input
                          type="number"
                          step="any"
                          min={0}
                          inputMode="decimal"
                          placeholder="THB/kg"
                          aria-invalid={!!itemError?.ratePerKg || undefined}
                          className={cn(
                            itemError?.ratePerKg && 'border-destructive focus:border-destructive',
                          )}
                          {...register(`items.${i}.ratePerKg`, {
                            onChange: (e) => {
                              const r = Number(e.target.value) || 0;
                              const w = Number(watch(`items.${i}.weightKg`)) || 0;
                              setValue(`items.${i}.subtotal`, +(w * r).toFixed(2));
                            },
                          })}
                        />
                        {/* Single-flyer kg holder. Only shown with 0/1
                            flyer; with 2+ flyers the per-flyer allocation
                            grid below replaces it. Blank = same as customer
                            kg (placeholder shows the fallback). Flyer payout
                            + capacity only — not the customer subtotal. */}
                        {!multiFlyer && (
                          <div className="col-span-2 sm:col-span-2 space-y-0.5">
                            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                              Flyer kg (optional)
                            </span>
                            <Input
                              type="number"
                              step="any"
                              min={0}
                              inputMode="decimal"
                              placeholder={`Same as customer (${Number(item?.weightKg) || 0})`}
                              {...register(`items.${i}.flyerWeightKg`, {
                                // Blank → undefined so getFlyerWeightKg
                                // falls back to customer weightKg.
                                setValueAs: (v) =>
                                  v === '' || v == null ? undefined : Number(v),
                              })}
                            />
                          </div>
                        )}
                      </>
                    )}
                  </div>
                  {/* Multi-flyer allocation grid — one input per assigned
                      flyer. Blank ⇒ that flyer carries 0 of this item.
                      Splits are independent of customer qty (no
                      sum-to-customer check). Only shown with 2+ flyers. */}
                  {multiFlyer && (
                    <div className="space-y-1.5 rounded-md bg-muted/30 px-2.5 py-2">
                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        Allocate to flyers ({item?.pricingMode === 'per_piece' ? 'pcs' : 'kg'})
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {pickedFlyers.map((pf) => {
                          const isPiece = item?.pricingMode === 'per_piece';
                          const entry = (item?.flyerSplits ?? []).find(
                            (s) => s.flyerId === pf.flyerId,
                          );
                          const val = isPiece ? entry?.pieceCount : entry?.weightKg;
                          return (
                            <label key={pf.flyerId} className="space-y-0.5">
                              <span className="block truncate text-xs text-muted-foreground">
                                {pf.flyerName.split(' ')[0]}
                              </span>
                              <Input
                                type="number"
                                step={isPiece ? '1' : 'any'}
                                min={0}
                                inputMode={isPiece ? 'numeric' : 'decimal'}
                                placeholder="0"
                                value={val ?? ''}
                                onChange={(e) => {
                                  const v = e.target.value === '' ? undefined : Number(e.target.value);
                                  setItemSplit(
                                    i,
                                    pf.flyerId,
                                    isPiece ? { pieceCount: v } : { weightKg: v },
                                  );
                                }}
                              />
                            </label>
                          );
                        })}
                      </div>
                      {/* Billed-vs-paid line — informational. Surfaces the
                          margin: customer (billed) qty vs the summed flyer
                          (paid) portions. A mismatch is the intended "bill
                          more, pay flyers less" lever, NOT an error — no
                          validation, never blocks save. */}
                      {(() => {
                        const isPiece = item?.pricingMode === 'per_piece';
                        const splits = item?.flyerSplits ?? [];
                        const billedQty = isPiece
                          ? Number(item?.pieceCount) || 0
                          : Number(item?.weightKg) || 0;
                        const paidQty = splits.reduce(
                          (s, sp) =>
                            s + (isPiece ? Number(sp.pieceCount) || 0 : Number(sp.weightKg) || 0),
                          0,
                        );
                        const unit = isPiece ? 'pcs' : 'kg';
                        return (
                          <p className="text-[11px] text-muted-foreground">
                            billed {billedQty} {unit} · flyers {paidQty} {unit}
                          </p>
                        );
                      })()}
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2 text-sm">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className="font-medium tabular-nums">{fmtMoney(item?.subtotal)}</span>
                  </div>
                  {/* Per-item validation errors. Messages now name the field
                      (e.g. "Category is required") so the joined output is
                      self-labeling — no manual prefix needed. */}
                  {itemError && (() => {
                    const msgs = [
                      itemError.description?.message,
                      itemError.categoryId?.message,
                      itemError.weightKg?.message,
                      itemError.ratePerKg?.message,
                      itemError.pieceCount?.message,
                      itemError.ratePerPiece?.message,
                      itemError.flyerRatePerPiece?.message,
                    ].filter(Boolean);
                    return msgs.length ? (
                      <p className="text-xs text-destructive">{msgs.join(' · ')}</p>
                    ) : null;
                  })()}
                </div>
              );
            })}
          </div>

          {/* Top-level items errors (e.g. "Add at least one item"). */}
          {errors.items && typeof (errors.items as { message?: unknown }).message === 'string' && (
            <p className="mt-2 text-xs text-destructive">
              {(errors.items as { message: string }).message}
            </p>
          )}

          {!!items.fields.length && (
            <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-sm">
              <span className="text-muted-foreground">Total {fmtKg(totalWeight)}</span>
              <span className="text-lg font-semibold tabular-nums">{fmtMoney(totalAmount)}</span>
            </div>
          )}
        </section>

        {/* --- 3. Flyers --- */}
        <section className="card-soft p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Assign flyers</h2>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={addAssignment}
              // Gate on item PRESENCE, not on order weight. A per-piece-
              // only order has totalWeight === 0 by design (per-piece
              // items carry no kg) but is still validly assignable —
              // we just pay per piece instead of per kg. The button stays
              // disabled when there are no flyers AT ALL or no items yet
              // to assign; otherwise it's enabled regardless of unit mix.
              disabled={!flyers.length || items.fields.length === 0}
            >
              <Plus /> Add flyer
            </Button>
          </div>

          {!flyers.length && (
            <p className="rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
              No upcoming flyers — add one from the Flyers page first.
            </p>
          )}

          <div className="space-y-3">
            {assignments.fields.map((field, i) => {
              const a = watchedAssignments[i];
              const flyer = flyers.find((f) => f.id === a?.flyerId);
              const flyerRemaining = flyer
                ? flyer.kgAvailable - flyer.kgUsed + (savedKg.get(flyer.id) ?? 0)
                : 0;
              const assignmentError = errors.flyerAssignments?.[i];
              const flyerInvalid =
                !!assignmentError && !Array.isArray(assignmentError) && !!assignmentError.flyerId;

              // Per-kg category rows — THIS FLYER'S kg per category, via
              // groupItemsByCategoryFlyerKg scoped to a.flyerId (per-item
              // per-flyer split). In a split order each assignment shows
              // only its own flyer's portion; legacy orders fall back to
              // the single quantity. Drives the breakdown display + rate
              // inputs in this block.
              const rows = groupItemsByCategoryFlyerKg(watchedItems as OrderItem[], a?.flyerId ?? '');
              const rates = a?.categoryRates ?? [];
              const rateByCategoryId = new Map(rates.map((cr) => [cr.categoryId, cr.ratePerKg]));

              // Per-piece item rows. One row per per-piece item in the
              // order, regardless of category. Indexed by item position
              // so setValue can write back to items[idx].flyerRatePerPiece.
              const perPieceRows = watchedItems
                .map((it, idx) => ({ it, idx }))
                .filter(({ it }) => it.pricingMode === 'per_piece');

              // Live payout for this assignment — single source of truth via
              // calcAssignmentPayout (scoped to a.flyerId internally), so it
              // stays fresh whether a category rate, a per-piece rate, or an
              // item-split quantity changed. The canonical value is
              // recomputed at submit.
              const livePayout = calcAssignmentPayout(
                a as FlyerAssignment,
                watchedItems as OrderItem[],
              );

              // THIS FLYER'S flown kg, for the capacity-left hint. Σ of
              // their per-item splits (per-piece items contribute 0).
              const flyerFlownKg = calcTotalFlyerWeight(
                watchedItems as OrderItem[],
                a?.flyerId ?? '',
              );

              /** Upsert one category's rate. The live payout + profit
                  preview recompute via calcAssignmentPayout on re-render;
                  the canonical payoutAmount/flyerWeightKg are set at submit. */
              const setRowRate = (categoryId: string, ratePerKg: number) => {
                const next = [...(a?.categoryRates ?? [])];
                const idx = next.findIndex((cr) => cr.categoryId === categoryId);
                if (idx >= 0) next[idx] = { categoryId, ratePerKg };
                else next.push({ categoryId, ratePerKg });
                setValue(`flyerAssignments.${i}.categoryRates`, next, { shouldDirty: true });
              };

              /** Write THIS FLYER'S per-piece rate. Multi-flyer: into the
                  per-flyer split entry (items[idx].flyerSplits[a.flyerId]
                  .ratePerPiece) so flyer A and B are independent. Single-
                  flyer: the legacy item-level holder (materialized into the
                  split's ratePerPiece at submit). Live payout recomputes via
                  calcAssignmentPayout on re-render. */
              const setPieceRate = (itemIdx: number, ratePerPiece: number) => {
                if (multiFlyer) {
                  setItemSplit(itemIdx, a?.flyerId ?? '', { ratePerPiece });
                } else {
                  setValue(`items.${itemIdx}.flyerRatePerPiece`, ratePerPiece, { shouldDirty: true });
                }
              };

              return (
                <div
                  key={field.id}
                  ref={(el) => {
                    flyerRowRefs.current[i] = el;
                  }}
                  className="space-y-3 rounded-lg border border-border p-3"
                >
                  <div className="flex items-start gap-2">
                    <div className="flex-1">
                      <Controller
                        control={control}
                        name={`flyerAssignments.${i}.flyerId`}
                        render={({ field: f }) => (
                          <Select
                            value={f.value}
                            onValueChange={(v) => {
                              const fl = flyers.find((x) => x.id === v);
                              if (!fl) return;
                              f.onChange(fl.id);
                              setValue(`flyerAssignments.${i}.flyerId`, fl.id);
                              setValue(`flyerAssignments.${i}.flyerName`, fl.name);
                              setValue(`flyerAssignments.${i}.weightKg`, totalWeight);
                              // Prefill every PER-KG category row with the
                              // flyer's flat ratePerKg as a starting point.
                              // Seeded from the customer category set so a
                              // row exists for every category in the order.
                              // Per-piece items get no prefill — owner types
                              // the flyer-piece rate fresh. payoutAmount +
                              // flyerWeightKg + per-flyer splits are derived
                              // (live calc now, canonical at submit; the sync
                              // effect seeds splits once a 2nd flyer is picked).
                              const seeded = groupItemsByCategory(
                                watchedItems as OrderItem[],
                              ).map((g) => ({ categoryId: g.categoryId, ratePerKg: fl.ratePerKg }));
                              setValue(`flyerAssignments.${i}.categoryRates`, seeded);
                            }}
                          >
                            <SelectTrigger
                              aria-invalid={flyerInvalid || undefined}
                              className={cn(
                                flyerInvalid &&
                                  'border-destructive ring-2 ring-destructive/20 focus:border-destructive',
                              )}
                            >
                              <SelectValue placeholder="Choose flyer" />
                            </SelectTrigger>
                            <SelectContent>
                              {flyers.map((fl) => (
                                <SelectItem key={fl.id} value={fl.id}>
                                  {fl.name} · {ROUTE_LABELS[fl.route]} · {dayjs(toDate(fl.flightDate)).format('D MMM')} · {(fl.kgAvailable - fl.kgUsed + (savedKg.get(fl.id) ?? 0)).toFixed(1)}kg left
                                </SelectItem>
                              ))}
                              {/* Flyer record was deleted: keep showing the name. */}
                              {a?.flyerId && !flyer && (
                                <SelectItem value={a.flyerId}>{a.flyerName || 'Deleted flyer'}</SelectItem>
                              )}
                            </SelectContent>
                          </Select>
                        )}
                      />
                    </div>
                    <Button type="button" variant="ghost" size="icon-sm" onClick={() => assignments.remove(i)} aria-label="Remove">
                      <Trash2 />
                    </Button>
                  </div>

                  {/* Capacity-left hint. Compares THIS FLYER'S flown kg
                      (Σ of their per-item splits — what's about to feed
                      their kgUsed) against flyer.kgAvailable - kgUsed.
                      The parenthetic shows the flown kg when it differs
                      from the customer total (a split or a "pay less"
                      override is in play). */}
                  {flyer && (
                    <p
                      className={cn(
                        'text-xs',
                        flyerFlownKg > flyerRemaining ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      Capacity left: {flyerRemaining.toFixed(1)} kg
                      {Math.abs(flyerFlownKg - totalWeight) > 0.005 && (
                        <span className="text-muted-foreground">
                          {' '}· this flyer {flyerFlownKg.toFixed(1)} kg
                        </span>
                      )}
                    </p>
                  )}

                  {/* Per-category rate rows. One row per unique category
                      in the order's PER-KG items (per-piece items are
                      excluded — they get their own block below). Rate
                      input is editable; kg is the category's total in the
                      order (read-only); subtotal = kg × rate. */}
                  {rows.length === 0 && perPieceRows.length === 0 ? (
                    <p className="rounded-md bg-muted/30 p-2 text-xs text-muted-foreground">
                      Add items above to set rates for this flyer.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {rows.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="grid grid-cols-[1fr_5rem_5rem] items-center gap-2 px-1 text-xs text-muted-foreground">
                            <span>Category</span>
                            <span className="text-right">฿/kg</span>
                            <span className="text-right">Subtotal</span>
                          </div>
                          {rows.map((row) => {
                            const rate = rateByCategoryId.get(row.categoryId) ?? 0;
                            const subtotal = row.weightKg * rate;
                            return (
                              <div
                                key={row.categoryId}
                                className="grid grid-cols-[1fr_5rem_5rem] items-center gap-2"
                              >
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium">{row.categoryName}</div>
                                  <div className="text-xs text-muted-foreground">
                                    {fmtKg(row.weightKg)}
                                    {/* e.g. an item in a new category was added after the flyer was picked */}
                                    {!rate && row.weightKg > 0 && (
                                      <span className="text-destructive"> · no flyer rate yet</span>
                                    )}
                                  </div>
                                </div>
                                <Input
                                  type="number"
                                  step="any"
                                  min={0}
                                  inputMode="decimal"
                                  placeholder="0"
                                  className="h-9 text-right tabular-nums"
                                  value={rate || ''}
                                  onChange={(e) => setRowRate(row.categoryId, Number(e.target.value) || 0)}
                                />
                                <span className="text-right text-sm tabular-nums">{fmtMoney(subtotal)}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Per-piece item rows. One row per per-piece item
                          in the order — flyer rate is typed FRESH (no
                          prefill). Input writes to items[idx].
                          flyerRatePerPiece. The displayed count is the
                          FLYER piece count via getFlyerPieceCount
                          (fallback to customer pieceCount). Subtotal =
                          flyer pieces × flyer rate. */}
                      {perPieceRows.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="grid grid-cols-[1fr_5rem_5rem] items-center gap-2 px-1 text-xs text-muted-foreground">
                            <span>Per-piece item</span>
                            <span className="text-right">฿/piece</span>
                            <span className="text-right">Subtotal</span>
                          </div>
                          {perPieceRows.map(({ it, idx }) => {
                            const rate = getFlyerPieceRate(it as OrderItem, a?.flyerId ?? '');
                            const flyerCount = getFlyerPieceCount(it as OrderItem, a?.flyerId ?? '');
                            const subtotal = flyerCount * rate;
                            return (
                              <div
                                key={`piece-${idx}`}
                                className="grid grid-cols-[1fr_5rem_5rem] items-center gap-2"
                              >
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium">
                                    {it.description || '(unnamed)'}
                                  </div>
                                  <div className="text-xs text-muted-foreground">
                                    {flyerCount} {flyerCount === 1 ? 'piece' : 'pieces'} flown
                                  </div>
                                </div>
                                <Input
                                  type="number"
                                  step="any"
                                  min={0}
                                  inputMode="decimal"
                                  placeholder="0"
                                  className="h-9 text-right tabular-nums"
                                  value={rate || ''}
                                  onChange={(e) => setPieceRate(idx, Number(e.target.value) || 0)}
                                />
                                <span className="text-right text-sm tabular-nums">{fmtMoney(subtotal)}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  <Separator />
                  <div className="flex items-center justify-end gap-2 text-sm">
                    <span className="text-muted-foreground">Payout</span>
                    <span className="font-medium tabular-nums">{fmtMoney(livePayout)}</span>
                  </div>

                  {/* Validation errors — only flyerId stays as a top-level
                      assignment field (weight + rates are derived, not
                      user-typed at the assignment level). */}
                  {assignmentError && !Array.isArray(assignmentError) && assignmentError.flyerId?.message && (
                    <p className="text-xs text-destructive">{assignmentError.flyerId.message}</p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Top-level assignment errors (e.g. refine: weight exceeds items). */}
          {errors.flyerAssignments && typeof (errors.flyerAssignments as { message?: unknown }).message === 'string' && (
            <p className="mt-2 text-xs text-destructive">
              {(errors.flyerAssignments as { message: string }).message}
            </p>
          )}
        </section>

        {/* --- 4. Profit preview --- */}
        <section className="card-soft p-5">
          <h2 className="mb-3 text-sm font-semibold">Profit preview</h2>
          <dl className="space-y-1.5 text-sm">
            <Row label="Revenue" value={<MoneyDisplay amount={totalAmount} />} />
            <Row label="Payout" value={<MoneyDisplay amount={-totalPayout} signed />} />
            <Separator className="my-2" />
            <Row
              label="Profit"
              value={<MoneyDisplay amount={profit} signed className="text-base font-semibold" />}
              strong
            />
          </dl>
        </section>

        {/* --- 5. Payment methods --- */}
        <section className="card-soft p-5">
          <h2 className="mb-1 text-sm font-semibold">Payment methods shown to customer</h2>
          <p className="mb-3 text-xs text-muted-foreground">Toggle which methods appear on the tracking page.</p>
          <div className="space-y-2">
            {settings.payment.methods.length === 0 && (
              <p className="rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
                No payment methods configured. Add some in Settings → Payment.
              </p>
            )}
            {settings.payment.methods.map((m) => {
              const enabled = (watch('enabledMethodIds') ?? []).includes(m.id);
              return (
                <label key={m.id} className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3">
                  <Checkbox
                    checked={enabled}
                    onCheckedChange={(v) => {
                      const cur = watch('enabledMethodIds') ?? [];
                      setValue(
                        'enabledMethodIds',
                        v ? [...cur, m.id] : cur.filter((x) => x !== m.id),
                      );
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{m.label}</div>
                    <div className="text-xs text-muted-foreground">{m.accountName} · {m.accountNumber}</div>
                  </div>
                  {!m.isActive && <span className="status-pill bg-muted text-muted-foreground">Inactive</span>}
                </label>
              );
            })}
          </div>
        </section>

        <section className="card-soft p-5">
          <h2 className="mb-3 text-sm font-semibold">Notes (optional)</h2>
          <Textarea rows={2} placeholder="Internal notes (not shown to customer)" {...register('notes')} />
        </section>

        {/*
          Sticky submit footer. On mobile it sits exactly above the bottom tab
          bar (h-16 + safe-area-inset-bottom). On desktop the tab bar is gone,
          so it pins to the very bottom.
        */}
        <div className="fixed inset-x-0 z-30 border-t border-border bg-background/95 p-3 backdrop-blur bottom-[calc(4rem+var(--sa-bottom))] lg:bottom-0 lg:left-60 lg:pl-8">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-1">
            <div className="text-xs text-muted-foreground">
              {fmtKg(totalWeight)} · <span className="font-semibold text-foreground">{fmtMoney(totalAmount)}</span>
            </div>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? 'Saving…' : order ? 'Save changes' : 'Create order'}
            </Button>
          </div>
        </div>
      </form>

      <Dialog open={!!pendingEdit} onOpenChange={(o) => !o && setPendingEdit(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Check before saving</DialogTitle>
          </DialogHeader>
          <ul className="space-y-2 text-sm">
            {pendingEdit?.warnings.map((w, i) => (
              <li key={i} className="rounded-lg border border-border bg-muted/40 p-3">
                {warningText(w)}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setPendingEdit(null)}>Keep editing</Button>
            <Button
              type="button"
              disabled={update.isPending}
              onClick={() => pendingEdit && saveEdit(pendingEdit.input)}
            >
              {update.isPending ? 'Saving…' : 'Save anyway'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Kept outside the order <form>: React submit events bubble through
          portals, so saving a category in there would submit the order. */}
      <Dialog open={showCategories} onOpenChange={setShowCategories}>
        <DialogContent className="max-h-[85svh] overflow-y-auto" aria-describedby={undefined}>
          <DialogTitle className="sr-only">Categories</DialogTitle>
          <div className="pt-4">
            <CategoriesPage />
          </div>
          <Button type="button" variant="outline" onClick={() => setShowCategories(false)}>
            Back to order
          </Button>
        </DialogContent>
      </Dialog>

      <CustomerFormSheet
        open={showNewCustomer}
        customer={null}
        onClose={() => setShowNewCustomer(false)}
        onCreated={(id, name) => {
          setValue('customerId', id);
          setValue('customerName', name);
          // Don't leave the previous customer's phone on the order. The
          // edit transaction fills in the real one from the customer record.
          if (order) setValue('customerPhone', '');
          setShowNewCustomer(false);
        }}
      />
    </div>
  );
}

function warningText(w: EditWarning): string {
  switch (w.kind) {
    case 'paid_total':
      return `This order is already paid. The total changes from ${fmtMoney(w.from)} to ${fmtMoney(w.to)}, and the receipt will show the new amount.`;
    case 'proof_total':
      return `The customer already sent a payment proof. The total changes from ${fmtMoney(w.from)} to ${fmtMoney(w.to)}.`;
    case 'flyer_paid':
      return `${w.flyerName} was already paid ${fmtMoney(w.from)}. Their pay for this order becomes ${fmtMoney(w.to)} and stays marked as paid.`;
    case 'flyer_removed':
      return `${w.flyerName} was already paid ${fmtMoney(w.from)}. Removing them erases that payout from this order.`;
  }
}

function Row({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className={cn('text-muted-foreground', strong && 'font-medium text-foreground')}>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

/** Customer combobox: search-as-you-type, popover-of-matches, keyboard navigable. */
function CustomerPicker({
  customers,
  value,
  onSelect,
}: {
  customers: { id: string; name: string; phone: string; type: string }[];
  value: string;
  onSelect: (c: { id: string; name: string; phone: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const selected = customers.find((c) => c.id === value);
  const filtered = useMemo(() => {
    if (!search) return customers.slice(0, 20);
    const q = search.toLowerCase();
    return customers.filter((c) => c.name.toLowerCase().includes(q) || c.phone.includes(q)).slice(0, 20);
  }, [customers, search]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-10 w-full items-center justify-between rounded-lg border border-input bg-background px-3 text-sm shadow-sm hover:bg-secondary/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <User className="h-4 w-4 text-muted-foreground" />
            {selected ? (
              <span className="truncate"><span className="font-medium">{selected.name}</span> <span className="text-muted-foreground">· {selected.phone}</span></span>
            ) : (
              <span className="text-muted-foreground">Choose customer…</span>
            )}
          </span>
          <ChevronsUpDown className="h-4 w-4 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
        <div className="border-b border-border p-2">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              placeholder="Search by name or phone…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-9 pl-8"
            />
          </div>
        </div>
        <div className="max-h-72 overflow-y-auto p-1">
          {filtered.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">No matches.</p>
          ) : (
            filtered.map((c) => (
              <button
                type="button"
                key={c.id}
                onClick={() => {
                  onSelect(c);
                  setOpen(false);
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent',
                  c.id === value && 'bg-accent text-accent-foreground',
                )}
              >
                <div className="min-w-0">
                  <div className="truncate font-medium">{c.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{c.phone}</div>
                </div>
                {c.id === value && <Check className="h-4 w-4 text-primary" />}
              </button>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
