import { Guardian, Student } from './types';

/**
 * Normalizes Polish text for diacritic-insensitive search.
 * Maps ł/Ł -> l and strips combining accents (ą->a, ć->c, ę->e, ń->n, ó->o, ś->s, ź/ż->z).
 */
export function normalizeSearchText(input: string | undefined | null): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Matches a student against a search query across:
 * - first name & last name (in any order, diacritic-insensitive)
 * - phone number (ignoring spaces/dashes)
 * - grade level & notes
 * - linked guardian full_name and phone
 */
export function matchesStudentQuery(
  student: Student,
  guardians: Guardian[],
  query: string
): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return true;

  const tokens = normalizedQuery.split(' ').filter(Boolean);
  if (tokens.length === 0) return true;

  const studentGuardians = guardians.filter(g => g.student_id === student.id);

  const haystackParts = [
    student.first_name,
    student.last_name,
    student.phone,
    student.grade_level,
    student.subject,
    student.notes,
    ...studentGuardians.flatMap(g => [g.full_name, g.phone])
  ];

  const haystack = normalizeSearchText(haystackParts.filter(Boolean).join(' '));
  const digitsHaystack = [student.phone, ...studentGuardians.map(g => g.phone)]
    .filter(Boolean)
    .map(p => p.replace(/\D/g, ''))
    .join(' ');

  return tokens.every(token => {
    if (haystack.includes(token)) return true;
    const tokenDigits = token.replace(/\D/g, '');
    if (tokenDigits.length >= 2 && digitsHaystack.includes(tokenDigits)) {
      return true;
    }
    return false;
  });
}
