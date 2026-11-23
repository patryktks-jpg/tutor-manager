import { describe, it, expect } from 'vitest';
import {
  getAvailableCreditPayments,
  proposeCreditAllocationForCharge,
  getChargesBalance
} from '../domain/allocation';
import { buildMonthlyReport } from '../domain/periods';
import { deriveIncomeEntry } from '../domain/income';
import { Charge, Payment, PaymentAllocation, Student, LegalParams, Period } from '../domain/types';

describe('Prepayments & Credit Balance Wallet (Nadpłaty FIFO)', () => {
  const student: Student = {
    id: 's1',
    first_name: 'Jan',
    last_name: 'Kowalski',
    phone: '123456789',
    grade_level: 'Klasa 8',
    subject: 'Matematyka',
    default_rate: 7000,
    default_duration_min: 60,
    preferred_slots: '',
    start_date: '2026-10-01',
    status: 'active',
    notes: '',
    version: 1,
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-01T10:00:00Z'
  };

  const makeCharge = (id: string, amount: number, accrualDate: string, extras: Partial<Charge> = {}): Charge => ({
    id,
    student_id: 's1',
    amount,
    accrual_date: accrualDate,
    charge_type: 'lesson',
    description: 'Lekcja: Matematyka',
    version: 1,
    created_at: `${accrualDate}T16:00:00Z`,
    updated_at: `${accrualDate}T16:00:00Z`,
    ...extras
  });

  const makePayment = (
    id: string,
    amount: number,
    receivedDate: string,
    paymentType: 'wplata' | 'zwrot' = 'wplata',
    method: Payment['method'] = 'przelew',
    createdAt?: string
  ): Payment => ({
    id,
    student_id: 's1',
    amount,
    received_date: receivedDate,
    method,
    description: paymentType === 'zwrot' ? 'Zwrot nadpłaty' : 'Wpłata z góry',
    payment_type: paymentType,
    version: 1,
    created_at: createdAt || `${receivedDate}T10:00:00Z`,
    updated_at: createdAt || `${receivedDate}T10:00:00Z`
  });

  it('computes unallocated credit, handles partial use, refunds (zwrot), and restores credit on storno', () => {
    // 280 zł prepayment on Nov 1 (28000 groszy)
    const prepay = makePayment('p1', 28000, '2026-11-01', 'wplata', 'przelew');
    const c1 = makeCharge('c1', 7000, '2026-11-05');
    const c2 = makeCharge('c2', 7000, '2026-11-12');
    const stornoC2 = makeCharge('c2-storno', -7000, '2026-11-12', {
      reverses_charge_id: 'c2',
      description: 'Storno'
    });

    const a1: PaymentAllocation = {
      id: 'a1',
      payment_id: 'p1',
      charge_id: 'c1',
      amount: 7000,
      version: 1,
      created_at: '2026-11-05T17:00:00Z',
      updated_at: '2026-11-05T17:00:00Z'
    };
    const a2: PaymentAllocation = {
      id: 'a2',
      payment_id: 'p1',
      charge_id: 'c2',
      amount: 7000,
      version: 1,
      created_at: '2026-11-12T17:00:00Z',
      updated_at: '2026-11-12T17:00:00Z'
    };

    // Before storno: 280 - 70 - 70 = 140 zł remaining credit
    const beforeStorno = getAvailableCreditPayments('s1', [prepay], [a1, a2], [c1, c2]);
    expect(beforeStorno.totalAvailableCredit).toBe(14000);
    expect(beforeStorno.creditPayments).toHaveLength(1);
    expect(beforeStorno.creditPayments[0].availableAmount).toBe(14000);

    // After storno on c2: a2's 70 zł is released back -> 210 zł available credit
    const afterStorno = getAvailableCreditPayments('s1', [prepay], [a1, a2], [c1, c2, stornoC2]);
    expect(afterStorno.totalAvailableCredit).toBe(21000);

    // Partial refund of 60 zł reduces available credit from 210 zł to 150 zł
    const refund = makePayment('p-ref', 6000, '2026-11-15', 'zwrot', 'przelew');
    const afterRefund = getAvailableCreditPayments('s1', [prepay, refund], [a1, a2], [c1, c2, stornoC2]);
    expect(afterRefund.totalAvailableCredit).toBe(15000);
    expect(afterRefund.creditPayments[0].availableAmount).toBe(15000);
  });

  it('settles a completed lesson charge in full from prepayment credit without creating debt', () => {
    const prepay = makePayment('p1', 28000, '2026-11-01', 'wplata', 'blik');
    const lessonCharge = makeCharge('c-new', 7000, '2026-11-23', { lesson_id: 'l-new' });

    const proposal = proposeCreditAllocationForCharge(lessonCharge, [prepay], [], [lessonCharge]);

    expect(proposal.totalAllocatedFromCredit).toBe(7000);
    expect(proposal.remainingChargeAmount).toBe(0);
    expect(proposal.remainingCreditAfter).toBe(21000);
    expect(proposal.hasCrossQuarterWarning).toBe(false);
    expect(proposal.allocations).toHaveLength(1);
    expect(proposal.allocations[0]).toMatchObject({
      paymentId: 'p1',
      paymentMethod: 'blik',
      paymentDate: '2026-11-01',
      chargeId: 'c-new',
      amount: 7000,
      isCrossQuarter: false
    });

    // Applied allocation settles charge and derives 'paid' IncomeEntry
    const appliedAlloc: PaymentAllocation = {
      id: 'alloc-1',
      payment_id: 'p1',
      charge_id: 'c-new',
      amount: 7000,
      version: 1,
      created_at: '2026-11-23T18:00:00Z',
      updated_at: '2026-11-23T18:00:00Z'
    };
    const bal = getChargesBalance([lessonCharge], [appliedAlloc], [prepay]);
    expect(bal.get('c-new')?.status).toBe('paid');
    expect(bal.get('c-new')?.remainingAmount).toBe(0);

    const income = deriveIncomeEntry({
      charge: lessonCharge,
      allocations: [appliedAlloc],
      payments: [prepay],
      number: '2026/001',
      nowIso: '2026-11-23T18:00:00Z'
    });
    expect(income.status).toBe('paid');
    expect(income.amount_received).toBe(7000);
    expect(income.received_date).toBe('2026-11-01');
    expect(income.method).toBe('blik');
  });

  it('partially covers a charge when credit is smaller than lesson price', () => {
    const smallCredit = makePayment('p-small', 3000, '2026-11-10', 'wplata', 'gotowka');
    const charge = makeCharge('c-70', 7000, '2026-11-23', { lesson_id: 'l-70' });

    const proposal = proposeCreditAllocationForCharge(charge, [smallCredit], [], [charge]);

    expect(proposal.totalAllocatedFromCredit).toBe(3000);
    expect(proposal.remainingChargeAmount).toBe(4000);
    expect(proposal.remainingCreditAfter).toBe(0);
    expect(proposal.hasCrossQuarterWarning).toBe(false);

    const partialAlloc: PaymentAllocation = {
      id: 'alloc-part',
      payment_id: 'p-small',
      charge_id: 'c-70',
      amount: 3000,
      version: 1,
      created_at: '2026-11-23T18:00:00Z',
      updated_at: '2026-11-23T18:00:00Z'
    };
    const income = deriveIncomeEntry({
      charge,
      allocations: [partialAlloc],
      payments: [smallCredit],
      number: '2026/002'
    });
    expect(income.status).toBe('partial');
    expect(income.amount_due).toBe(7000);
    expect(income.amount_received).toBe(3000);
    expect(income.method).toBe('gotowka');
  });

  it('consumes two separate prepayments strictly in FIFO chronological order', () => {
    const olderPayment = makePayment('p-old', 4000, '2026-11-02', 'wplata', 'gotowka');
    const newerPayment = makePayment('p-new', 10000, '2026-11-10', 'wplata', 'przelew');
    const charge = makeCharge('c-90', 9000, '2026-11-23');

    // Pass newest first in array to verify sorting
    const proposal = proposeCreditAllocationForCharge(charge, [newerPayment, olderPayment], [], [charge]);

    expect(proposal.totalAllocatedFromCredit).toBe(9000);
    expect(proposal.remainingChargeAmount).toBe(0);
    expect(proposal.remainingCreditAfter).toBe(5000);
    expect(proposal.allocations).toHaveLength(2);
    expect(proposal.allocations[0].paymentId).toBe('p-old');
    expect(proposal.allocations[0].amount).toBe(4000);
    expect(proposal.allocations[1].paymentId).toBe('p-new');
    expect(proposal.allocations[1].amount).toBe(5000);
  });

  it('flags cross-quarter warning when Q4 prepayment covers Q1 next-year lesson, and not within same quarter', () => {
    const q4Prepay = makePayment('p-q4', 14000, '2026-12-20', 'wplata', 'przelew');
    const q4Lesson = makeCharge('c-q4', 7000, '2026-12-28');
    const q1Lesson = makeCharge('c-q1', 7000, '2027-01-05');

    const sameQuarterProposal = proposeCreditAllocationForCharge(q4Lesson, [q4Prepay], [], [q4Lesson]);
    expect(sameQuarterProposal.hasCrossQuarterWarning).toBe(false);
    expect(sameQuarterProposal.allocations[0].isCrossQuarter).toBe(false);

    const crossQuarterProposal = proposeCreditAllocationForCharge(q1Lesson, [q4Prepay], [], [q1Lesson]);
    expect(crossQuarterProposal.hasCrossQuarterWarning).toBe(true);
    expect(crossQuarterProposal.allocations[0].isCrossQuarter).toBe(true);
  });

  it('refund (zwrot) accurately reduces receivedRevenueGrosze and paymentsByMethod in monthly report', () => {
    const period: Period = {
      id: 'per-2026-11',
      period_type: 'month',
      date_from: '2026-11-01',
      date_to: '2026-11-30',
      status: 'open',
      version: 1,
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-01T00:00:00Z'
    };

    const legalParams: LegalParams = {
      id: 'legal-2026',
      year: 2026,
      min_wage: 480600,
      factor_pct: 225,
      frequency: 'quarter',
      valid_from: '2026-01-01',
      calculated_limit: 1081350,
      version: 1,
      created_at: '',
      updated_at: ''
    };

    const pIn = makePayment('p-in', 28000, '2026-11-01', 'wplata', 'przelew');
    const pRef = makePayment('p-out', 7000, '2026-11-20', 'zwrot', 'przelew');

    const report = buildMonthlyReport(period, [], [], [pIn, pRef], [], [student], [legalParams]);

    expect(report.receivedRevenueGrosze).toBe(21000);
    expect(report.paymentsByMethod.przelew).toBe(21000);
    expect(report.accruedRevenueGrosze).toBe(0);
    expect(report.unpaidGrosze).toBe(0);
  });
});
