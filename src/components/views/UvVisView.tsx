import React, { useState } from 'react';
import { Activity, ListChecks, Sparkles } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { NanoDropPanel } from '../robot/NanoDropPanel';
import { PlateUvPredictorPanel } from '../robot/PlateUvPredictorPanel';
import { SampleListDilutionPanel } from '../robot/SampleListDilutionPanel';
import type { ParsedNanoDropDataset } from '../../utils/nanodropParser';

const noopCommand = async () => undefined;

export const UvVisView: React.FC = () => {
  const { toast } = useApp();
  const [uvMode, setUvMode] = useState<'viewer' | 'predict' | 'samples'>('viewer');
  const [measuredDataset, setMeasuredDataset] = useState<ParsedNanoDropDataset | null>(null);

  return (
    <div className="wrap">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 14,
          paddingBottom: 10,
          borderBottom: '1px solid var(--line2)',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: 'var(--fg)' }}>
            UV-Vis Spectroscopy
          </h2>
          <div style={{ fontSize: 12.5, color: 'var(--mut)', marginTop: 2 }}>
            {uvMode === 'viewer'
              ? 'Inspect measured NanoDrop spectra, plan 0.50–1.00 AU dilutions, and deconvolve mixtures.'
              : uvMode === 'predict'
                ? 'Predict 54-well plate UV-Vis spectra, product wavelength shifts, and pre-run dilution factors.'
                : 'Paste a list of compounds with concentrations and get a dilution for each one.'}
          </div>
        </div>

        <div className="seg">
          <button
            type="button"
            className={uvMode === 'viewer' ? 'on' : ''}
            onClick={() => setUvMode('viewer')}
          >
            <Activity size={14} />
            Measured Spectra &amp; Analysis
          </button>
          <button
            type="button"
            className={uvMode === 'predict' ? 'on' : ''}
            onClick={() => setUvMode('predict')}
          >
            <Sparkles size={14} />
            Plate UV Prediction
          </button>
          <button
            type="button"
            className={uvMode === 'samples' ? 'on' : ''}
            onClick={() => setUvMode('samples')}
          >
            <ListChecks size={14} />
            Sample List Dilution
          </button>
        </div>
      </div>

      {/* Keep both panels mounted so loaded NanoDrop datasets and plate predictions stay intact across switches */}
      <div style={{ display: uvMode === 'viewer' ? 'block' : 'none' }}>
        <NanoDropPanel
          section="viewer"
          hw={null}
          cmdBusy={false}
          onRunCommand={noopCommand}
          onToast={toast}
          onDatasetChange={setMeasuredDataset}
          externalDataset={measuredDataset}
        />
      </div>

      <div style={{ display: uvMode === 'predict' ? 'block' : 'none' }}>
        <PlateUvPredictorPanel
          measuredDataset={measuredDataset}
          onMeasuredDatasetChange={setMeasuredDataset}
        />
      </div>

      <div style={{ display: uvMode === 'samples' ? 'block' : 'none' }}>
        <SampleListDilutionPanel
          measuredDataset={measuredDataset}
          onMeasuredDatasetChange={setMeasuredDataset}
        />
      </div>
    </div>
  );
};
