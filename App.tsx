import React, { useCallback, useEffect, useState } from 'react';
import { api, subscribeQueueUpdates } from './api/client';
import { LiveBoard } from './components/LiveBoard';
import { Navbar, type ActiveTab } from './components/Navbar';
import { PatientPortal } from './components/PatientPortal';
import { StaffPortal } from './components/StaffPortal';
import { TokenTracker } from './components/TokenTracker';
import { LanguageProvider, useLanguage } from './i18n/LanguageContext';
import type { OverviewResponse } from './types';

const QueueLessShell: React.FC = () => {
  const { t } = useLanguage();
  const [activeTab, setActiveTab] = useState<ActiveTab>('patient');
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [trackTokenQuery, setTrackTokenQuery] = useState('');

  const fetchOverview = useCallback(async () => {
    try {
      const data = await api.getOverview();
      setOverview(data);
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview, refreshSignal]);

  useEffect(() => {
    const unsub = subscribeQueueUpdates(
      () => setRefreshSignal((s) => s + 1),
      (connected) => setLiveConnected(connected)
    );
    return unsub;
  }, []);

  const handleTrackToken = (tokenNumber: string) => {
    setTrackTokenQuery(tokenNumber);
    setActiveTab('track');
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <Navbar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        liveConnected={liveConnected}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
        {activeTab === 'patient' && (
          <PatientPortal
            overview={overview}
            onBooked={() => setRefreshSignal((s) => s + 1)}
            onTrackToken={handleTrackToken}
          />
        )}
        {activeTab === 'track' && (
          <TokenTracker initialToken={trackTokenQuery} refreshSignal={refreshSignal} />
        )}
        {activeTab === 'board' && <LiveBoard refreshSignal={refreshSignal} />}
        {activeTab === 'staff' && (
          <StaffPortal
            overview={overview}
            refreshSignal={refreshSignal}
            onDataChanged={() => setRefreshSignal((s) => s + 1)}
          />
        )}
      </main>

      <footer className="no-print border-t border-slate-200 bg-white py-4 px-6 text-center text-xs text-slate-500">
        {t('appName')} — {t('appTagline')}
      </footer>
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <LanguageProvider>
      <QueueLessShell />
    </LanguageProvider>
  );
};

export default App;
