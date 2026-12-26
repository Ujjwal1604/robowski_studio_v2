import React, { useEffect, useState } from 'react';
import { useApp } from './context/AppContext';
import {
  Header,
  StepsNav,
  SummaryStrip,
  SetupView,
  CombinationsView,
  PredictionView,
  DeckView,
  RobotView,
  UvVisView,
  ExportView,
  TlcView,
  DataAnalysisView,
  ElnView,
  RunsView,
  CompareView,
  CatalogueView,
  PreviewModal,
  Toast,
  Tooltip,
  BottomStepper,
  CommandPalette,
} from './components';

export const App: React.FC = () => {
  const { view, saveRun, closePreview, previewModal } = useApp();
  const [mountedViews, setMountedViews] = useState<Record<string, boolean>>(() => ({
    [view]: true,
  }));

  useEffect(() => {
    setMountedViews((prev) => (prev[view] ? prev : { ...prev, [view]: true }));
  }, [view]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRun(false);
      }
      if (e.key === 'Escape' && previewModal) {
        closePreview();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [saveRun, previewModal, closePreview]);

  // Views that are reference shelves rather than steps of a run: they carry no step nav.
  const isStandaloneView = view === 'runs' || view === 'compare' || view === 'catalogue';

  return (
    <div id="app">
      <Header />
      {!isStandaloneView && (
        <div className="stepsbar">
          <StepsNav />
        </div>
      )}

      {!isStandaloneView && <SummaryStrip />}

      <main id="main">
        {view === 'setup' && <SetupView />}
        {view === 'combos' && <CombinationsView />}
        {mountedViews.predict && (
          <div style={{ display: view === 'predict' ? 'block' : 'none' }}>
            <PredictionView />
          </div>
        )}
        {view === 'deck' && <DeckView />}
        {view === 'robot' && <RobotView />}
        {mountedViews.uv && (
          <div style={{ display: view === 'uv' ? 'block' : 'none' }}>
            <UvVisView />
          </div>
        )}
        <div style={{ display: view === 'tlc' ? 'block' : 'none' }}>
          <TlcView />
        </div>
        {mountedViews.analysis && (
          <div style={{ display: view === 'analysis' ? 'block' : 'none' }}>
            <DataAnalysisView />
          </div>
        )}
        {view === 'eln' && <ElnView />}
        {view === 'export' && <ExportView />}
        {view === 'runs' && <RunsView />}
        {view === 'compare' && <CompareView />}
        {view === 'catalogue' && <CatalogueView />}
      </main>

      <BottomStepper />
      <CommandPalette />
      <PreviewModal />
      <Toast />
      <Tooltip />
    </div>
  );
};
