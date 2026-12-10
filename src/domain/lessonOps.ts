import { Lesson, Charge, Payment, PaymentAllocation, IncomeEntry, PaymentMethod, UUID, LessonStatus } from './types';
import { generateUUID } from './crypto';
import { deriveIncomeEntry } from './income';
import { assessCancellation, DEFAULT_CANCEL_POLICY } from './cancelPolicy';
import { getActiveIncomingPaymentIds, proposeCreditAllocationForCharge } from './allocation';

export interface CompleteAndPayPayload {
  isAlreadyPaid: boolean;
  updatedLesson: Lesson;
  newCharge: Charge | null;
  targetChargeId: UUID;
  creditAllocations: PaymentAllocation[];
  allocatedFromCredit: number;
  hasCrossQuarterWarning: boolean;
  newPayment: Payment | null;
  newAllocation: PaymentAllocation | null;
  newIncomeEntry: IncomeEntry | null;
  updatedIncomeEntry: IncomeEntry | null;
}

/**
 * Pure domain function to build complete and pay entities.
 * Guarantees:
 * 1. Prepayment-first settlement: when existingPayments is provided, consumes available
 *    prepayment credit (FIFO) before creating any new Payment. A new Payment is created
 *    ONLY for the remaining unpaid amount (> 0).
 * 2. Strict idempotency: if lesson charge is already 100% paid prior to this call,
 *    returns isAlreadyPaid: true and produces NO new payment/charge/allocations.
 * 3. Exactly 1 active charge per lesson (uses existing if already created, otherwise creates 1 new).
 * 4. Distinct income entry per lesson using lesson_id (supports multiple lessons per day for same student).
 */
export function buildCompleteAndPayPayload(
  lesson: Lesson,
  existingCharges: Charge[],
  existingAllocations: PaymentAllocation[],
  existingIncomeEntries: IncomeEntry[],
  todayStr: string,
  nextIncomeNumber: string,
  method: PaymentMethod = 'blik',
  nowIso: string = new Date().toISOString(),
  existingPayments?: Payment[]
): CompleteAndPayPayload {
  const lessonDate = lesson.start_at.slice(0, 10);
  const existingCharge = existingCharges.find(
    c => c.lesson_id === lesson.id &&
         c.charge_type === 'lesson' &&
         c.amount > 0 &&
         !existingCharges.some(sc => sc.reverses_charge_id === c.id)
  );

  // 1. Updated Lesson (only bump version if not already completed)
  const updatedLesson: Lesson = {
    ...lesson,
    status: 'completed',
    version: lesson.status === 'completed' ? lesson.version : lesson.version + 1,
    updated_at: nowIso
  };

  // 2. Check existing allocations prior to creating anything
  const activePaymentIds = existingPayments !== undefined ? getActiveIncomingPaymentIds(existingPayments) : null;
  const existingAllocatedBefore = existingCharge
    ? existingAllocations
        .filter(a => a.charge_id === existingCharge.id && (!activePaymentIds || activePaymentIds.has(a.payment_id)))
        .reduce((sum, a) => sum + a.amount, 0)
    : 0;

  if (existingCharge && existingAllocatedBefore >= existingCharge.amount) {
    return {
      isAlreadyPaid: true,
      updatedLesson,
      newCharge: null,
      targetChargeId: existingCharge.id,
      creditAllocations: [],
      allocatedFromCredit: 0,
      hasCrossQuarterWarning: false,
      newPayment: null,
      newAllocation: null,
      newIncomeEntry: null,
      updatedIncomeEntry: null
    };
  }

  // 3. Charge: use existing or create new
  let newCharge: Charge | null = null;
  let targetCharge: Charge;

  if (existingCharge) {
    targetCharge = existingCharge;
  } else {
    newCharge = {
      id: generateUUID(),
      student_id: lesson.student_id,
      lesson_id: lesson.id,
      amount: lesson.price_snapshot,
      accrual_date: lessonDate,
      charge_type: 'lesson',
      description: `Lekcja: ${lesson.subject}`,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };
    targetCharge = newCharge;
  }

  const allCharges = newCharge ? [...existingCharges, newCharge] : existingCharges;

  // 4. Consume available prepayment credit FIRST (when existingPayments is provided)
  const creditAllocations: PaymentAllocation[] = [];
  let allocatedFromCredit = 0;
  let hasCrossQuarterWarning = false;
  let remainingAmount = Math.max(0, targetCharge.amount - existingAllocatedBefore);

  if (existingPayments !== undefined && remainingAmount > 0) {
    const creditProposal = proposeCreditAllocationForCharge(
      targetCharge,
      existingPayments,
      existingAllocations,
      allCharges
    );

    for (const item of creditProposal.allocations) {
      creditAllocations.push({
        id: generateUUID(),
        payment_id: item.paymentId,
        charge_id: targetCharge.id,
        amount: item.amount,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      });
    }

    allocatedFromCredit = creditProposal.totalAllocatedFromCredit;
    hasCrossQuarterWarning = creditProposal.hasCrossQuarterWarning;
    remainingAmount = creditProposal.remainingChargeAmount;
  }

  // 5. Create new Payment + Allocation ONLY for the unpaid remainder (> 0)
  let newPayment: Payment | null = null;
  let newAllocation: PaymentAllocation | null = null;

  if (remainingAmount > 0) {
    newPayment = {
      id: generateUUID(),
      student_id: lesson.student_id,
      amount: remainingAmount,
      received_date: todayStr,
      method,
      description: `Płatność ${method.toUpperCase()} za lekcję z ${lessonDate}`,
      payment_type: 'wplata',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };

    newAllocation = {
      id: generateUUID(),
      payment_id: newPayment.id,
      charge_id: targetCharge.id,
      amount: remainingAmount,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };
  }

  // 6. Income Entry: find by charge_id or lesson_id first to support multiple lessons per day
  const existingIncome = existingIncomeEntries.find(
    e => (e.charge_id && e.charge_id === targetCharge.id) ||
         (e.lesson_id && e.lesson_id === lesson.id) ||
         (!e.lesson_id && e.service_date === lessonDate && e.student_id === lesson.student_id)
  );

  let newIncomeEntry: IncomeEntry | null = null;
  let updatedIncomeEntry: IncomeEntry | null = null;

  if (existingPayments !== undefined) {
    const combinedAllocations = [
      ...existingAllocations,
      ...creditAllocations,
      ...(newAllocation ? [newAllocation] : [])
    ];
    const combinedPayments = newPayment ? [...existingPayments, newPayment] : existingPayments;
    const derived = deriveIncomeEntry({
      charge: targetCharge,
      allocations: combinedAllocations,
      payments: combinedPayments,
      existingEntry: existingIncome || null,
      number: existingIncome?.number || nextIncomeNumber,
      nowIso
    });
    if (existingIncome) {
      updatedIncomeEntry = derived;
    } else {
      newIncomeEntry = derived;
    }
  } else {
    const totalReceived = existingAllocatedBefore + remainingAmount;
    const latestMethod = newPayment ? newPayment.method : (existingIncome?.method || method);
    if (!existingIncome) {
      newIncomeEntry = {
        id: generateUUID(),
        charge_id: targetCharge.id,
        number: nextIncomeNumber,
        service_date: lessonDate,
        accrual_date: lessonDate,
        student_id: lesson.student_id,
        lesson_id: lesson.id,
        service_type: lesson.subject || 'Lekcja matematyki',
        amount_due: targetCharge.amount,
        amount_received: totalReceived,
        received_date: totalReceived > 0 ? todayStr : undefined,
        method: latestMethod,
        status: totalReceived >= targetCharge.amount ? 'paid' : totalReceived > 0 ? 'partial' : 'unpaid',
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
    } else {
      updatedIncomeEntry = {
        ...existingIncome,
        charge_id: targetCharge.id,
        lesson_id: lesson.id,
        amount_due: targetCharge.amount,
        received_date: totalReceived > 0 ? todayStr : existingIncome.received_date,
        amount_received: totalReceived,
        method: latestMethod,
        status: totalReceived >= targetCharge.amount ? 'paid' : totalReceived > 0 ? 'partial' : 'unpaid',
        version: existingIncome.version + 1,
        updated_at: nowIso
      };
    }
  }

  return {
    isAlreadyPaid: false,
    updatedLesson,
    newCharge,
    targetChargeId: targetCharge.id,
    creditAllocations,
    allocatedFromCredit,
    hasCrossQuarterWarning,
    newPayment,
    newAllocation,
    newIncomeEntry,
    updatedIncomeEntry
  };
}

export interface LessonStatusChangePayload {
  updatedLesson: Lesson;
  stornoCharges: Charge[];
  updatedIncomeEntries: IncomeEntry[];
  newCancellationCharge: Charge | null;
  newCancellationIncomeEntry: IncomeEntry | null;
}

/**
 * Pure domain function to handle lesson status transitions:
 * 1. Restoring to 'planned' or cancelling ('cancelled_student' / 'cancelled_tutor'):
 *    - Stornos ALL active, positive charges for this lesson ('lesson' and 'paid_cancellation'),
 *      INCLUDING previously paid/prepayment-allocated charges so prepaid funds automatically return
 *      to the student's credit wallet (getAvailableCreditPayments ignores allocations to storned charges),
 *      and zeroes out linked income entries (amount_due: 0, amount_received: 0, received_date: undefined).
 *    - Cancelled lessons ('cancelled_student' / 'cancelled_tutor') NEVER create a fee or debt.
 * 2. Changing to 'no_show' (explicitly 100% paid student absence):
 *    - Stornos any active 'lesson' charge first (returning allocated prepayments if any).
 *    - Assesses 'paid_cancellation' fee only if no active cancellation charge exists yet.
 * 3. Immutable financial history: never mutates or deletes existing financial records; uses storno entries.
 */
export function buildLessonStatusChangePayload(
  lesson: Lesson,
  targetStatus: LessonStatus,
  existingCharges: Charge[],
  _existingAllocations: PaymentAllocation[],
  existingIncomeEntries: IncomeEntry[],
  options?: {
    note?: string;
    nowIso?: string;
    nextIncomeNumber?: string;
  }
): LessonStatusChangePayload {
  const nowIso = options?.nowIso || new Date().toISOString();
  const note = options?.note;

  const updatedLesson: Lesson = {
    ...lesson,
    status: targetStatus,
    notes: note ? `${lesson.notes ? lesson.notes + '\n' : ''}${note}` : lesson.notes,
    version: lesson.version + 1,
    updated_at: nowIso
  };

  const stornoCharges: Charge[] = [];
  const updatedIncomeEntries: IncomeEntry[] = [];
  const updatedIncomeIds = new Set<string>();
  let newCancellationCharge: Charge | null = null;
  let newCancellationIncomeEntry: IncomeEntry | null = null;

  const stornoActiveCharges = (chargeTypes: Array<Charge['charge_type']>, prefix: string) => {
    const activeCharges = existingCharges.filter(
      c => c.lesson_id === lesson.id &&
           chargeTypes.includes(c.charge_type) &&
           c.amount > 0 &&
           !existingCharges.some(sc => sc.reverses_charge_id === c.id)
    );

    for (const ch of activeCharges) {
      stornoCharges.push({
        id: generateUUID(),
        student_id: ch.student_id,
        lesson_id: lesson.id,
        amount: -ch.amount,
        accrual_date: ch.accrual_date,
        charge_type: ch.charge_type,
        reverses_charge_id: ch.id,
        description: `${prefix}${ch.description || (ch.charge_type === 'paid_cancellation' ? 'Opłata za odwołanie' : 'Lekcja')}`,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      });

      const matchingIncomes = existingIncomeEntries.filter(
        e => (e.charge_id === ch.id || (!e.charge_id && e.lesson_id === lesson.id)) &&
             (e.amount_due > 0 || e.amount_received > 0 || e.status !== 'paid')
      );
      for (const inc of matchingIncomes) {
        if (updatedIncomeIds.has(inc.id)) continue;
        updatedIncomeIds.add(inc.id);
        updatedIncomeEntries.push({
          ...inc,
          amount_due: 0,
          amount_received: 0,
          received_date: undefined,
          status: 'paid',
          version: inc.version + 1,
          updated_at: nowIso
        });
      }
    }
  };

  // 1. Transitioning to 'planned' or regular cancellation ('cancelled_student' / 'cancelled_tutor'):
  //    Always storno any active 'lesson' and 'paid_cancellation' charges and NEVER create a fee.
  if (targetStatus === 'planned' || targetStatus === 'cancelled_student' || targetStatus === 'cancelled_tutor') {
    const prefix = targetStatus === 'planned' ? 'Storno: ' : 'Storno odwołanej lekcji: ';
    stornoActiveCharges(['paid_cancellation', 'lesson'], prefix);
  }

  // 2. Transitioning to explicit 'no_show' (100% odpłatna nieobecność ucznia):
  if (targetStatus === 'no_show') {
    stornoActiveCharges(['lesson'], 'Storno odwołanej lekcji: ');

    const hasActiveCancelCharge = existingCharges.some(
      c => c.lesson_id === lesson.id &&
           c.charge_type === 'paid_cancellation' &&
           c.amount > 0 &&
           !existingCharges.some(sc => sc.reverses_charge_id === c.id)
    );
    if (!hasActiveCancelCharge) {
      const assessment = assessCancellation(lesson, nowIso, DEFAULT_CANCEL_POLICY, true);
      if (!assessment.isFree && assessment.feeGrosze > 0) {
        newCancellationCharge = {
          id: generateUUID(),
          student_id: lesson.student_id,
          lesson_id: lesson.id,
          amount: assessment.feeGrosze,
          accrual_date: lesson.start_at.slice(0, 10),
          charge_type: 'paid_cancellation',
          description: assessment.reason,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso
        };

        const formattedNum = options?.nextIncomeNumber || '2026/999';
        newCancellationIncomeEntry = deriveIncomeEntry({
          charge: newCancellationCharge,
          allocations: [],
          payments: [],
          existingEntry: null,
          number: formattedNum,
          nowIso
        });
      }
    }
  }

  return {
    updatedLesson,
    stornoCharges,
    updatedIncomeEntries,
    newCancellationCharge,
    newCancellationIncomeEntry
  };
}
