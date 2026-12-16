import React from 'react';
import { TlcAnalysisPipelinePanel } from '../tlc/TlcAnalysisPipelinePanel';

/**
 * Modular Data Analysis Pipeline view.
 * Currently hosts the exported TLC Comparison pipeline, structured cleanly so
 * UV-Vis and other analytical modalities can be added as sibling panels later.
 */
export const DataAnalysisView: React.FC = () => {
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
            TLC Data Analysis Pipeline
          </h2>
          <div style={{ fontSize: 12.5, color: 'var(--mut)', marginTop: 2 }}>
            Evaluate TLC &amp; plate reproducibility with N×N similarity matrices, 54-well diff maps, Rf parity/Bland–Altman drift diagnostics, and side-by-side virtual lane overlays.
          </div>
        </div>
      </div>

      <TlcAnalysisPipelinePanel />
    </div>
  );
};
