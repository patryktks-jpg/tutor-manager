import React from 'react';
import { IDBManager } from '../../db/idb';
import { getLastPreCleanBackup } from '../../db/sync';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: ''
    };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Nieznany błąd interfejsu'
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('ErrorBoundary caught error:', error, info);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleEmergencyBackup = async () => {
    try {
      const jsonStr = await IDBManager.exportBackupJSON();
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `tutor_manager_emergency_backup_${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      const preClean = getLastPreCleanBackup();
      if (preClean?.json) {
        const blob = new Blob([preClean.json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `tutor_manager_preclean_backup_${new Date().toISOString().slice(0, 10)}.json`;
        link.click();
        URL.revokeObjectURL(url);
      } else {
        alert('Nie udało się odczytać bazy danych do eksportu awaryjnego.');
      }
    }
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
            background: 'var(--ios-system-bg, #f2f2f7)',
            color: 'var(--ios-text-primary, #1c1c1e)'
          }}
        >
          <div
            className="ios-card"
            style={{ maxWidth: 420, width: '100%', padding: 20, textAlign: 'center' }}
          >
            <div style={{ fontSize: 36, marginBottom: 8 }}>⚠️</div>
            <h2 style={{ fontSize: 19, fontWeight: 800, marginBottom: 8 }}>
              Wystąpił nieoczekiwany błąd
            </h2>
            <p style={{ fontSize: 13, color: 'var(--ios-text-secondary)', marginBottom: 14, lineHeight: 1.4 }}>
              Twoje dane w bazie lokalnej pozostają bezpieczne. Odśwież aplikację lub pobierz kopię zapasową.
            </p>
            {this.state.errorMessage && (
              <div
                style={{
                  fontSize: 11,
                  padding: 8,
                  borderRadius: 8,
                  background: 'rgba(255,59,48,0.08)',
                  color: 'var(--ios-red, #ff3b30)',
                  marginBottom: 16,
                  wordBreak: 'break-word'
                }}
              >
                {this.state.errorMessage}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button
                type="button"
                onClick={this.handleReload}
                className="ios-btn ios-btn-primary"
                style={{ width: '100%', fontWeight: 700 }}
              >
                Odśwież aplikację
              </button>
              <button
                type="button"
                onClick={this.handleEmergencyBackup}
                className="ios-btn ios-btn-secondary"
                style={{ width: '100%' }}
              >
                Pobierz awaryjną kopię danych (.json)
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
