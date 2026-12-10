/**
 * Money module - Strict integer grosze operations.
 * NO float numbers are ever used for monetary state.
 * 1 PLN = 100 groszy.
 */

export interface MoneyParseResult {
  ok: boolean;
  grosze: number;
  error: string | null;
}

export interface MoneyParseOptions {
  allowEmpty?: boolean;
  allowNegative?: boolean;
}

export class Money {
  /**
   * Asserts that a value is a valid integer representing grosze.
   */
  public static assertInteger(grosze: number): void {
    if (!Number.isSafeInteger(grosze)) {
      throw new TypeError(`Expected integer grosze, got ${grosze}`);
    }
  }

  /**
   * Format grosze to Polish currency string: e.g. 7000 -> "70,00 zł", 1081350 -> "10 813,50 zł"
   */
  public static format(grosze: number, showCurrency = true): string {
    Money.assertInteger(grosze);
    const sign = grosze < 0 ? '-' : '';
    const abs = Math.abs(grosze);
    const zloty = Math.floor(abs / 100);
    const gr = abs % 100;

    // Polish thousand grouping with space: 10 813
    const formattedZloty = zloty.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    const formattedGr = gr.toString().padStart(2, '0');
    const result = `${sign}${formattedZloty},${formattedGr}`;
    return showCurrency ? `${result} zł` : result;
  }

  /**
   * Non-throwing parser for UI inputs.
   * Supports Polish decimals ("70,50", "1 200,50 zł", "1.200,50") and standard decimals ("70.50", "1,200.50").
   * Rejects invalid strings ("7o", "-", "70,", "70,123") without throwing.
   */
  public static tryParse(
    input: string | number | null | undefined,
    opts?: MoneyParseOptions
  ): MoneyParseResult {
    const allowEmpty = opts?.allowEmpty !== false;
    const allowNegative = opts?.allowNegative === true;

    if (typeof input === 'number') {
      if (!Number.isFinite(input)) {
        return { ok: false, grosze: 0, error: 'Nieprawidłowa kwota' };
      }
      if (!allowNegative && input < 0) {
        return { ok: false, grosze: 0, error: 'Kwota nie może być ujemna' };
      }
      return { ok: true, grosze: Math.round(input * 100), error: null };
    }

    if (input === null || input === undefined) {
      return allowEmpty
        ? { ok: true, grosze: 0, error: null }
        : { ok: false, grosze: 0, error: 'Podaj kwotę' };
    }

    if (typeof input !== 'string') {
      return { ok: false, grosze: 0, error: 'Nieprawidłowy typ kwoty' };
    }

    let cleaned = input
      .trim()
      .replace(/zł|pln/gi, '')
      .replace(/[\s\u00A0]+/g, '');

    if (!cleaned) {
      return allowEmpty
        ? { ok: true, grosze: 0, error: null }
        : { ok: false, grosze: 0, error: 'Podaj kwotę' };
    }

    let isNegative = false;
    if (cleaned.startsWith('-')) {
      isNegative = true;
      cleaned = cleaned.slice(1);
    } else if (cleaned.startsWith('+')) {
      cleaned = cleaned.slice(1);
    }

    if (isNegative && !allowNegative) {
      return { ok: false, grosze: 0, error: 'Kwota nie może być ujemna' };
    }

    if (!cleaned) {
      return { ok: false, grosze: 0, error: 'Nieprawidłowy format kwoty (np. 70 lub 70,50)' };
    }

    let normalized = cleaned;

    // Polish thousands format with dot grouping and optional comma decimal: "1.200,50" or "1.200"
    if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(cleaned) || /^\d{1,3}(,\d{3}){2,}$/.test(cleaned)) {
      // English thousands format ("1,200.50" or "1,200,000"); keep single "70,123" as invalid decimal
      normalized = cleaned.replace(/,/g, '');
    } else {
      // Single decimal separator (comma or dot)
      normalized = cleaned.replace(/,/g, '.');
    }

    if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
      return { ok: false, grosze: 0, error: 'Nieprawidłowy format kwoty (np. 70 lub 70,50)' };
    }

    const [zlPart, grPart = ''] = normalized.split('.');
    const zl = parseInt(zlPart, 10);
    const gr = parseInt(grPart.padEnd(2, '0'), 10);
    const grosze = (zl * 100 + gr) * (isNegative ? -1 : 1);

    if (!Number.isSafeInteger(grosze)) {
      return { ok: false, grosze: 0, error: 'Kwota jest zbyt duża' };
    }

    return { ok: true, grosze, error: null };
  }

  /**
   * Parse user input like "70", "70,50", "1.200,50", "10 813,50 zł" to integer grosze.
   * Throws Error on invalid format. Prefer Money.tryParse() in React render paths.
   */
  public static parse(input: string | number): number {
    const res = Money.tryParse(input, { allowEmpty: true, allowNegative: false });
    if (!res.ok) {
      throw new Error(`Nieprawidłowa kwota: "${input}"`);
    }
    return res.grosze;
  }

  public static add(a: number, b: number): number {
    Money.assertInteger(a);
    Money.assertInteger(b);
    return a + b;
  }

  public static subtract(a: number, b: number): number {
    Money.assertInteger(a);
    Money.assertInteger(b);
    return a - b;
  }

  /**
   * Multiplies grosze by an integer or percentage factor (e.g. 225% factor, or 50% cancellation fee).
   * Result is rounded strictly using Math.round to integer grosze.
   */
  public static multiplyPercent(grosze: number, percent: number): number {
    Money.assertInteger(grosze);
    return Math.round((grosze * percent) / 100);
  }

  public static isZero(grosze: number): boolean {
    return grosze === 0;
  }

  public static isPositive(grosze: number): boolean {
    return grosze > 0;
  }
}
