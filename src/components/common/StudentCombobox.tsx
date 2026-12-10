import React, { useState, useMemo, useRef, useEffect } from 'react';
import { Guardian, Student } from '../../domain/types';
import { Money } from '../../domain/money';
import { matchesStudentQuery } from '../../domain/studentSearch';
import { IconX, IconSearch } from './Icons';

interface StudentComboboxProps {
  students: Student[];
  guardians: Guardian[];
  value: string;
  onChange: (studentId: string) => void;
  placeholder?: string;
  studentCreditMap?: Map<string, number>;
  showRate?: boolean;
}

export const StudentCombobox: React.FC<StudentComboboxProps> = ({
  students,
  guardians,
  value,
  onChange,
  placeholder = 'Wpisz imię, nazwisko, rodzica lub telefon...',
  studentCreditMap,
  showRate = true
}) => {
  const selectedStudent = useMemo(
    () => students.find(s => s.id === value) || null,
    [students, value]
  );

  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const filteredStudents = useMemo(() => {
    const matches = students.filter(s => matchesStudentQuery(s, guardians, query));
    return matches.sort((a, b) => {
      // Active students first, then alphabetical by last name
      if (a.status === 'active' && b.status !== 'active') return -1;
      if (a.status !== 'active' && b.status === 'active') return 1;
      return `${a.last_name} ${a.first_name}`.localeCompare(`${b.last_name} ${b.first_name}`, 'pl');
    });
  }, [students, guardians, query]);

  if (selectedStudent && !isOpen) {
    const credit = studentCreditMap?.get(selectedStudent.id) || 0;
    return (
      <div
        ref={containerRef}
        className="ios-input"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          cursor: 'pointer'
        }}
        onClick={() => {
          setQuery('');
          setIsOpen(true);
        }}
      >
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <strong>{selectedStudent.first_name} {selectedStudent.last_name}</strong>
          {showRate && (
            <span style={{ color: 'var(--ios-text-secondary)', fontSize: 12 }}>
              {' '}({Money.format(selectedStudent.default_rate)})
            </span>
          )}
          {credit > 0 && (
            <span style={{ color: 'var(--ios-green)', fontSize: 12, fontWeight: 600 }}>
              {' '}• +{Money.format(credit)}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="Wyczyść wybór ucznia"
          onClick={e => {
            e.stopPropagation();
            onChange('');
            setQuery('');
            setIsOpen(true);
          }}
          style={{
            border: 'none',
            background: 'rgba(142,142,147,0.18)',
            color: 'var(--ios-text-secondary)',
            borderRadius: '50%',
            width: 24,
            height: 24,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            flexShrink: 0
          }}
        >
          <IconX size={13} />
        </button>
      </div>
    );
  }

  return (
    <div ref={containerRef} style={{ position: 'relative' }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
        <span style={{ position: 'absolute', left: 10, color: 'var(--ios-text-secondary)', pointerEvents: 'none', display: 'flex' }}>
          <IconSearch size={15} />
        </span>
        <input
          type="text"
          className="ios-input"
          style={{ paddingLeft: 32, paddingRight: query ? 32 : 10 }}
          value={query}
          placeholder={placeholder}
          onFocus={() => setIsOpen(true)}
          onChange={e => {
            setQuery(e.target.value);
            setIsOpen(true);
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="Wyczyść wyszukiwanie"
            onClick={() => {
              setQuery('');
              setIsOpen(true);
            }}
            style={{
              position: 'absolute',
              right: 8,
              border: 'none',
              background: 'none',
              color: 'var(--ios-text-secondary)',
              cursor: 'pointer',
              display: 'flex',
              padding: 4
            }}
          >
            <IconX size={14} />
          </button>
        )}
      </div>

      {isOpen && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: 'calc(100% + 4px)',
            maxHeight: 220,
            overflowY: 'auto',
            background: 'var(--ios-card-bg)',
            border: '1px solid var(--ios-border)',
            borderRadius: 12,
            boxShadow: '0 8px 24px rgba(0,0,0,0.16)',
            zIndex: 40
          }}
        >
          {filteredStudents.length === 0 ? (
            <div style={{ padding: '12px 14px', fontSize: 13, color: 'var(--ios-text-secondary)' }}>
              Nie znaleziono ucznia dla „{query}”.
            </div>
          ) : (
            filteredStudents.map(s => {
              const credit = studentCreditMap?.get(s.id) || 0;
              const studentGuardians = guardians.filter(g => g.student_id === s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    onChange(s.id);
                    setQuery('');
                    setIsOpen(false);
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    border: 'none',
                    borderBottom: '1px solid var(--ios-separator)',
                    background: s.id === value ? 'rgba(0,122,255,0.1)' : 'transparent',
                    color: 'var(--ios-text-primary)',
                    padding: '10px 12px',
                    cursor: 'pointer',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8
                  }}
                >
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>
                      {s.first_name} {s.last_name}
                      {s.status !== 'active' && (
                        <span style={{ fontSize: 10, color: 'var(--ios-text-secondary)', marginLeft: 6 }}>
                          ({s.status})
                        </span>
                      )}
                    </div>
                    {(s.phone || studentGuardians.length > 0) && (
                      <div style={{ fontSize: 11, color: 'var(--ios-text-secondary)' }}>
                        {[s.phone, studentGuardians.map(g => g.full_name).join(', ')].filter(Boolean).join(' • ')}
                      </div>
                    )}
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    {showRate && (
                      <div style={{ fontSize: 12, fontWeight: 600 }}>
                        {Money.format(s.default_rate)}
                      </div>
                    )}
                    {credit > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--ios-green)', fontWeight: 700 }}>
                        +{Money.format(credit)}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
