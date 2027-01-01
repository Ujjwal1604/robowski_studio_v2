import React, { useState } from 'react';
import { Activity, ListChecks, Sparkles } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { NanoDropPanel } from '../robot/NanoDropPanel';
import { PlateUvPredictorPanel } from '../robot/PlateUvPredictorPanel';
import { SampleListDilutionPanel } from '../robot/SampleListDilutionPanel';
import type { ParsedNanoDropDataset } from '../../utils/nanodropParser';
import {
  DEFAULT_UV_CONDITIONS,
  type UvMeasurementConditions,
} from '../../engine/predictor/uvConditions';

const noopCommand = async () => undefined;

export const UvVisView: React.FC = () => {
  const { toast, state } = useApp();
  const [uvMode, setUvMode] = useState<'viewer' | 'predict' | 'samples'>('viewer');
  const [measuredDataset, setMeasuredDataset] = useState<ParsedNanoDropDataset | null>(null);
  /**
   * The cell, the blank and the baseline, owned here because the dataset is owned here. Both
   * tabs read the same file, so letting each keep its own idea of how it was measured meant a
   * 1 mm reading on one tab could be a 1 cm reading on the other, and the blank you picked in
   * the viewer was not the blank the forecast subtracted.
   */
  const [uvConditions, setUvConditions] = useState<UvMeasurementConditions>(DEFAULT_UV_CONDITIONS);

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
          {/* Said as what you are trying to do. The old lines quoted a 0.50-1.00 AU window that
              no longer matched either panel, and leaned on words - deconvolve, NanoDrop, AU -
              that someone new to UV has no way to act on. */}
          <div style={{ fontSize: 12.5, color: 'var(--mut)', marginTop: 2 }}>
            {uvMode === 'viewer'
              ? 'You already measured something. Load the readings, see them on a chart, work out how much to dilute, and find out what a mixture is made of.'
              : uvMode === 'predict'
                ? 'You have a plate planned but have not run it. See what each well should look like, and how much to dilute it, before you touch the bench.'
                : 'You have a list of compounds. Paste it and get a dilution for each one.'}
          </div>
        </div>

        {/* Named for the situation you are in, not for the machinery behind each one, so the
            choice can be made without knowing what the machinery is called. */}
        <div className="seg">
          <button
            type="button"
            className={uvMode === 'viewer' ? 'on' : ''}
            onClick={() => setUvMode('viewer')}
            title="Readings you have already taken: load the file your instrument saved and work with it."
          >
            <Activity size={14} />
            Measured Spectra
          </button>
          <button
            type="button"
            className={uvMode === 'predict' ? 'on' : ''}
            onClick={() => setUvMode('predict')}
            title="A plate you have planned but not run: see what each well should look like, and how much to dilute it."
          >
            <Sparkles size={14} />
            Plate Forecast
          </button>
          <button
            type="button"
            className={uvMode === 'samples' ? 'on' : ''}
            onClick={() => setUvMode('samples')}
            title="A list of compounds: paste it and get a dilution for each one."
          >
            <ListChecks size={14} />
            Sample List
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
          conditions={uvConditions}
          onConditionsChange={setUvConditions}
          solventName={state.reactionSolvent}
        />
      </div>

      <div style={{ display: uvMode === 'predict' ? 'block' : 'none' }}>
        <PlateUvPredictorPanel
          measuredDataset={measuredDataset}
          onMeasuredDatasetChange={setMeasuredDataset}
          conditions={uvConditions}
          onConditionsChange={setUvConditions}
        />
      </div>

      <div style={{ display: uvMode === 'samples' ? 'block' : 'none' }}>
        <SampleListDilutionPanel
          measuredDataset={measuredDataset}
          onMeasuredDatasetChange={setMeasuredDataset}
          conditions={uvConditions}
          onConditionsChange={setUvConditions}
        />
      </div>
    </div>
  );
};
