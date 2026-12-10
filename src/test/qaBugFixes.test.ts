import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  Charge,
  Guardian,
  Lesson,
  Payment,
  PaymentAllocation,
  Period,
  Settings,
  Student
} from '../domain/types';
import {
  buildCompleteAndPayPayload,
  buildLessonStatusChangePayload
} from '../domain/lessonOps';
import {
  buildCancelPaymentPayload,
  detectFinancialAnomalies,
  getAvailableCreditPayments,
  getChargesBalance
} from '../domain/allocation';
import { deriveIncomeEntry } from '../domain/income';
import { buildMonthlyReport } from '../domain/periods';
import { matchesStudentQuery, normalizeSearchText } from '../domain/studentSearch';
import { IDBManager } from '../db/idb';
import { pullCleanFromGas, PRE_CLEAN_BACKUP_KEY } from '../db/sync';

const student1: Student = {
  id: 'st-1',
  first_name: 'Jan',
  last_name: 'Kowalski',
  phone: '+48 500-123-456',
  grade_level: 'Klasa 8',
  subject: 'Matematyka',
  default_rate: 7000,
  default_duration_min: 60,
  preferred_slots: '',
  start_date: '2026-09-01',
  status: 'active',
  notes: '',
  version: 1,
  created_at: '2026-09-01T10:00:00Z',
  updated_at: '2026-09-01T10:00:00Z'
};

const studentPolish: Student = {
  ...student1,
  id: 'st-pl',
  first_name: 'Bartosz',
  last_name: 'Żółć',
  phone: '601 702 803'
};

const guardian1: Guardian = {
  id: 'g-1',
  student_id: 'st-1',
  full_name: 'Anna Nowak-Kowalska',
  phone: '700-800-900',
  role: 'Mama',
  is_payer: true,
  version: 1,
  created_at: '2026-09-01T10:00:00Z',
  updated_at: '2026-09-01T10:00:00Z'
};

function makeLesson(id: string, dateTime = '2026-12-03T16:00:00', price = 7000, status: Lesson['status'] = 'planned'): Lesson {
  return {
    id,
    student_id: 'st-1',
    start_at: dateTime,
    duration_min: 60,
    status,
    price_snapshot: price,
    subject: 'Matematyka',
    location: 'online',
    notes: '',
    version: 1,
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z'
  };
}

function makePrepay(id: string, amount: number, date = '2026-12-01'): Payment {
  return {
    id,
    student_id: 'st-1',
    amount,
    received_date: date,
    method: 'przelew',
    description: 'Wpłata z góry',
    payment_type: 'wplata',
    version: 1,
    created_at: `${date}T10:00:00Z`,
    updated_at: `${date}T10:00:00Z`
  };
}

describe('QA Report Fixes (#1 - #8)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('#1: buildCompleteAndPayPayload consumes full prepayment credit first without creating a duplicate Payment', () => {
    const prepay = makePrepay('p-280', 28000, '2026-12-01');
    const lesson = makeLesson('l-1', '2026-12-03T16:00:00', 7000, 'planned');

    const payload = buildCompleteAndPayPayload(
      lesson,
      [],
      [],
      [],
      '2026-12-03',
      '2026/001',
      'blik',
      '2026-12-03T17:00:00Z',
      [prepay]
    );

    expect(payload.isAlreadyPaid).toBe(false);
    expect(payload.allocatedFromCredit).toBe(7000);
    expect(payload.creditAllocations).toHaveLength(1);
    expect(payload.creditAllocations[0].payment_id).toBe('p-280');
    expect(payload.creditAllocations[0].amount).toBe(7000);

    // CRITICAL: Must NOT create another BLIK payment for 70 zł!
    expect(payload.newPayment).toBeNull();
    expect(payload.newAllocation).toBeNull();

    expect(payload.newCharge).not.toBeNull();
    expect(payload.newIncomeEntry).not.toBeNull();
    expect(payload.newIncomeEntry!.status).toBe('paid');
    expect(payload.newIncomeEntry!.amount_received).toBe(7000);
    expect(payload.newIncomeEntry!.received_date).toBe('2026-12-01');

    // Remaining prepayment credit must drop from 280 zł to 210 zł
    const remainingCredit = getAvailableCreditPayments(
      'st-1',
      [prepay],
      payload.creditAllocations,
      [payload.newCharge!]
    ).totalAvailableCredit;
    expect(remainingCredit).toBe(21000);
  });

  it('#1: buildCompleteAndPayPayload uses partial credit first and creates Payment ONLY for remainder', () => {
    const smallPrepay = makePrepay('p-40', 4000, '2026-12-01');
    const lesson = makeLesson('l-part', '2026-12-03T16:00:00', 7000, 'planned');

    const payload = buildCompleteAndPayPayload(
      lesson,
      [],
      [],
      [],
      '2026-12-03',
      '2026/002',
      'blik',
      '2026-12-03T17:00:00Z',
      [smallPrepay]
    );

    expect(payload.allocatedFromCredit).toBe(4000);
    expect(payload.creditAllocations).toHaveLength(1);
    expect(payload.creditAllocations[0].amount).toBe(4000);

    // Remainder payment MUST be only 30 zł (3000), not 70 zł (7000)!
    expect(payload.newPayment).not.toBeNull();
    expect(payload.newPayment!.amount).toBe(3000);
    expect(payload.newAllocation!.amount).toBe(3000);
    expect(payload.newIncomeEntry!.amount_due).toBe(7000);
    expect(payload.newIncomeEntry!.amount_received).toBe(7000);
    expect(payload.newIncomeEntry!.status).toBe('paid');

    const allAllocs = [...payload.creditAllocations, payload.newAllocation!];
    const allPayments = [smallPrepay, payload.newPayment!];
    expect(
      getAvailableCreditPayments('st-1', allPayments, allAllocs, [payload.newCharge!]).totalAvailableCredit
    ).toBe(0);
  });

  it('#2: detectFinancialAnomalies allows two identical lessons on the same day, flags only true same lesson_id duplicates', () => {
    const ch1: Charge = {
      id: 'c-day-1',
      student_id: 'st-1',
      lesson_id: 'l-morning',
      amount: 7000,
      accrual_date: '2026-12-04',
      charge_type: 'lesson',
      description: 'Lekcja: Matematyka',
      version: 1,
      created_at: '2026-12-04T10:00:00Z',
      updated_at: '2026-12-04T10:00:00Z'
    };
    const ch2: Charge = {
      id: 'c-day-2',
      student_id: 'st-1',
      lesson_id: 'l-afternoon',
      amount: 7000,
      accrual_date: '2026-12-04',
      charge_type: 'lesson',
      description: 'Lekcja: Matematyka',
      version: 1,
      created_at: '2026-12-04T16:00:00Z',
      updated_at: '2026-12-04T16:00:00Z'
    };

    expect(detectFinancialAnomalies([ch1, ch2], [], [])).toEqual([]);
    const bal = getChargesBalance([ch1, ch2], []);
    expect(bal.get('c-day-1')?.remainingAmount).toBe(7000);
    expect(bal.get('c-day-2')?.remainingAmount).toBe(7000);

    // Duplicate on the EXACT same lesson_id IS flagged (without deleting anything)
    const chDup: Charge = { ...ch2, id: 'c-dup', lesson_id: 'l-morning' };
    const warnings = detectFinancialAnomalies([ch1, chDup], [], []);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('2 aktywne naliczenia');
  });

  it('#3: cancelling or reverting a lesson paid from prepayment stornos the charge, zeroes IncomeEntry, and restores 100% credit', () => {
    const prepay = makePrepay('p-280', 28000, '2026-12-01');
    const lesson = makeLesson('l-paid', '2026-12-05T15:00:00', 7000, 'planned');

    // Step 1: Complete lesson paid from 280 zł prepayment -> credit drops to 210 zł
    const payPayload = buildCompleteAndPayPayload(
      lesson,
      [],
      [],
      [],
      '2026-12-05',
      '2026/010',
      'blik',
      '2026-12-05T16:00:00Z',
      [prepay]
    );
    const chargesAfterPay = [payPayload.newCharge!];
    const allocsAfterPay = payPayload.creditAllocations;
    const incomesAfterPay = [payPayload.newIncomeEntry!];

    expect(
      getAvailableCreditPayments('st-1', [prepay], allocsAfterPay, chargesAfterPay).totalAvailableCredit
    ).toBe(21000);

    // Step 2: Cancel the paid lesson -> storno charge created, IncomeEntry zeroed, credit returns to 280 zł!
    const cancelRes = buildLessonStatusChangePayload(
      payPayload.updatedLesson,
      'cancelled_student',
      chargesAfterPay,
      allocsAfterPay,
      incomesAfterPay,
      { nowIso: '2026-12-05T18:00:00Z' }
    );

    expect(cancelRes.stornoCharges).toHaveLength(1);
    expect(cancelRes.stornoCharges[0].reverses_charge_id).toBe(payPayload.newCharge!.id);
    expect(cancelRes.stornoCharges[0].amount).toBe(-7000);
    expect(cancelRes.updatedIncomeEntries).toHaveLength(1);
    expect(cancelRes.updatedIncomeEntries[0].amount_due).toBe(0);
    expect(cancelRes.updatedIncomeEntries[0].amount_received).toBe(0);
    expect(cancelRes.updatedIncomeEntries[0].received_date).toBeUndefined();

    const chargesAfterCancel = [...chargesAfterPay, ...cancelRes.stornoCharges];
    expect(
      getAvailableCreditPayments('st-1', [prepay], allocsAfterPay, chargesAfterCancel).totalAvailableCredit
    ).toBe(28000);

    // Reverting to planned behaves identically
    const revertRes = buildLessonStatusChangePayload(
      payPayload.updatedLesson,
      'planned',
      chargesAfterPay,
      allocsAfterPay,
      incomesAfterPay,
      { nowIso: '2026-12-05T18:00:00Z' }
    );
    expect(revertRes.stornoCharges).toHaveLength(1);
    expect(
      getAvailableCreditPayments('st-1', [prepay], allocsAfterPay, [...chargesAfterPay, ...revertRes.stornoCharges])
        .totalAvailableCredit
    ).toBe(28000);
  });

  it('#4: getChargesBalance computes true open debt across students & weeks (not weekly charges minus payments)', () => {
    const chOverdueOtherWeek: Charge = {
      id: 'c-old',
      student_id: 'st-2',
      amount: 8000,
      accrual_date: '2026-11-10',
      charge_type: 'lesson',
      version: 1,
      created_at: '2026-11-10T10:00:00Z',
      updated_at: '2026-11-10T10:00:00Z'
    };
    const chPrepaidThisWeek: Charge = {
      id: 'c-week',
      student_id: 'st-1',
      amount: 7000,
      accrual_date: '2026-12-09',
      charge_type: 'lesson',
      version: 1,
      created_at: '2026-12-09T10:00:00Z',
      updated_at: '2026-12-09T10:00:00Z'
    };
    const oldPrepay = makePrepay('p-old', 28000, '2026-11-01');
    const st3Overpay: Payment = {
      ...oldPrepay,
      id: 'p-st3',
      student_id: 'st-3',
      amount: 20000,
      received_date: '2026-12-08'
    };
    const allocForSt1: PaymentAllocation = {
      id: 'a-st1',
      payment_id: 'p-old',
      charge_id: 'c-week',
      amount: 7000,
      version: 1,
      created_at: '2026-12-09T11:00:00Z',
      updated_at: '2026-12-09T11:00:00Z'
    };

    const balanceMap = getChargesBalance(
      [chOverdueOtherWeek, chPrepaidThisWeek],
      [allocForSt1],
      [oldPrepay, st3Overpay]
    );

    let totalOpenDebt = 0;
    for (const item of balanceMap.values()) {
      totalOpenDebt += item.remainingAmount;
    }

    // Must be exactly Student 2's 80 zł unpaid charge (neither hidden by Student 3's overpayment nor inflated by Student 1's earlier prepayment)
    expect(totalOpenDebt).toBe(8000);
  });

  it('#5: cancelling a mistaken payment via storno reverts charge/income status and nets reports without double deduction', () => {
    const charge: Charge = {
      id: 'ch-1',
      student_id: 'st-1',
      lesson_id: 'l-1',
      amount: 7000,
      accrual_date: '2026-11-15',
      charge_type: 'lesson',
      version: 1,
      created_at: '2026-11-15T10:00:00Z',
      updated_at: '2026-11-15T10:00:00Z'
    };
    const mistakenPayment: Payment = {
      id: 'p-mistake',
      student_id: 'st-1',
      amount: 7000,
      received_date: '2026-11-15',
      method: 'blik',
      description: 'Płatność BLIK',
      payment_type: 'wplata',
      version: 1,
      created_at: '2026-11-15T11:00:00Z',
      updated_at: '2026-11-15T11:00:00Z'
    };
    const alloc: PaymentAllocation = {
      id: 'al-1',
      payment_id: 'p-mistake',
      charge_id: 'ch-1',
      amount: 7000,
      version: 1,
      created_at: '2026-11-15T11:00:00Z',
      updated_at: '2026-11-15T11:00:00Z'
    };

    const { stornoPayment } = buildCancelPaymentPayload(mistakenPayment, [mistakenPayment], 'Kliknięto przez pomyłkę');
    expect(stornoPayment.payment_type).toBe('storno');
    expect(stornoPayment.reverses_payment_id).toBe('p-mistake');
    expect(stornoPayment.description).toContain('[ref:p-mistake]');

    // Also test compatibility when reverses_payment_id column isn't synced yet (relies on [ref:...])
    const syncedStorno: Payment = { ...stornoPayment, reverses_payment_id: undefined };
    const paymentsAfterStorno = [mistakenPayment, syncedStorno];

    // 1. Charge balance goes back to unpaid 7000
    const bal = getChargesBalance([charge], [alloc], paymentsAfterStorno);
    expect(bal.get('ch-1')?.status).toBe('unpaid');
    expect(bal.get('ch-1')?.remainingAmount).toBe(7000);

    // 2. IncomeEntry reverts to unpaid with amount_received = 0
    const inc = deriveIncomeEntry({
      charge,
      allocations: [alloc],
      payments: paymentsAfterStorno,
      number: '2026/001'
    });
    expect(inc.status).toBe('unpaid');
    expect(inc.amount_received).toBe(0);
    expect(inc.received_date).toBeUndefined();

    // 3. Student's credit wallet does not underflow or leave phantom credit (even with another active prepayment)
    const validPrepay = makePrepay('p-real', 10000, '2026-11-10');
    expect(
      getAvailableCreditPayments('st-1', [validPrepay, ...paymentsAfterStorno], [alloc], [charge]).totalAvailableCredit
    ).toBe(10000);

    // 4. Monthly report cashflow nets to 0
    const period: Period = {
      id: 'per-1',
      period_type: 'month',
      date_from: '2026-11-01',
      date_to: '2026-11-30',
      status: 'open',
      version: 1,
      created_at: '',
      updated_at: ''
    };
    const report = buildMonthlyReport(period, [], [charge], paymentsAfterStorno, [alloc], [student1], []);
    expect(report.receivedRevenueGrosze).toBe(0);
    expect(report.paymentsByMethod.blik).toBe(0);
    expect(report.unpaidGrosze).toBe(7000);
  });

  it('#7: pullCleanFromGas aborts without wiping local data if offline queue cannot be flushed', async () => {
    const mockDb = { transaction: vi.fn() } as unknown as IDBDatabase;
    vi.spyOn(IDBManager, 'getDB').mockResolvedValue(mockDb);
    vi.spyOn(IDBManager, 'getAll').mockImplementation(async (_db, storeName) => {
      if (storeName === 'offline_queue') {
        return [{
          op_id: 'op-1',
          table: 'students',
          action: 'insert',
          record: student1,
          timestamp: '2026-12-01T10:00:00Z',
          status: 'pending'
        }] as any;
      }
      return [];
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network offline')));

    const settings = {
      id: 'default',
      gas_web_app_url: 'https://example.test/exec',
      gas_secret_token: 'test-token'
    } as Settings;

    const result = await pullCleanFromGas(settings);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Zablokowano czyszczenie');
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('#7: pullCleanFromGas saves pre-clean backup to localStorage before clearing local stores', async () => {
    const storeStorage: Record<string, string> = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storeStorage[k] ?? null,
      setItem: (k: string, v: string) => { storeStorage[k] = v; },
      removeItem: (k: string) => { delete storeStorage[k]; }
    });

    const callLog: string[] = [];
    const mockTx = () => ({
      objectStore: () => ({
        clear: () => { callLog.push('clear'); },
        put: () => { callLog.push('put'); }
      }),
      set oncomplete(cb: any) { cb?.(true); },
      set onerror(_cb: any) {}
    });

    const mockDb = {
      transaction: vi.fn().mockImplementation(() => mockTx())
    } as unknown as IDBDatabase;

    vi.spyOn(IDBManager, 'getDB').mockResolvedValue(mockDb);
    vi.spyOn(IDBManager, 'getAll').mockResolvedValue([]);
    vi.spyOn(IDBManager, 'exportBackupJSON').mockImplementation(async () => {
      callLog.push('backup');
      return JSON.stringify({ students: [student1] });
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      json: async () => ({ status: 'ok', data: { students: [], lessons: [] } })
    }));

    const settings = {
      id: 'default',
      gas_web_app_url: 'https://example.test/exec',
      gas_secret_token: 'test-token'
    } as Settings;

    const result = await pullCleanFromGas(settings);
    expect(result.success).toBe(true);
    expect(storeStorage[PRE_CLEAN_BACKUP_KEY]).toContain('Jan');
    expect(callLog[0]).toBe('backup');
    expect(callLog.indexOf('clear')).toBeGreaterThan(0);
  });

  it('#8: matchesStudentQuery searches polish diacritics, any name order, guardians, and phones', () => {
    expect(normalizeSearchText('Żółć Łódź')).toBe('zolc lodz');

    expect(matchesStudentQuery(studentPolish, [], 'zolc')).toBe(true);
    expect(matchesStudentQuery(studentPolish, [], 'zolc bartosz')).toBe(true);

    // Reversed order ("Last First")
    expect(matchesStudentQuery(student1, [guardian1], 'Kowalski Jan')).toBe(true);

    // Guardian name match
    expect(matchesStudentQuery(student1, [guardian1], 'Anna Nowak')).toBe(true);

    // Phone number ignoring spaces/dashes
    expect(matchesStudentQuery(student1, [guardian1], '500123')).toBe(true);
    expect(matchesStudentQuery(student1, [guardian1], '700800')).toBe(true);

    // Non-matching query
    expect(matchesStudentQuery(student1, [guardian1], 'Zygmunt')).toBe(false);
  });
});
