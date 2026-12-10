import { Charge, Lesson, Payment, PaymentAllocation, UUID } from './types';
import { Money } from './money';
import { getQuarterForDate } from './limit';
import { generateUUID } from './crypto';

const STORNO_REF_REGEX = /\[ref:([^\]]+)\]/;

/**
 * Extracts the original wplata Payment ID from a 'storno' payment,
 * checking reverses_payment_id first and falling back to [ref:<id>] in description.
 */
export function getReversedPaymentId(payment: Payment): UUID | undefined {
  if (payment.payment_type !== 'storno') return undefined;
  if (payment.reverses_payment_id) return payment.reverses_payment_id;
  const match = payment.description?.match(STORNO_REF_REGEX);
  return match ? match[1] : undefined;
}

/**
 * Returns IDs of all 'wplata' payments that have been cancelled by a 'storno' payment.
 */
export function getReversedPaymentIds(payments: Payment[]): Set<UUID> {
  const reversed = new Set<UUID>();
  for (const p of payments) {
    const revId = getReversedPaymentId(p);
    if (revId) reversed.add(revId);
  }
  return reversed;
}

/**
 * Returns IDs of active incoming payments ('wplata' not reversed by a 'storno').
 */
export function getActiveIncomingPaymentIds(payments: Payment[]): Set<UUID> {
  const reversed = getReversedPaymentIds(payments);
  const active = new Set<UUID>();
  for (const p of payments) {
    if (p.payment_type === 'wplata' && !reversed.has(p.id)) {
      active.add(p.id);
    }
  }
  return active;
}

export interface ChargeBalance {
  charge: Charge;
  allocatedAmount: number;
  remainingAmount: number;
  status: 'unpaid' | 'partial' | 'paid';
}

export interface ProposedAllocation {
  chargeId: UUID;
  amount: number;
}

export interface StudentFinancialSummary {
  studentId: UUID;
  totalCharges: number;
  totalPayments: number;
  debt: number;              // positive if owes money
  creditBalance: number;     // positive if has overpayment
  unpaidChargesCount: number;
}

/**
 * Calculates current balance and payment status for all charges of a student.
 */
export function getChargesBalance(
  charges: Charge[],
  allocations: PaymentAllocation[],
  payments?: Payment[],
  lessons?: Lesson[]
): Map<UUID, ChargeBalance> {
  const map = new Map<UUID, ChargeBalance>();
  const stornedChargeIds = new Set<UUID>();

  for (const c of charges) {
    const isStorno = c.amount <= 0 || !!c.reverses_charge_id;
    map.set(c.id, {
      charge: c,
      allocatedAmount: 0,
      remainingAmount: isStorno ? 0 : c.amount,
      status: isStorno ? 'paid' : 'unpaid'
    });
  }

  // Handle storno reversals: both the storno and the reversed charge have remainingAmount = 0
  for (const c of charges) {
    if (c.reverses_charge_id) {
      stornedChargeIds.add(c.reverses_charge_id);
      const reversed = map.get(c.reverses_charge_id);
      if (reversed) {
        reversed.remainingAmount = 0;
        reversed.status = 'paid';
      }
    }
  }

  const validPaymentIds = payments ? getActiveIncomingPaymentIds(payments) : null;

  for (const alloc of allocations) {
    if (validPaymentIds && !validPaymentIds.has(alloc.payment_id)) {
      // Ignore orphaned allocations whose payment does not exist
      continue;
    }
    const item = map.get(alloc.charge_id);
    if (item && item.charge.amount > 0 && !item.charge.reverses_charge_id && !stornedChargeIds.has(item.charge.id)) {
      item.allocatedAmount += alloc.amount;
      item.remainingAmount = Math.max(0, item.charge.amount - item.allocatedAmount);
      if (item.remainingAmount <= 0) {
        item.status = 'paid';
      } else {
        item.status = 'partial';
      }
    }
  }

  // Ensure cancelled or planned lessons with 0 allocated payments never produce unpaid debt
  if (lessons && lessons.length > 0) {
    const inactiveLessonIds = new Set(
      lessons
        .filter(l => l.status === 'cancelled_student' || l.status === 'cancelled_tutor' || l.status === 'planned')
        .map(l => l.id)
    );
    for (const item of map.values()) {
      if (item.charge.lesson_id && inactiveLessonIds.has(item.charge.lesson_id) && item.allocatedAmount === 0) {
        item.remainingAmount = 0;
        item.status = 'paid';
      }
    }
  }

  return map;
}

/**
 * Proposes FIFO allocation for a payment amount across unpaid charges.
 */
export function proposeFifoAllocation(
  paymentAmount: number,
  studentCharges: Charge[],
  existingAllocations: PaymentAllocation[],
  payments?: Payment[],
  lessons?: Lesson[]
): {
  allocations: ProposedAllocation[];
  allocatedTotal: number;
  creditOverpayment: number;
} {
  Money.assertInteger(paymentAmount);

  const balanceMap = getChargesBalance(studentCharges, existingAllocations, payments, lessons);

  // Filter charges with positive remainder, sorted by accrual_date ascending (FIFO - oldest first)
  const openCharges = Array.from(balanceMap.values())
    .filter(b => b.remainingAmount > 0 && b.charge.amount > 0)
    .sort((a, b) => a.charge.accrual_date.localeCompare(b.charge.accrual_date) || a.charge.created_at.localeCompare(b.charge.created_at));

  const result: ProposedAllocation[] = [];
  let remainingPayment = paymentAmount;

  for (const item of openCharges) {
    if (remainingPayment <= 0) break;

    const toAllocate = Math.min(remainingPayment, item.remainingAmount);
    result.push({
      chargeId: item.charge.id,
      amount: toAllocate
    });

    remainingPayment -= toAllocate;
  }

  return {
    allocations: result,
    allocatedTotal: paymentAmount - remainingPayment,
    creditOverpayment: remainingPayment
  };
}

export interface CreditPaymentSlice {
  payment: Payment;
  availableAmount: number;
}

export interface StudentCreditInfo {
  totalAvailableCredit: number;
  creditPayments: CreditPaymentSlice[];
}

export interface ProposedCreditAllocation {
  paymentId: UUID;
  paymentDate: string;
  paymentMethod: Payment['method'];
  chargeId: UUID;
  amount: number;
  isCrossQuarter: boolean;
}

export interface CreditAllocationProposal {
  allocations: ProposedCreditAllocation[];
  totalAllocatedFromCredit: number;
  remainingChargeAmount: number;
  remainingCreditAfter: number;
  hasCrossQuarterWarning: boolean;
}

/**
 * Computes unallocated credit (overpayment) slices for a student in FIFO order,
 * ignoring allocations tied to storned charges and deducting any refunds ('zwrot').
 */
export function getAvailableCreditPayments(
  studentId: UUID,
  payments: Payment[],
  allocations: PaymentAllocation[],
  charges: Charge[]
): StudentCreditInfo {
  const stornedChargeIds = new Set(
    charges.filter(c => c.reverses_charge_id).map(c => c.reverses_charge_id!)
  );
  const validChargeIds = new Set(
    charges
      .filter(c => c.amount > 0 && !c.reverses_charge_id && !stornedChargeIds.has(c.id))
      .map(c => c.id)
  );

  const reversedPaymentIds = getReversedPaymentIds(payments);

  const studentIncoming = payments
    .filter(p => p.student_id === studentId && p.payment_type === 'wplata' && !reversedPaymentIds.has(p.id))
    .sort((a, b) => a.received_date.localeCompare(b.received_date) || a.created_at.localeCompare(b.created_at));

  // Subtract actual refunds ('zwrot') and any unmatched/orphan 'storno' without a linked original payment
  let remainingRefunds = payments
    .filter(
      p => p.student_id === studentId &&
           (p.payment_type === 'zwrot' || (p.payment_type === 'storno' && !getReversedPaymentId(p)))
    )
    .reduce((sum, p) => sum + p.amount, 0);

  const creditPayments: CreditPaymentSlice[] = [];
  let totalAvailableCredit = 0;

  for (const p of studentIncoming) {
    const allocatedFromP = allocations
      .filter(a => a.payment_id === p.id && validChargeIds.has(a.charge_id))
      .reduce((sum, a) => sum + a.amount, 0);

    let unallocated = Math.max(0, p.amount - allocatedFromP);
    if (unallocated > 0 && remainingRefunds > 0) {
      const deductedByRefund = Math.min(unallocated, remainingRefunds);
      unallocated -= deductedByRefund;
      remainingRefunds -= deductedByRefund;
    }

    if (unallocated > 0) {
      creditPayments.push({ payment: p, availableAmount: unallocated });
      totalAvailableCredit += unallocated;
    }
  }

  return {
    totalAvailableCredit,
    creditPayments
  };
}

/**
 * Proposes FIFO allocations from a student's available credit to settle a specific charge.
 */
export function proposeCreditAllocationForCharge(
  targetCharge: Charge,
  payments: Payment[],
  allocations: PaymentAllocation[],
  charges: Charge[]
): CreditAllocationProposal {
  const validPaymentIds = getActiveIncomingPaymentIds(payments);
  const alreadyAllocated = allocations
    .filter(a => a.charge_id === targetCharge.id && validPaymentIds.has(a.payment_id))
    .reduce((sum, a) => sum + a.amount, 0);

  let needed = Math.max(0, targetCharge.amount - alreadyAllocated);
  const creditInfo = getAvailableCreditPayments(targetCharge.student_id, payments, allocations, charges);

  const proposedAllocs: ProposedCreditAllocation[] = [];
  let totalAllocatedFromCredit = 0;
  let hasCrossQuarterWarning = false;
  const chargeQuarter = getQuarterForDate(targetCharge.accrual_date);

  for (const slice of creditInfo.creditPayments) {
    if (needed <= 0) break;

    const take = Math.min(needed, slice.availableAmount);
    const paymentQuarter = getQuarterForDate(slice.payment.received_date);
    const isCrossQuarter =
      paymentQuarter.year !== chargeQuarter.year ||
      paymentQuarter.quarter !== chargeQuarter.quarter;

    if (isCrossQuarter) {
      hasCrossQuarterWarning = true;
    }

    proposedAllocs.push({
      paymentId: slice.payment.id,
      paymentDate: slice.payment.received_date,
      paymentMethod: slice.payment.method,
      chargeId: targetCharge.id,
      amount: take,
      isCrossQuarter
    });

    needed -= take;
    totalAllocatedFromCredit += take;
  }

  return {
    allocations: proposedAllocs,
    totalAllocatedFromCredit,
    remainingChargeAmount: needed,
    remainingCreditAfter: Math.max(0, creditInfo.totalAvailableCredit - totalAllocatedFromCredit),
    hasCrossQuarterWarning
  };
}

/**
 * Computes overall student financial summary: debt or credit balance.
 */
export function getStudentFinancialSummary(
  studentId: UUID,
  charges: Charge[],
  payments: Payment[]
): StudentFinancialSummary {
  const studentCharges = charges.filter(c => c.student_id === studentId);
  const studentPayments = payments.filter(p => p.student_id === studentId);

  const totalCharges = studentCharges.reduce((sum, c) => sum + c.amount, 0);
  const totalPayments = studentPayments.reduce((sum, p) => {
    return p.payment_type === 'wplata' ? sum + p.amount : sum - p.amount;
  }, 0);

  const diff = totalCharges - totalPayments;
  const debt = diff > 0 ? diff : 0;
  const creditBalance = diff < 0 ? Math.abs(diff) : 0;

  return {
    studentId,
    totalCharges,
    totalPayments,
    debt,
    creditBalance,
    unpaidChargesCount: 0 // can be enriched by caller
  };
}

/**
 * Pure domain helper to build an immutable 'storno' payment cancelling a mistaken 'wplata'.
 * Preserves original received_date and method so reports/PIT cashflow net cleanly to zero.
 */
export function buildCancelPaymentPayload(
  originalPayment: Payment,
  existingPayments: Payment[],
  reason: string = 'Błędna wpłata',
  nowIso: string = new Date().toISOString()
): { stornoPayment: Payment } {
  if (originalPayment.payment_type !== 'wplata') {
    throw new Error('Można anulować (wystornować) wyłącznie wpłatę.');
  }
  const reversedIds = getReversedPaymentIds(existingPayments);
  if (reversedIds.has(originalPayment.id)) {
    throw new Error('Ta wpłata została już wcześniej anulowana.');
  }

  const cleanReason = reason.trim() || 'Błędna wpłata';
  const stornoPayment: Payment = {
    id: generateUUID(),
    student_id: originalPayment.student_id,
    amount: originalPayment.amount,
    received_date: originalPayment.received_date,
    method: originalPayment.method,
    description: `Anulowanie wpłaty (${cleanReason}) [ref:${originalPayment.id}]`,
    payment_type: 'storno',
    reverses_payment_id: originalPayment.id,
    version: 1,
    created_at: nowIso,
    updated_at: nowIso
  };

  return { stornoPayment };
}

/**
 * Read-only integrity check that detects anomalies WITHOUT deleting any records.
 * Compares lesson charges strictly by lesson_id (allowing multiple identical lessons on the same day).
 */
export function detectFinancialAnomalies(
  charges: Charge[],
  payments: Payment[],
  allocations: PaymentAllocation[]
): string[] {
  const warnings: string[] = [];

  const stornedChargeIds = new Set(
    charges.filter(c => c.reverses_charge_id).map(c => c.reverses_charge_id!)
  );

  // 1. Detect multiple active positive 'lesson' charges for the SAME lesson_id
  const lessonChargeCounts = new Map<UUID, number>();
  for (const c of charges) {
    if (c.amount > 0 && !c.reverses_charge_id && !stornedChargeIds.has(c.id) && c.charge_type === 'lesson' && c.lesson_id) {
      lessonChargeCounts.set(c.lesson_id, (lessonChargeCounts.get(c.lesson_id) || 0) + 1);
    }
  }
  for (const [lessonId, count] of lessonChargeCounts.entries()) {
    if (count > 1) {
      warnings.push(`Wykryto ${count} aktywne naliczenia dla jednej lekcji (ID: ${lessonId.slice(0, 8)}). Sprawdź w Finansach lub wystornuj nadmiarowe.`);
    }
  }

  // 2. Detect orphaned allocations without deleting them
  const paymentIds = new Set(payments.map(p => p.id));
  const chargeIds = new Set(charges.map(c => c.id));
  let orphanCount = 0;
  for (const a of allocations) {
    if (!paymentIds.has(a.payment_id) || !chargeIds.has(a.charge_id)) {
      orphanCount++;
    }
  }
  if (orphanCount > 0) {
    warnings.push(`Wykryto ${orphanCount} powiązań płatności bez dopasowanej wpłaty lub należności (ignorowane w saldach).`);
  }

  return warnings;
}
