import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import {
  Student,
  Guardian,
  RateHistory,
  LessonSeries,
  Lesson,
  LessonEvent,
  Charge,
  Payment,
  PaymentAllocation,
  Package,
  IncomeEntry,
  LegalParams,
  Period,
  ReportSnapshot,
  AuditLog,
  Settings,
  OfflineOperation,
  UUID,
  PaymentMethod
} from '../domain/types';
import { generateUUID, hashPin, verifyAndMigratePin } from '../domain/crypto';
import { deriveIncomeEntry } from '../domain/income';
import { getWarsawDateStr } from '../domain/dateUtils';
import { IDBManager } from '../db/idb';
import { syncWithGas, testGasConnection, forcePushAllData, pullCleanFromGas as pullCleanFromGasSync, exportReportViaGas, syncLessonToCalendarViaGas, SyncResult } from '../db/sync';
import { calculateQuarterLimitStatus, LimitStatus } from '../domain/limit';
import {
  proposeFifoAllocation,
  proposeCreditAllocationForCharge,
  getChargesBalance,
  buildCancelPaymentPayload,
  detectFinancialAnomalies
} from '../domain/allocation';
import { buildMonthlyReport, createSnapshotRecord } from '../domain/periods';
import { buildCompleteAndPayPayload, buildLessonStatusChangePayload } from '../domain/lessonOps';

interface AppContextValue {
  isReady: boolean;
  isLocked: boolean;
  unlockWithPin: (pin: string) => Promise<boolean>;
  lockApp: () => void;
  setAppPin: (pin: string) => Promise<void>;

  // Domain data
  students: Student[];
  guardians: Guardian[];
  rateHistory: RateHistory[];
  lessonSeries: LessonSeries[];
  lessons: Lesson[];
  charges: Charge[];
  payments: Payment[];
  paymentAllocations: PaymentAllocation[];
  packages: Package[];
  incomeEntries: IncomeEntry[];
  legalParams: LegalParams[];
  periods: Period[];
  reportSnapshots: ReportSnapshot[];
  auditLogs: AuditLog[];
  settings: Settings;
  offlineQueue: OfflineOperation[];
  rejectedOperations: OfflineOperation[];

  // Dynamic computed properties
  todayStr: string;
  activeLegalParam: LegalParams;
  limitStatus: LimitStatus;
  unconfirmedLessons: Lesson[];
  offlineQueueCount: number;
  dataWarnings: string[];

  // Domain Operations
  completeAndPayLesson: (lessonId: UUID, method?: PaymentMethod) => Promise<void>;
  markLessonCompleted: (lessonId: UUID) => Promise<{ allocatedFromCredit: number; remainingAmount: number; hasCrossQuarterWarning: boolean } | void>;
  recordLessonPayment: (lessonId: UUID, method?: PaymentMethod) => Promise<void>;
  applyCreditToOpenCharges: (studentId: UUID) => Promise<{ allocatedTotal: number; hasCrossQuarterWarning: boolean }>;
  updateLessonStatus: (lessonId: UUID, status: Lesson['status'], note?: string) => Promise<void>;
  rescheduleLesson: (lessonId: UUID, newStartIso: string) => Promise<void>;
  createLesson: (lessonData: Partial<Lesson>) => Promise<Lesson>;
  createStudent: (student: Partial<Student>, guardian?: Partial<Guardian>) => Promise<Student>;
  updateStudent: (student: Student) => Promise<void>;
  anonymizeStudent: (studentId: UUID) => Promise<void>;
  recordPayment: (payment: Partial<Payment>, autoAllocate?: boolean) => Promise<Payment>;
  cancelPayment: (paymentId: UUID, reason?: string) => Promise<void>;
  closePeriod: (periodId: UUID) => Promise<void>;
  reopenPeriodCorrection: (periodId: UUID, reason: string) => Promise<void>;
  updateLegalParams: (params: LegalParams) => Promise<void>;
  updateSettings: (newSettings: Partial<Settings>) => Promise<void>;
  acceptLegalDeclaration: () => Promise<void>;

  // Sync & Data management
  rejectedOperationsCount: number;
  retryRejectedOperation: (opId: UUID) => Promise<void>;
  retryAllRejectedOperations: () => Promise<void>;
  dismissRejectedOperation: (opId: UUID) => Promise<void>;
  clearAllRejectedOperations: () => Promise<void>;
  syncStatus: { isSyncing: boolean; message: string; lastResult?: SyncResult };
  syncNow: () => Promise<SyncResult>;
  forcePushAll: () => Promise<SyncResult>;
  pullCleanFromGas: () => Promise<SyncResult>;
  deleteCharge: (chargeId: UUID) => Promise<void>;
  testConnection: (url: string, token: string) => Promise<{ success: boolean; message: string }>;
  exportBackup: () => Promise<string>;
  restoreBackup: (jsonStr: string) => Promise<void>;
  clearUserData: () => Promise<void>;
  loadDemoData: () => Promise<void>;
  exportReportToDrive: (periodId: UUID, reportData: any) => Promise<{ success: boolean; files?: { pdf_url: string; xlsx_url?: string; folder_url?: string }; message: string }>;
  syncLessonCalendar: (lesson: Lesson, studentName?: string) => Promise<{ success: boolean; message: string }>;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isReady, setIsReady] = useState(false);
  const [isLocked, setIsLocked] = useState(false);

  // Dynamic date state in Europe/Warsaw timezone (PUNKT 9 FIX)
  const [todayStr, setTodayStr] = useState(() => getWarsawDateStr());

  const [students, setStudents] = useState<Student[]>([]);
  const [guardians, setGuardians] = useState<Guardian[]>([]);
  const [rateHistory, setRateHistory] = useState<RateHistory[]>([]);
  const [lessonSeries, setLessonSeries] = useState<LessonSeries[]>([]);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [, setLessonEvents] = useState<LessonEvent[]>([]);
  const [charges, setCharges] = useState<Charge[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [paymentAllocations, setPaymentAllocations] = useState<PaymentAllocation[]>([]);
  const [packages, setPackages] = useState<Package[]>([]);
  const [incomeEntries, setIncomeEntries] = useState<IncomeEntry[]>([]);
  const [legalParams, setLegalParams] = useState<LegalParams[]>([]);
  const [periods, setPeriods] = useState<Period[]>([]);
  const [reportSnapshots, setReportSnapshots] = useState<ReportSnapshot[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [settings, setSettings] = useState<Settings>({} as Settings);
  const [offlineQueue, setOfflineQueue] = useState<OfflineOperation[]>([]);
  const [rejectedOperations, setRejectedOperations] = useState<OfflineOperation[]>([]);
  const [dataWarnings, setDataWarnings] = useState<string[]>([]);

  const [syncStatus, setSyncStatus] = useState<{ isSyncing: boolean; message: string; lastResult?: SyncResult }>({
    isSyncing: false,
    message: ''
  });

  // Keep today's date fresh even when iPhone Safari wakes from background
  useEffect(() => {
    const updateDate = () => {
      setTodayStr(getWarsawDateStr());
    };

    window.addEventListener('visibilitychange', updateDate);
    window.addEventListener('focus', updateDate);
    const interval = setInterval(updateDate, 60000); // check every minute

    return () => {
      window.removeEventListener('visibilitychange', updateDate);
      window.removeEventListener('focus', updateDate);
      clearInterval(interval);
    };
  }, []);

  const refreshFromIDB = useCallback(async () => {
    const data = await IDBManager.loadInitialState();

    // Zachowujemy niemodyfikowalną historię finansową: nie kasujemy automatycznie żadnych
    // wpisów charges ani payment_allocations (dwie identyczne lekcje tego samego dnia są legalne).
    const cleanCharges = [...data.charges];
    const cleanAllocations = [...data.payment_allocations];

    // Samonaprawa: odwołane lekcje (cancelled_student / cancelled_tutor) nie mogą utrzymywać aktywnych należności.
    // Jeśli lekcja była wcześniej opłacona z nadpłaty, storno zwraca środki z powrotem do portfela ucznia.
    const cleanIncomeEntries = [...data.income_entries];
    const cancelledLessonIds = new Set(
      data.lessons
        .filter(l => l.status === 'cancelled_student' || l.status === 'cancelled_tutor')
        .map(l => l.id)
    );

    if (cancelledLessonIds.size > 0) {
      const activeReversedIds = new Set(
        cleanCharges.filter(c => c.reverses_charge_id).map(c => c.reverses_charge_id!)
      );
      const healNowIso = new Date().toISOString();

      for (const c of [...cleanCharges]) {
        if (!c.lesson_id || !cancelledLessonIds.has(c.lesson_id)) continue;
        if (c.amount <= 0 || activeReversedIds.has(c.id)) continue;

        const stornoId = `storno-${c.id}`;
        if (!cleanCharges.some(sc => sc.id === stornoId)) {
          const storno: Charge = {
            id: stornoId,
            student_id: c.student_id,
            lesson_id: c.lesson_id,
            amount: -c.amount,
            accrual_date: c.accrual_date,
            charge_type: c.charge_type,
            reverses_charge_id: c.id,
            description: `Storno odwołanej lekcji: ${c.description || ''}`,
            version: 1,
            created_at: healNowIso,
            updated_at: healNowIso
          };
          await IDBManager.put('charges', storno);
          await IDBManager.queueOperation('charges', 'insert', storno);
          cleanCharges.push(storno);
          activeReversedIds.add(c.id);
        }

        for (let idx = 0; idx < cleanIncomeEntries.length; idx++) {
          const inc = cleanIncomeEntries[idx];
          const matchesCharge = inc.charge_id === c.id || (!inc.charge_id && inc.lesson_id === c.lesson_id);
          if (matchesCharge && (inc.amount_due > 0 || inc.amount_received > 0 || inc.status !== 'paid')) {
            const updatedInc: IncomeEntry = {
              ...inc,
              amount_due: 0,
              amount_received: 0,
              received_date: undefined,
              status: 'paid',
              version: inc.version + 1,
              updated_at: healNowIso
            };
            await IDBManager.put('income_entries', updatedInc);
            await IDBManager.queueOperation('income_entries', 'update', updatedInc);
            cleanIncomeEntries[idx] = updatedInc;
          }
        }
      }
    }

    const db = await IDBManager.getDB();
    const freshOfflineQueue = await IDBManager.getAll<OfflineOperation>(db, 'offline_queue');

    // Wykryj ewentualne niespójności wyłącznie do podglądu (bez usuwania danych)
    const warnings = detectFinancialAnomalies(cleanCharges, data.payments, cleanAllocations);

    setStudents(data.students);
    setGuardians(data.guardians);
    setRateHistory(data.rate_history);
    setLessonSeries(data.lesson_series);
    setLessons(data.lessons);
    setLessonEvents(data.lesson_events);
    setCharges(cleanCharges);
    setPayments(data.payments);
    setPaymentAllocations(cleanAllocations);
    setPackages(data.packages);
    setIncomeEntries(cleanIncomeEntries);
    setLegalParams(data.legal_params);
    setPeriods(data.periods);
    setReportSnapshots(data.report_snapshots);
    setAuditLogs(data.audit_logs);
    setSettings(data.settings);
    setOfflineQueue(freshOfflineQueue);
    setRejectedOperations(data.rejected_operations || []);
    setDataWarnings(warnings);

    if (data.settings.pin_enabled && data.settings.pin_hash) {
      setIsLocked(true);
    }
    setIsReady(true);
  }, []);

  useEffect(() => {
    refreshFromIDB();
  }, [refreshFromIDB]);

  // Inactivity auto-lock
  useEffect(() => {
    if (!settings.pin_enabled || !settings.auto_lock_min || isLocked) return;

    let timeoutId: number;
    const resetTimer = () => {
      window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(() => {
        setIsLocked(true);
      }, settings.auto_lock_min * 60 * 1000);
    };

    const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart'];
    for (const evt of events) {
      window.addEventListener(evt, resetTimer, { passive: true });
    }
    resetTimer();

    return () => {
      window.clearTimeout(timeoutId);
      for (const evt of events) {
        window.removeEventListener(evt, resetTimer);
      }
    };
  }, [settings.pin_enabled, settings.auto_lock_min, isLocked]);

  const commitChange = useCallback(async (table: string, action: 'insert' | 'update' | 'delete', record: any) => {
    if (action === 'delete') {
      await IDBManager.delete(table, record.id || record);
    } else {
      await IDBManager.put(table, record);
    }
    await IDBManager.queueOperation(table, action, record);
    const db = await IDBManager.getDB();
    const q = await IDBManager.getAll<OfflineOperation>(db, 'offline_queue');
    setOfflineQueue(q);
  }, []);

  const updateSettings = useCallback(async (newSettings: Partial<Settings>) => {
    const nowIso = new Date().toISOString();
    const updated: Settings = {
      ...settings,
      ...newSettings,
      version: (settings.version || 1) + 1,
      updated_at: nowIso
    };
    await commitChange('settings', 'update', updated);
    setSettings(updated);
  }, [settings, commitChange]);

  const unlockWithPin = useCallback(async (pin: string): Promise<boolean> => {
    if (!settings.pin_hash) {
      setIsLocked(false);
      return true;
    }

    // Sprawdzenie aktywnej blokady czasowej po 5 błędnych próbach (A5)
    if (settings.lockout_until) {
      const now = Date.now();
      const lockUntil = new Date(settings.lockout_until).getTime();
      if (now < lockUntil) {
        return false;
      }
    }

    const verification = await verifyAndMigratePin(pin, settings.pin_hash, settings.pin_salt);
    if (verification.valid) {
      const updates: Partial<Settings> = {
        failed_pin_attempts: 0,
        lockout_until: undefined
      };
      // Automatyczna przezroczysta migracja ze starego SHA-256 lub tekstu jawnego do PBKDF2
      if (verification.shouldMigrate && verification.newHash && verification.newSalt) {
        updates.pin_hash = verification.newHash;
        updates.pin_salt = verification.newSalt;
      }
      await updateSettings(updates);
      setIsLocked(false);
      return true;
    } else {
      const failed = (settings.failed_pin_attempts || 0) + 1;
      let lockoutUntil: string | undefined = undefined;
      if (failed >= 5) {
        const lockoutSeconds = 30 * (failed - 4);
        lockoutUntil = new Date(Date.now() + lockoutSeconds * 1000).toISOString();
      }
      await updateSettings({
        failed_pin_attempts: failed,
        lockout_until: lockoutUntil
      });
      return false;
    }
  }, [settings.pin_hash, settings.pin_salt, settings.failed_pin_attempts, settings.lockout_until, updateSettings]);

  const setAppPin = useCallback(async (pin: string) => {
    const { hash, salt } = await hashPin(pin);
    await updateSettings({
      pin_hash: hash,
      pin_salt: salt,
      pin_enabled: true,
      failed_pin_attempts: 0,
      lockout_until: undefined
    });
  }, [updateSettings]);

  const lockApp = useCallback(() => {
    if (settings.pin_enabled) setIsLocked(true);
  }, [settings.pin_enabled]);

  // Helper to assert whether a date falls in a closed period
  const assertNotClosedPeriod = useCallback((dateStr: string) => {
    const d = dateStr.slice(0, 10);
    for (const p of periods) {
      if (p.status === 'closed' && d >= p.date_from && d <= p.date_to) {
        throw new Error(`Data ${d} należy do zamkniętego okresu (${p.date_from} do ${p.date_to}). Zmiana jest zablokowana.`);
      }
    }
  }, [periods]);

  // Dynamic selection of legal params for the current year (Point 3 fix)
  const currentYear = useMemo(() => Number(todayStr.slice(0, 4)), [todayStr]);
  const activeLegalParam = useMemo(() => {
    return legalParams.find(p => p.year === currentYear) || legalParams[0] || {
      id: 'default',
      year: currentYear,
      min_wage: 480600,
      factor_pct: 225,
      frequency: 'quarter',
      valid_from: `${currentYear}-01-01`,
      calculated_limit: 1081350,
      version: 1,
      created_at: '',
      updated_at: ''
    };
  }, [legalParams, currentYear]);

  const limitStatus = useMemo(() => {
    return calculateQuarterLimitStatus(
      todayStr,
      charges,
      activeLegalParam,
      lessons,
      settings.warning_thresholds || [70, 85, 95, 100]
    );
  }, [todayStr, charges, activeLegalParam, lessons, settings.warning_thresholds]);

  const unconfirmedLessons = useMemo(() => {
    return lessons.filter(l => {
      const isPast = l.start_at.slice(0, 10) < todayStr;
      return l.status === 'needs_confirmation' || (isPast && l.status === 'planned');
    });
  }, [lessons, todayStr]);

  /**
   * Generates next strictly sequential income number RRRR/NNN (Point 4 fix)
   */
  const getNextIncomeNumber = useCallback((year: number) => {
    const prefix = `${year}/`;
    const numbers = incomeEntries
      .filter(e => e.number.startsWith(prefix))
      .map(e => parseInt(e.number.split('/')[1], 10))
      .filter(n => !isNaN(n));

    const nextVal = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1;
    return `${year}/${String(nextVal).padStart(3, '0')}`;
  }, [incomeEntries]);

  /**
   * ATOMIC COMPLETE AND PAY (Spec A1 single tap/swipe: "zrealizowana + zapłacona BLIK-iem"):
   * Creates/updates Lesson, Charge, Payment, PaymentAllocation, and IncomeEntry (directly as 'paid')
   * in ONE single atomic state transition and batch queue commit.
   * Completely avoids React state closure race conditions, duplicate charges,
   * duplicate income entries, and unallocated payments.
   */
  const completeAndPayLesson = useCallback(async (lessonId: UUID, method: PaymentMethod = 'blik') => {
    const lesson = lessons.find(l => l.id === lessonId);
    if (!lesson) return;

    assertNotClosedPeriod(lesson.start_at);

    const nowIso = new Date().toISOString();
    const dateToday = todayStr;
    const lessonDate = lesson.start_at.slice(0, 10);
    const year = Number(lessonDate.slice(0, 4));
    const nextIncomeNum = getNextIncomeNumber(year);

    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    // Compute all entities via pure domain function (consumes prepayment credit first)
    const payload = buildCompleteAndPayPayload(
      lesson,
      freshCharges,
      freshAllocations,
      freshIncome,
      dateToday,
      nextIncomeNum,
      method,
      nowIso,
      freshPayments
    );

    // Idempotency: jeśli lekcja była już opłacona, zaktualizuj jedynie status lekcji (jeśli nie był completed)
    if (payload.isAlreadyPaid) {
      if (lesson.status !== 'completed') {
        await commitChange('lessons', 'update', payload.updatedLesson);
        setLessons(prev => prev.map(l => l.id === lessonId ? payload.updatedLesson : l));
      }
      return;
    }

    // Batch operations in a SINGLE multi-store atomic IndexedDB transaction
    const dbOperations: Array<{ store: string; action: 'put' | 'delete'; item?: any; key?: any }> = [];
    const newQueueOps: OfflineOperation[] = [];

    const queueOp = (table: string, action: 'insert' | 'update' | 'delete', record: any) => {
      const op: OfflineOperation = {
        op_id: generateUUID(),
        table,
        action,
        record,
        timestamp: nowIso,
        status: 'pending'
      };
      dbOperations.push({ store: 'offline_queue', action: 'put', item: op });
      newQueueOps.push(op);
    };

    // 1. Lesson
    dbOperations.push({ store: 'lessons', action: 'put', item: payload.updatedLesson });
    queueOp('lessons', 'update', payload.updatedLesson);

    // 2. Charge
    if (payload.newCharge) {
      dbOperations.push({ store: 'charges', action: 'put', item: payload.newCharge });
      queueOp('charges', 'insert', payload.newCharge);
    }

    // 3. Prepayment Credit Allocations (consumed first)
    for (const creditAlloc of payload.creditAllocations) {
      dbOperations.push({ store: 'payment_allocations', action: 'put', item: creditAlloc });
      queueOp('payment_allocations', 'insert', creditAlloc);
    }

    // 4. Remainder Payment (only if credit didn't cover 100%)
    if (payload.newPayment) {
      dbOperations.push({ store: 'payments', action: 'put', item: payload.newPayment });
      queueOp('payments', 'insert', payload.newPayment);
    }

    // 5. Remainder Payment Allocation
    if (payload.newAllocation) {
      dbOperations.push({ store: 'payment_allocations', action: 'put', item: payload.newAllocation });
      queueOp('payment_allocations', 'insert', payload.newAllocation);
    }

    // 6. Income Entry
    if (payload.newIncomeEntry) {
      dbOperations.push({ store: 'income_entries', action: 'put', item: payload.newIncomeEntry });
      queueOp('income_entries', 'insert', payload.newIncomeEntry);
    } else if (payload.updatedIncomeEntry) {
      dbOperations.push({ store: 'income_entries', action: 'put', item: payload.updatedIncomeEntry });
      queueOp('income_entries', 'update', payload.updatedIncomeEntry);
    }

    // Atomic execution across all tables in IndexedDB
    await IDBManager.batchCommit(dbOperations);

    // Atomic React state update
    setLessons(prev => prev.map(l => l.id === lessonId ? payload.updatedLesson : l));
    if (payload.newCharge) {
      setCharges(prev => [...prev, payload.newCharge!]);
    }
    if (payload.newPayment) {
      setPayments(prev => [...prev, payload.newPayment!]);
    }
    const addedAllocs = [
      ...payload.creditAllocations,
      ...(payload.newAllocation ? [payload.newAllocation] : [])
    ];
    if (addedAllocs.length > 0) {
      setPaymentAllocations(prev => [...prev, ...addedAllocs]);
    }
    if (payload.newIncomeEntry) {
      setIncomeEntries(prev => [...prev, payload.newIncomeEntry!]);
    } else if (payload.updatedIncomeEntry) {
      setIncomeEntries(prev => prev.map(e => e.id === payload.updatedIncomeEntry!.id ? payload.updatedIncomeEntry! : e));
    }
    setOfflineQueue(prev => [...prev, ...newQueueOps]);
  }, [lessons, todayStr, assertNotClosedPeriod, getNextIncomeNumber]);

  /**
   * Shared helper to derive and persist IncomeEntry for a charge given fresh allocations and payments.
   */
  const syncIncomeForCharge = useCallback(async (
    charge: Charge,
    allAllocations: PaymentAllocation[],
    allPayments: Payment[],
    currentIncomeList: IncomeEntry[],
    nowIso: string
  ): Promise<IncomeEntry> => {
    const lessonDate = charge.accrual_date;
    const existingIncome = currentIncomeList.find(
      e => (e.charge_id && e.charge_id === charge.id) ||
           (charge.lesson_id && e.lesson_id === charge.lesson_id) ||
           (!e.lesson_id && e.service_date === lessonDate && e.student_id === charge.student_id)
    );
    const year = Number(lessonDate.slice(0, 4));
    const prefix = `${year}/`;
    const listMax = currentIncomeList
      .filter(e => e.number.startsWith(prefix))
      .map(e => parseInt(e.number.split('/')[1], 10))
      .filter(n => !isNaN(n));
    const nextFromList = `${year}/${String((listMax.length > 0 ? Math.max(...listMax) : 0) + 1).padStart(3, '0')}`;
    const formattedNum = existingIncome?.number || nextFromList;

    const derived = deriveIncomeEntry({
      charge,
      allocations: allAllocations,
      payments: allPayments,
      existingEntry: existingIncome || null,
      number: formattedNum,
      nowIso
    });

    if (existingIncome) {
      await commitChange('income_entries', 'update', derived);
      setIncomeEntries(prev => prev.map(e => e.id === existingIncome.id ? derived : e));
    } else {
      await commitChange('income_entries', 'insert', derived);
      setIncomeEntries(prev => [...prev, derived]);
    }
    return derived;
  }, [commitChange]);

  /**
   * Oznaczenie lekcji jako odbytej (markLessonCompleted):
   * Tworzy należność (Charge) i automatycznie alokuje dostępną nadpłatę ucznia metodą FIFO (Opcja 1),
   * bez tworzenia nowego wpisu Payment ani podwójnego przychodu PIT.
   */
  const markLessonCompleted = useCallback(async (lessonId: UUID) => {
    const lesson = lessons.find(l => l.id === lessonId);
    if (!lesson) return;

    assertNotClosedPeriod(lesson.start_at);

    const nowIso = new Date().toISOString();
    const lessonDate = lesson.start_at.slice(0, 10);

    // 1. Update lesson status
    const updatedLesson: Lesson = {
      ...lesson,
      status: 'completed',
      version: lesson.status === 'completed' ? lesson.version : lesson.version + 1,
      updated_at: nowIso
    };
    await commitChange('lessons', 'update', updatedLesson);
    setLessons(prev => prev.map(l => l.id === lessonId ? updatedLesson : l));

    // 2. Load fresh financial data from IndexedDB and create Charge if missing
    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    const existingCharge = freshCharges.find(
      c => c.lesson_id === lesson.id &&
           c.charge_type === 'lesson' &&
           c.amount > 0 &&
           !freshCharges.some(sc => sc.reverses_charge_id === c.id)
    );

    let charge = existingCharge;
    let allCharges = freshCharges;
    if (!charge) {
      const newCharge: Charge = {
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
      await commitChange('charges', 'insert', newCharge);
      setCharges(prev => [...prev, newCharge]);
      charge = newCharge;
      allCharges = [...freshCharges, newCharge];
    }

    const activeCharge = charge!;

    // 3. Propose and apply FIFO credit allocations from student's unallocated prepayments
    const creditProposal = proposeCreditAllocationForCharge(
      activeCharge,
      freshPayments,
      freshAllocations,
      allCharges
    );

    const newCreditAllocs: PaymentAllocation[] = [];
    for (const item of creditProposal.allocations) {
      const alloc: PaymentAllocation = {
        id: generateUUID(),
        payment_id: item.paymentId,
        charge_id: activeCharge.id,
        amount: item.amount,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
      await commitChange('payment_allocations', 'insert', alloc);
      newCreditAllocs.push(alloc);
    }

    if (newCreditAllocs.length > 0) {
      setPaymentAllocations(prev => [...prev, ...newCreditAllocs]);
    }

    const allAllocations = [...freshAllocations, ...newCreditAllocs];

    // 4. Create or update IncomeEntry strictly from allocations
    const existingIncome = freshIncome.find(
      e => (e.charge_id && e.charge_id === activeCharge.id) ||
           (e.lesson_id && e.lesson_id === lesson.id) ||
           (!e.lesson_id && e.service_date === lessonDate && e.student_id === lesson.student_id)
    );
    if (
      !existingIncome ||
      newCreditAllocs.length > 0 ||
      existingIncome.charge_id !== activeCharge.id ||
      existingIncome.amount_due === 0
    ) {
      await syncIncomeForCharge(activeCharge, allAllocations, freshPayments, freshIncome, nowIso);
    }

    return {
      allocatedFromCredit: creditProposal.totalAllocatedFromCredit,
      remainingAmount: creditProposal.remainingChargeAmount,
      hasCrossQuarterWarning: creditProposal.hasCrossQuarterWarning
    };
  }, [lessons, assertNotClosedPeriod, commitChange, syncIncomeForCharge]);

  /**
   * POINT 2 FIX:
   * Recording payment for a completed lesson (pays remaining unpaid balance only).
   */
  const recordLessonPayment = useCallback(async (lessonId: UUID, method: PaymentMethod = 'blik') => {
    const lesson = lessons.find(l => l.id === lessonId);
    if (!lesson) return;

    const nowIso = new Date().toISOString();
    const dateToday = todayStr;
    const lessonDate = lesson.start_at.slice(0, 10);

    // Ensure lesson is completed and charge exists (also uses prepayment credit first)
    if (lesson.status !== 'completed') {
      await completeAndPayLesson(lessonId, method);
      return;
    }

    assertNotClosedPeriod(dateToday);

    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    let targetCharge = freshCharges.find(
      c => c.lesson_id === lesson.id &&
           c.charge_type === 'lesson' &&
           c.amount > 0 &&
           !freshCharges.some(sc => sc.reverses_charge_id === c.id)
    );

    let workingCharges = freshCharges;
    if (!targetCharge) {
      assertNotClosedPeriod(lessonDate);
      const createdCharge: Charge = {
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
      await commitChange('charges', 'insert', createdCharge);
      setCharges(prev => [...prev, createdCharge]);
      targetCharge = createdCharge;
      workingCharges = [...freshCharges, createdCharge];
    }

    // Najpierw użyj dostępnej nadpłaty ucznia (FIFO)
    const creditProposal = proposeCreditAllocationForCharge(
      targetCharge,
      freshPayments,
      freshAllocations,
      workingCharges
    );

    const amountToPay = creditProposal.remainingChargeAmount;

    // Ochrona przed zdublowaną wpłatą: jeśli należność jest już w pełni opłacona, nic nie rób
    if (creditProposal.totalAllocatedFromCredit === 0 && amountToPay <= 0) {
      return;
    }

    const createdAllocations: PaymentAllocation[] = [];
    for (const item of creditProposal.allocations) {
      const creditAlloc: PaymentAllocation = {
        id: generateUUID(),
        payment_id: item.paymentId,
        charge_id: targetCharge.id,
        amount: item.amount,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
      await commitChange('payment_allocations', 'insert', creditAlloc);
      createdAllocations.push(creditAlloc);
    }

    let currentPayments = freshPayments;
    if (amountToPay > 0) {
      const newPayment: Payment = {
        id: generateUUID(),
        student_id: lesson.student_id,
        amount: amountToPay,
        received_date: dateToday,
        method,
        description: `Płatność ${method.toUpperCase()} za lekcję z ${lessonDate}`,
        payment_type: 'wplata',
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
      await commitChange('payments', 'insert', newPayment);
      setPayments(prev => [...prev, newPayment]);
      currentPayments = [...freshPayments, newPayment];

      const remainderAlloc: PaymentAllocation = {
        id: generateUUID(),
        payment_id: newPayment.id,
        charge_id: targetCharge.id,
        amount: amountToPay,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
      await commitChange('payment_allocations', 'insert', remainderAlloc);
      createdAllocations.push(remainderAlloc);
    }

    if (createdAllocations.length > 0) {
      setPaymentAllocations(prev => [...prev, ...createdAllocations]);
    }

    const currentAllocs = [...freshAllocations, ...createdAllocations];
    await syncIncomeForCharge(targetCharge, currentAllocs, currentPayments, freshIncome, nowIso);
  }, [lessons, todayStr, assertNotClosedPeriod, completeAndPayLesson, commitChange, syncIncomeForCharge]);

  const updateLessonStatus = useCallback(async (lessonId: UUID, status: Lesson['status'], note?: string) => {
    const lesson = lessons.find(l => l.id === lessonId);
    if (!lesson) return;

    assertNotClosedPeriod(lesson.start_at);

    if (status === 'completed') {
      await markLessonCompleted(lessonId);
      return;
    }

    const nowIso = new Date().toISOString();
    const lessonDate = lesson.start_at.slice(0, 10);
    const year = Number(lessonDate.slice(0, 4));
    const nextIncomeNum = getNextIncomeNumber(year);

    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    const payload = buildLessonStatusChangePayload(
      lesson,
      status,
      freshCharges,
      freshAllocations,
      freshIncome,
      {
        note,
        nowIso,
        nextIncomeNumber: nextIncomeNum
      }
    );

    // 1. Update lesson
    await commitChange('lessons', 'update', payload.updatedLesson);
    setLessons(prev => prev.map(l => l.id === lessonId ? payload.updatedLesson : l));

    // 2. Commit storno charges if any (pure append-only financial reversal)
    for (const sc of payload.stornoCharges) {
      await commitChange('charges', 'insert', sc);
      setCharges(prev => [...prev, sc]);
    }

    // 3. Update income entries if any (zeroed out by storno)
    for (const ue of payload.updatedIncomeEntries) {
      await commitChange('income_entries', 'update', ue);
      setIncomeEntries(prev => prev.map(e => e.id === ue.id ? ue : e));
    }

    // 4. New cancellation fee charge if assessed
    if (payload.newCancellationCharge) {
      await commitChange('charges', 'insert', payload.newCancellationCharge);
      setCharges(prev => [...prev, payload.newCancellationCharge!]);
    }

    // 5. New cancellation income entry if assessed
    if (payload.newCancellationIncomeEntry) {
      await commitChange('income_entries', 'insert', payload.newCancellationIncomeEntry);
      setIncomeEntries(prev => [...prev, payload.newCancellationIncomeEntry!]);
    }
  }, [lessons, charges, paymentAllocations, incomeEntries, markLessonCompleted, assertNotClosedPeriod, commitChange, getNextIncomeNumber]);

  const rescheduleLesson = useCallback(async (lessonId: UUID, newStartIso: string) => {
    const lesson = lessons.find(l => l.id === lessonId);
    if (!lesson) return;

    assertNotClosedPeriod(lesson.start_at);
    assertNotClosedPeriod(newStartIso);

    const nowIso = new Date().toISOString();
    const updatedLesson: Lesson = {
      ...lesson,
      start_at: newStartIso,
      moved_from_lesson_id: lesson.moved_from_lesson_id || lesson.id,
      version: lesson.version + 1,
      updated_at: nowIso
    };

    const event: LessonEvent = {
      id: generateUUID(),
      lesson_id: lesson.id,
      event_type: 'rescheduled',
      old_val: lesson.start_at,
      new_val: newStartIso,
      timestamp: nowIso,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };

    await commitChange('lessons', 'update', updatedLesson);
    await commitChange('lesson_events', 'insert', event);

    setLessons(prev => prev.map(l => l.id === lessonId ? updatedLesson : l));
    setLessonEvents(prev => [...prev, event]);
  }, [lessons, assertNotClosedPeriod, commitChange]);

  const createLesson = useCallback(async (lessonData: Partial<Lesson>): Promise<Lesson> => {
    const startAt = lessonData.start_at || `${todayStr}T16:00:00`;
    assertNotClosedPeriod(startAt);

    const student = students.find(s => s.id === lessonData.student_id);
    const nowIso = new Date().toISOString();
    const newLesson: Lesson = {
      id: generateUUID(),
      student_id: lessonData.student_id || '',
      series_id: lessonData.series_id,
      start_at: startAt,
      duration_min: lessonData.duration_min || student?.default_duration_min || 60,
      status: lessonData.status || 'planned',
      price_snapshot: lessonData.price_snapshot ?? (student?.default_rate || 7000),
      subject: lessonData.subject || student?.subject || 'Matematyka',
      location: lessonData.location || 'student_home',
      notes: lessonData.notes || '',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };

    await commitChange('lessons', 'insert', newLesson);
    setLessons(prev => [...prev, newLesson]);

    if (newLesson.status === 'completed') {
      await markLessonCompleted(newLesson.id);
    }

    return newLesson;
  }, [students, todayStr, assertNotClosedPeriod, markLessonCompleted, commitChange]);

  const createStudent = useCallback(async (studentData: Partial<Student>, guardianData?: Partial<Guardian>): Promise<Student> => {
    const nowIso = new Date().toISOString();
    const studentId = generateUUID();
    const newStudent: Student = {
      id: studentId,
      first_name: studentData.first_name || '',
      last_name: studentData.last_name || '',
      phone: studentData.phone || '',
      email: studentData.email,
      grade_level: studentData.grade_level || 'Klasa 8',
      subject: studentData.subject || 'Matematyka',
      default_rate: studentData.default_rate || 7000,
      default_duration_min: studentData.default_duration_min || 60,
      preferred_slots: studentData.preferred_slots || '',
      start_date: studentData.start_date || todayStr,
      status: 'active',
      notes: studentData.notes || '',
      birth_day: studentData.birth_day,
      birth_month: studentData.birth_month,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };

    await commitChange('students', 'insert', newStudent);
    setStudents(prev => [...prev, newStudent]);

    const rh: RateHistory = {
      id: generateUUID(),
      student_id: studentId,
      rate: newStudent.default_rate,
      valid_from: newStudent.start_date,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };
    await commitChange('rate_history', 'insert', rh);
    setRateHistory(prev => [...prev, rh]);

    if (guardianData && guardianData.full_name) {
      const newGuardian: Guardian = {
        id: generateUUID(),
        student_id: studentId,
        full_name: guardianData.full_name,
        phone: guardianData.phone || '',
        email: guardianData.email,
        role: guardianData.role || 'Rodzic',
        is_payer: guardianData.is_payer ?? true,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
      await commitChange('guardians', 'insert', newGuardian);
      setGuardians(prev => [...prev, newGuardian]);
    }

    return newStudent;
  }, [todayStr, commitChange]);

  const updateStudent = useCallback(async (student: Student) => {
    const nowIso = new Date().toISOString();
    const updated = { ...student, version: student.version + 1, updated_at: nowIso };
    await commitChange('students', 'update', updated);
    setStudents(prev => prev.map(s => s.id === student.id ? updated : s));
  }, [commitChange]);

  const anonymizeStudent = useCallback(async (studentId: UUID) => {
    const student = students.find(s => s.id === studentId);
    if (!student) return;

    const nowIso = new Date().toISOString();
    const anonymized: Student = {
      ...student,
      first_name: 'Uczeń',
      last_name: `[Anonimizacja ${studentId.slice(-4)}]`,
      phone: '',
      email: undefined,
      notes: 'Dane osobowe zanonimizowane zgodnie z art. 17 RODO.',
      status: 'archived',
      version: student.version + 1,
      updated_at: nowIso
    };

    await commitChange('students', 'update', anonymized);
    setStudents(prev => prev.map(s => s.id === studentId ? anonymized : s));

    const studentGuardians = guardians.filter(g => g.student_id === studentId);
    for (const g of studentGuardians) {
      await commitChange('guardians', 'delete', g);
    }
    setGuardians(prev => prev.filter(g => g.student_id !== studentId));
  }, [students, guardians, commitChange]);

  const recordPayment = useCallback(async (paymentData: Partial<Payment>, autoAllocate = true): Promise<Payment> => {
    const receivedDate = paymentData.received_date || todayStr;
    assertNotClosedPeriod(receivedDate);

    const nowIso = new Date().toISOString();
    const newPayment: Payment = {
      id: generateUUID(),
      student_id: paymentData.student_id || '',
      amount: paymentData.amount || 0,
      received_date: receivedDate,
      method: paymentData.method || 'blik',
      description: paymentData.description || (paymentData.payment_type === 'zwrot' ? 'Zwrot nadpłaty' : 'Wpłata'),
      payment_type: paymentData.payment_type || 'wplata',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };

    await commitChange('payments', 'insert', newPayment);
    setPayments(prev => [...prev, newPayment]);

    if (autoAllocate && newPayment.student_id && newPayment.payment_type === 'wplata') {
      const db = await IDBManager.getDB();
      const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
      const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
      const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
      const freshLessons = await IDBManager.getAll<Lesson>(db, 'lessons');
      const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

      const studentCharges = freshCharges.filter(c => c.student_id === newPayment.student_id);
      const studentChargeIds = new Set(studentCharges.map(c => c.id));
      const studentAllocs = freshAllocations.filter(a => studentChargeIds.has(a.charge_id));

      const proposed = proposeFifoAllocation(
        newPayment.amount,
        studentCharges,
        studentAllocs,
        freshPayments,
        freshLessons
      );
      const newAllocs: PaymentAllocation[] = [];
      const affectedChargeIds = new Set<string>();

      for (const item of proposed.allocations) {
        const alloc: PaymentAllocation = {
          id: generateUUID(),
          payment_id: newPayment.id,
          charge_id: item.chargeId,
          amount: item.amount,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso
        };
        await commitChange('payment_allocations', 'insert', alloc);
        newAllocs.push(alloc);
        affectedChargeIds.add(item.chargeId);
      }
      if (newAllocs.length > 0) {
        setPaymentAllocations(prev => [...prev, ...newAllocs]);
      }

      // Update IncomeEntries for ALL affected charges (A4)
      const allUpdatedAllocs = [...freshAllocations, ...newAllocs];
      const allUpdatedPayments = freshPayments.some(p => p.id === newPayment.id)
        ? freshPayments
        : [...freshPayments, newPayment];
      const workingIncome = [...freshIncome];

      for (const chargeId of affectedChargeIds) {
        const ch = freshCharges.find(c => c.id === chargeId);
        if (ch) {
          const updatedEntry = await syncIncomeForCharge(ch, allUpdatedAllocs, allUpdatedPayments, workingIncome, nowIso);
          const idx = workingIncome.findIndex(e => e.id === updatedEntry.id);
          if (idx >= 0) workingIncome[idx] = updatedEntry;
          else workingIncome.push(updatedEntry);
        }
      }
    }

    return newPayment;
  }, [todayStr, assertNotClosedPeriod, commitChange, syncIncomeForCharge]);

  /**
   * Ręczne lub półautomatyczne rozliczenie istniejących zaległości ucznia ze zgromadzonej nadpłaty (FIFO).
   */
  const applyCreditToOpenCharges = useCallback(async (studentId: UUID): Promise<{ allocatedTotal: number; hasCrossQuarterWarning: boolean }> => {
    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshLessons = await IDBManager.getAll<Lesson>(db, 'lessons');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    const studentCharges = freshCharges.filter(c => c.student_id === studentId);
    const balanceMap = getChargesBalance(studentCharges, freshAllocations, freshPayments, freshLessons);
    const openCharges = Array.from(balanceMap.values())
      .filter(b => b.remainingAmount > 0 && b.charge.amount > 0)
      .sort((a, b) => a.charge.accrual_date.localeCompare(b.charge.accrual_date) || a.charge.created_at.localeCompare(b.charge.created_at));

    const nowIso = new Date().toISOString();
    let workingAllocations = [...freshAllocations];
    const createdAllocs: PaymentAllocation[] = [];
    const workingIncome = [...freshIncome];
    let allocatedTotal = 0;
    let hasCrossQuarterWarning = false;

    for (const item of openCharges) {
      const proposal = proposeCreditAllocationForCharge(item.charge, freshPayments, workingAllocations, freshCharges);
      if (proposal.totalAllocatedFromCredit <= 0) continue;

      for (const allocPlan of proposal.allocations) {
        const alloc: PaymentAllocation = {
          id: generateUUID(),
          payment_id: allocPlan.paymentId,
          charge_id: item.charge.id,
          amount: allocPlan.amount,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso
        };
        await commitChange('payment_allocations', 'insert', alloc);
        createdAllocs.push(alloc);
        workingAllocations.push(alloc);
      }

      allocatedTotal += proposal.totalAllocatedFromCredit;
      if (proposal.hasCrossQuarterWarning) hasCrossQuarterWarning = true;

      const updatedEntry = await syncIncomeForCharge(item.charge, workingAllocations, freshPayments, workingIncome, nowIso);
      const idx = workingIncome.findIndex(e => e.id === updatedEntry.id);
      if (idx >= 0) workingIncome[idx] = updatedEntry;
      else workingIncome.push(updatedEntry);
    }

    if (createdAllocs.length > 0) {
      setPaymentAllocations(prev => [...prev, ...createdAllocs]);
    }

    return { allocatedTotal, hasCrossQuarterWarning };
  }, [commitChange, syncIncomeForCharge]);

  const closePeriod = useCallback(async (periodId: UUID) => {
    if (offlineQueue.length > 0) {
      throw new Error('Zamknięcie okresu jest zablokowane: kolejka offline zawiera oczekujące zmiany. Połącz się z siecią i zsynchronizuj dane.');
    }

    const period = periods.find(p => p.id === periodId);
    if (!period) return;

    const nowIso = new Date().toISOString();
    const updatedPeriod: Period = {
      ...period,
      status: 'closed',
      closed_at: nowIso,
      version: period.version + 1,
      updated_at: nowIso
    };

    const reportData = buildMonthlyReport(
      period,
      lessons,
      charges,
      payments,
      paymentAllocations,
      students,
      legalParams
    );

    const snapshot = createSnapshotRecord(period.id, reportData, reportSnapshots);

    await commitChange('periods', 'update', updatedPeriod);
    await commitChange('report_snapshots', 'insert', snapshot);

    setPeriods(prev => prev.map(p => p.id === periodId ? updatedPeriod : p));
    setReportSnapshots(prev => [...prev, snapshot]);
  }, [offlineQueue.length, periods, lessons, charges, payments, paymentAllocations, students, legalParams, reportSnapshots, commitChange]);

  const reopenPeriodCorrection = useCallback(async (periodId: UUID, reason: string) => {
    const period = periods.find(p => p.id === periodId);
    if (!period) return;

    const reportData = buildMonthlyReport(
      period,
      lessons,
      charges,
      payments,
      paymentAllocations,
      students,
      legalParams
    );

    const newSnapshot = createSnapshotRecord(period.id, reportData, reportSnapshots, reason);
    await commitChange('report_snapshots', 'insert', newSnapshot);
    setReportSnapshots(prev => [...prev, newSnapshot]);
  }, [periods, lessons, charges, payments, paymentAllocations, students, legalParams, reportSnapshots, commitChange]);

  const updateLegalParams = useCallback(async (params: LegalParams) => {
    const nowIso = new Date().toISOString();
    const updated = { ...params, version: params.version + 1, updated_at: nowIso };
    await commitChange('legal_params', 'update', updated);
    setLegalParams(prev => prev.map(p => p.id === params.id ? updated : p));
  }, [commitChange]);

  const acceptLegalDeclaration = useCallback(async () => {
    const nowIso = new Date().toISOString();
    await updateSettings({ legal_declaration_accepted_at: nowIso });
  }, [updateSettings]);

  const syncNow = useCallback(async (): Promise<SyncResult> => {
    setSyncStatus({ isSyncing: true, message: 'Synchronizacja w toku...' });
    try {
      const res = await syncWithGas(settings, (msg) => {
        setSyncStatus(s => ({ ...s, message: msg }));
      });
      setSyncStatus({ isSyncing: false, message: res.message, lastResult: res });
      await refreshFromIDB();
      return res;
    } catch (err: any) {
      const errRes: SyncResult = {
        success: false,
        pushedCount: 0,
        pulledCount: 0,
        rejectedCount: 0,
        message: 'Błąd synchronizacji',
        error: err.message
      };
      setSyncStatus({ isSyncing: false, message: err.message, lastResult: errRes });
      return errRes;
    }
  }, [settings, refreshFromIDB]);

  const forcePushAll = useCallback(async (): Promise<SyncResult> => {
    setSyncStatus({ isSyncing: true, message: 'Wysyłanie całej bazy do Arkusza Google...' });
    try {
      const res = await forcePushAllData(settings, (msg) => {
        setSyncStatus(s => ({ ...s, message: msg }));
      });
      setSyncStatus({ isSyncing: false, message: res.message, lastResult: res });
      await refreshFromIDB();
      return res;
    } catch (err: any) {
      const errRes: SyncResult = {
        success: false,
        pushedCount: 0,
        pulledCount: 0,
        rejectedCount: 0,
        message: 'Błąd synchronizacji',
        error: err.message
      };
      setSyncStatus({ isSyncing: false, message: err.message, lastResult: errRes });
      return errRes;
    }
  }, [settings, refreshFromIDB]);

  const pullCleanFromGas = useCallback(async (): Promise<SyncResult> => {
    setSyncStatus({ isSyncing: true, message: 'Pobieranie czystych danych z Arkusza Google...' });
    try {
      const res = await pullCleanFromGasSync(settings, (msg) => {
        setSyncStatus(s => ({ ...s, message: msg }));
      });
      setSyncStatus({ isSyncing: false, message: res.message, lastResult: res });
      await refreshFromIDB();
      return res;
    } catch (err: any) {
      const errRes: SyncResult = {
        success: false,
        pushedCount: 0,
        pulledCount: 0,
        rejectedCount: 0,
        message: 'Błąd synchronizacji',
        error: err.message
      };
      setSyncStatus({ isSyncing: false, message: err.message, lastResult: errRes });
      return errRes;
    }
  }, [settings, refreshFromIDB]);

  const deleteCharge = useCallback(async (chargeId: UUID) => {
    const db = await IDBManager.getDB();
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    const target = freshCharges.find(c => c.id === chargeId);
    if (!target || target.amount <= 0) return;

    assertNotClosedPeriod(target.accrual_date);

    const alreadyStorned = freshCharges.some(sc => sc.reverses_charge_id === target.id);
    if (alreadyStorned) return;

    const nowIso = new Date().toISOString();
    const stornoCharge: Charge = {
      id: generateUUID(),
      student_id: target.student_id,
      lesson_id: target.lesson_id,
      package_id: target.package_id,
      amount: -target.amount,
      accrual_date: target.accrual_date,
      charge_type: target.charge_type,
      reverses_charge_id: target.id,
      description: `Storno: ${target.description || 'Należność'}`,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso
    };
    await commitChange('charges', 'insert', stornoCharge);
    setCharges(prev => [...prev, stornoCharge]);

    // Wyzeruj powiązany wpis w ewidencji (niezależnie od wcześniejszych alokacji - środki wracają do nadpłaty ucznia)
    const matchingIncomes = freshIncome.filter(
      e => (e.charge_id === target.id || (!e.charge_id && target.lesson_id && e.lesson_id === target.lesson_id)) &&
           (e.amount_due > 0 || e.amount_received > 0 || e.status !== 'paid')
    );
    for (const inc of matchingIncomes) {
      const updatedInc: IncomeEntry = {
        ...inc,
        amount_due: 0,
        amount_received: 0,
        received_date: undefined,
        status: 'paid',
        version: inc.version + 1,
        updated_at: nowIso
      };
      await commitChange('income_entries', 'update', updatedInc);
      setIncomeEntries(prev => prev.map(e => e.id === updatedInc.id ? updatedInc : e));
    }
  }, [assertNotClosedPeriod, commitChange]);

  /**
   * Anuluje (stornuje) omyłkową wpłatę poprzez dodanie wpisu 'storno' i aktualizację ewidencji.
   */
  const cancelPayment = useCallback(async (paymentId: UUID, reason = 'Błędna wpłata') => {
    const db = await IDBManager.getDB();
    const freshPayments = await IDBManager.getAll<Payment>(db, 'payments');
    const freshAllocations = await IDBManager.getAll<PaymentAllocation>(db, 'payment_allocations');
    const freshCharges = await IDBManager.getAll<Charge>(db, 'charges');
    const freshIncome = await IDBManager.getAll<IncomeEntry>(db, 'income_entries');

    const originalPayment = freshPayments.find(p => p.id === paymentId);
    if (!originalPayment) throw new Error('Nie znaleziono wskazanej wpłaty.');

    assertNotClosedPeriod(originalPayment.received_date);

    const nowIso = new Date().toISOString();
    const { stornoPayment } = buildCancelPaymentPayload(originalPayment, freshPayments, reason, nowIso);

    await commitChange('payments', 'insert', stornoPayment);
    setPayments(prev => [...prev, stornoPayment]);

    const updatedPayments = [...freshPayments, stornoPayment];
    const affectedChargeIds = new Set(
      freshAllocations.filter(a => a.payment_id === originalPayment.id).map(a => a.charge_id)
    );

    const workingIncome = [...freshIncome];
    for (const chId of affectedChargeIds) {
      const ch = freshCharges.find(c => c.id === chId);
      if (ch && ch.amount > 0 && !freshCharges.some(sc => sc.reverses_charge_id === ch.id)) {
        const updatedInc = await syncIncomeForCharge(ch, freshAllocations, updatedPayments, workingIncome, nowIso);
        const idx = workingIncome.findIndex(e => e.id === updatedInc.id);
        if (idx >= 0) workingIncome[idx] = updatedInc;
        else workingIncome.push(updatedInc);
      }
    }
  }, [assertNotClosedPeriod, commitChange, syncIncomeForCharge]);

  const testConnection = useCallback(async (url: string, token: string) => {
    return await testGasConnection(url, token);
  }, []);

  const exportBackup = useCallback(async () => {
    return await IDBManager.exportBackupJSON();
  }, []);

  const restoreBackup = useCallback(async (jsonStr: string) => {
    await IDBManager.restoreFromJSON(jsonStr);
    await refreshFromIDB();
  }, [refreshFromIDB]);

  const clearUserData = useCallback(async () => {
    await IDBManager.clearAllUserData();
    await refreshFromIDB();
  }, [refreshFromIDB]);

  const loadDemoData = useCallback(async () => {
    const db = await IDBManager.getDB();
    await IDBManager.clearAllUserData();
    await IDBManager.seedDemoData(db);
    await refreshFromIDB();
  }, [refreshFromIDB]);

  const retryRejectedOperation = useCallback(async (opId: UUID) => {
    const db = await IDBManager.getDB();
    const op = await IDBManager.get<OfflineOperation>(db, 'rejected_operations', opId);
    if (op) {
      await IDBManager.delete('rejected_operations', opId);
      const queuedOp = await IDBManager.queueOperation(op.table, op.action, op.record);
      setRejectedOperations(prev => prev.filter(o => o.op_id !== opId));
      setOfflineQueue(prev => [...prev, queuedOp]);
      await syncNow();
    }
  }, [syncNow]);

  const retryAllRejectedOperations = useCallback(async () => {
    const db = await IDBManager.getDB();
    const allRejected = await IDBManager.getAll<OfflineOperation>(db, 'rejected_operations');
    const newQueued: OfflineOperation[] = [];
    for (const op of allRejected) {
      await IDBManager.delete('rejected_operations', op.op_id);
      const queuedOp = await IDBManager.queueOperation(op.table, op.action, op.record);
      newQueued.push(queuedOp);
    }
    setRejectedOperations([]);
    setOfflineQueue(prev => [...prev, ...newQueued]);
    await syncNow();
  }, [syncNow]);

  const dismissRejectedOperation = useCallback(async (opId: UUID) => {
    await IDBManager.delete('rejected_operations', opId);
    setRejectedOperations(prev => prev.filter(op => op.op_id !== opId));
  }, []);

  const clearAllRejectedOperations = useCallback(async () => {
    const db = await IDBManager.getDB();
    const tx = db.transaction('rejected_operations', 'readwrite');
    tx.objectStore('rejected_operations').clear();
    await new Promise((res, rej) => {
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
    setRejectedOperations([]);
  }, []);

  const exportReportToDrive = useCallback(async (periodId: UUID, reportData: any) => {
    return await exportReportViaGas(settings, periodId, reportData);
  }, [settings]);

  const syncLessonCalendar = useCallback(async (lesson: Lesson, studentName?: string) => {
    return await syncLessonToCalendarViaGas(settings, lesson, studentName);
  }, [settings]);

  const value = useMemo(() => ({
    isReady,
    isLocked,
    unlockWithPin,
    lockApp,
    setAppPin,
    students,
    guardians,
    rateHistory,
    lessonSeries,
    lessons,
    charges,
    payments,
    paymentAllocations,
    packages,
    incomeEntries,
    legalParams,
    periods,
    reportSnapshots,
    auditLogs,
    settings,
    offlineQueue,
    rejectedOperations,
    todayStr,
    activeLegalParam,
    limitStatus,
    unconfirmedLessons,
    offlineQueueCount: offlineQueue.length,
    rejectedOperationsCount: rejectedOperations.length,
    dataWarnings,
    completeAndPayLesson,
    markLessonCompleted,
    recordLessonPayment,
    applyCreditToOpenCharges,
    updateLessonStatus,
    rescheduleLesson,
    createLesson,
    createStudent,
    updateStudent,
    anonymizeStudent,
    recordPayment,
    cancelPayment,
    closePeriod,
    reopenPeriodCorrection,
    updateLegalParams,
    updateSettings,
    acceptLegalDeclaration,
    dismissRejectedOperation,
    clearAllRejectedOperations,
    retryRejectedOperation,
    retryAllRejectedOperations,
    syncStatus,
    syncNow,
    forcePushAll,
    pullCleanFromGas,
    deleteCharge,
    testConnection,
    exportBackup,
    restoreBackup,
    clearUserData,
    loadDemoData,
    exportReportToDrive,
    syncLessonCalendar
  }), [
    isReady,
    isLocked,
    unlockWithPin,
    lockApp,
    setAppPin,
    students,
    guardians,
    rateHistory,
    lessonSeries,
    lessons,
    charges,
    payments,
    paymentAllocations,
    packages,
    incomeEntries,
    legalParams,
    periods,
    reportSnapshots,
    auditLogs,
    settings,
    offlineQueue,
    rejectedOperations,
    todayStr,
    activeLegalParam,
    limitStatus,
    unconfirmedLessons,
    dataWarnings,
    completeAndPayLesson,
    markLessonCompleted,
    recordLessonPayment,
    applyCreditToOpenCharges,
    updateLessonStatus,
    rescheduleLesson,
    createLesson,
    createStudent,
    updateStudent,
    anonymizeStudent,
    recordPayment,
    cancelPayment,
    closePeriod,
    reopenPeriodCorrection,
    updateLegalParams,
    updateSettings,
    acceptLegalDeclaration,
    dismissRejectedOperation,
    clearAllRejectedOperations,
    retryRejectedOperation,
    retryAllRejectedOperations,
    syncStatus,
    syncNow,
    forcePushAll,
    pullCleanFromGas,
    deleteCharge,
    testConnection,
    exportBackup,
    restoreBackup,
    clearUserData,
    loadDemoData,
    exportReportToDrive,
    syncLessonCalendar
  ]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return context;
};
