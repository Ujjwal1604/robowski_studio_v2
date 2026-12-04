import React, { useState } from 'react';
import { AlertTriangle, Play, RotateCcw, Trash2 } from 'lucide-react';
import type { RobotRecoverableCheckpoint } from '../../engine/predictor/backendClient';

interface CheckpointRecoveryBannerProps {
  checkpoint: RobotRecoverableCheckpoint | null | undefined;
  disabled?: boolean;
  isHomed?: boolean;
  onResume: () => Promise<void> | void;
  onDiscard: () => Promise<void> | void;
}

function formatAgo(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return new Date(ts).toLocaleDateString();
}

export const CheckpointRecoveryBanner: React.FC<CheckpointRecoveryBannerProps> = ({
  checkpoint,
  disabled = false,
  isHomed = true,
  onResume,
  onDiscard,
}) => {
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  if (!checkpoint) return null;

  const pct =
    checkpoint.totalSteps > 0
      ? Math.min(100, Math.round((checkpoint.completedSteps / checkpoint.totalSteps) * 100))
      : 0;
  const remaining = Math.max(0, checkpoint.totalSteps - checkpoint.completedSteps);
  const ago = formatAgo(checkpoint.updatedAt);

  const stateHeadline =
    checkpoint.state === 'interrupted'
      ? 'Interrupted run detected (power loss or restart)'
      : checkpoint.state === 'error' || checkpoint.state === 'error_paused'
      ? 'Previous run paused on an error'
      : 'Unfinished run checkpoint available';

  return (
    <div
      style={{
        padding: '12px 14px',
        borderRadius: '10px',
        border: '1px solid rgba(217, 119, 6, 0.45)',
        background: 'rgba(245, 158, 11, 0.08)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        marginBottom: '12px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '9px', minWidth: 0, flex: 1 }}>
          <AlertTriangle
            size={16}
            style={{ color: '#d97706', flexShrink: 0, marginTop: '2px' }}
          />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--ink)' }}>
              {stateHeadline}: {checkpoint.title}
            </div>
            <div
              style={{
                fontSize: '12px',
                color: 'var(--ink-2)',
                marginTop: '2px',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {checkpoint.completedSteps} / {checkpoint.totalSteps} completed ({pct}% · {remaining} remaining)
              {checkpoint.nextStepLabel ? ` · Next: ${checkpoint.nextStepLabel}` : ''}
              {ago ? ` · Saved ${ago}` : ''}
            </div>
            {checkpoint.summary && (
              <div style={{ fontSize: '11.5px', color: 'var(--ink-3)', marginTop: '2px' }}>
                {checkpoint.summary}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <button
            type="button"
            className="btn primary"
            disabled={disabled || !isHomed}
            title={!isHomed ? 'Click Connect & Home in the top dock before resuming.' : 'Resume from the next uncompleted step'}
            onClick={() => {
              setConfirmDiscard(false);
              void onResume();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              whiteSpace: 'nowrap',
              fontSize: '12.5px',
              padding: '6px 12px',
            }}
          >
            <Play size={13} />
            Resume From Next Step
          </button>

          {!confirmDiscard ? (
            <button
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => setConfirmDiscard(true)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
                fontSize: '12px',
                padding: '6px 10px',
              }}
            >
              <Trash2 size={13} />
              Discard
            </button>
          ) : (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                className="btn"
                disabled={disabled}
                onClick={() => {
                  setConfirmDiscard(false);
                  void onDiscard();
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  whiteSpace: 'nowrap',
                  fontSize: '12px',
                  padding: '6px 10px',
                  borderColor: 'rgba(220, 38, 38, 0.5)',
                  color: '#dc2626',
                }}
              >
                Confirm Discard
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmDiscard(false)}
                style={{ fontSize: '12px', padding: '6px 8px', whiteSpace: 'nowrap' }}
              >
                <RotateCcw size={12} />
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        style={{
          height: '5px',
          borderRadius: '999px',
          background: 'rgba(217, 119, 6, 0.16)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${pct}%`,
            background: '#d97706',
            transition: 'width 200ms ease',
          }}
        />
      </div>

      {!isHomed && (
        <div style={{ fontSize: '11.5px', color: '#b45309' }}>
          Click <strong>Connect &amp; Home</strong> in the status bar above first, then click <strong>Resume From Next Step</strong>.
        </div>
      )}
    </div>
  );
};
