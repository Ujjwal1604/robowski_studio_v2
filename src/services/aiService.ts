export interface SynthesisReportPayload {
  campaignTitle?: string;
  reactionClass?: string;
  objective?: string;
  postReactionNotes?: string;
  reagents?: Array<{
    code: string;
    name?: string;
    smiles?: string;
    stock?: number | string;
    molarMass?: number | string;
    solvent?: string;
  }>;
  wellStats?: {
    total: number;
    hits: number;
    moderate: number;
    low: number;
    failed: number;
  };
  topHits?: Array<{
    well: string;
    recipe: string;
    conversion?: number;
    yield?: number;
    notes?: string;
  }>;
  problemWells?: Array<{
    well: string;
    recipe: string;
    notes?: string;
  }>;
}

export interface DiagnosticsPayload {
  runName?: string;
  totalVials: number;
  vialVolume: number | string;
  threshold: number | string;
  dilutionFactor?: number | string;
  solvent?: string;
  reagents: any[];
  issues: any[];
  detailedIssues?: Array<{ type?: string; code?: string; message?: string }>;
  deckWarnings?: any[];
}

export interface TlcInterpretationPayload {
  laneLabel: string;
  spots: Array<{ rf: number; intensity?: number; note?: string }>;
  wellRecipe?: any;
  mobilePhase?: string;
  stain?: string;
}

async function parseResponseBody(res: Response): Promise<{ data: any; rawText: string; isHtml: boolean }> {
  if (typeof (res as any).text === 'function') {
    const rawText = await res.text();
    const trimmed = rawText.trim();
    const looksHtml =
      trimmed.startsWith('<!') ||
      trimmed.startsWith('<html') ||
      trimmed.startsWith('<HTML') ||
      trimmed.startsWith('<head') ||
      trimmed.startsWith('<body');
    if (!trimmed) {
      return { data: null, rawText, isHtml: false };
    }
    if (looksHtml) {
      return { data: null, rawText, isHtml: true };
    }
    try {
      return { data: JSON.parse(trimmed), rawText, isHtml: false };
    } catch {
      return { data: null, rawText, isHtml: false };
    }
  }
  // Fallback for unit-test Response mocks that only implement res.json()
  const data = await res.json();
  return { data, rawText: '', isHtml: false };
}

async function postAiJson<T = any>(
  url: string,
  payload: unknown,
  timeoutMs: number,
  timeoutLabel: string
): Promise<T> {
  const maxAttempts = 2;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const { data, rawText, isHtml } = await parseResponseBody(res);

      // Retry once on transient proxy/gateway HTML responses (502/503/504)
      const isTransientGateway =
        (res.status === 502 || res.status === 503 || res.status === 504) && isHtml;
      if (isTransientGateway && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        continue;
      }

      if (isHtml || (!data && rawText)) {
        const statusHint = res.status ? ` (HTTP ${res.status})` : '';
        throw new Error(
          res.status === 502 || res.status === 503 || res.status === 504
            ? `The AI server returned a temporary gateway error${statusHint}. Please retry in a few seconds.`
            : `The AI endpoint returned HTML instead of JSON${statusHint}. Please reload or retry in a moment.`
        );
      }

      if (!res.ok) {
        throw new Error(data?.error || `Server error: ${res.status}`);
      }
      return data as T;
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.message?.includes('aborted')) {
        throw new Error(`${timeoutLabel} timed out after ${Math.round(timeoutMs / 1000)} seconds. Please try again.`);
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      // Do not retry non-gateway errors (e.g. 4xx/500 JSON errors from backend)
      break;
    }
  }

  throw lastError || new Error(`${timeoutLabel} failed.`);
}

export async function fetchAiSynthesisReport(payload: SynthesisReportPayload): Promise<string> {
  const data = await postAiJson<{ report: string }>(
    '/api/ai/synthesis-report',
    payload,
    45000,
    'AI analysis'
  );
  return data.report;
}

export async function fetchAiDiagnostics(payload: DiagnosticsPayload): Promise<string> {
  const data = await postAiJson<{ advice: string }>(
    '/api/ai/diagnostics',
    payload,
    45000,
    'AI diagnostics'
  );
  return data.advice;
}

export async function fetchAiTlcInterpretation(payload: TlcInterpretationPayload): Promise<string> {
  const data = await postAiJson<{ interpretation: string }>(
    '/api/ai/tlc-interpret',
    payload,
    45000,
    'TLC interpretation'
  );
  return data.interpretation;
}

export interface SolventSystemRecommendation {
  name: string; // e.g. "30% Ethyl Acetate / 70% Hexanes"
  ratio: string; // e.g. "3:7 (v/v) EtOAc / Hexanes"
  isBest: boolean;
  tag: string; // "Top Choice (Standard)" | "Alternative / Additive" | "Orthogonal / Green"
  polarityRating: string; // "Low-Medium Polarity"
  chamberPrep: string; // "For 20 mL chamber: 6.0 mL EtOAc + 14.0 mL Hexanes"
  predictedRf: {
    product: number;
    substrateA?: { name: string; rf: number };
    substrateB?: { name: string; rf: number };
  };
  resolutionDelta: string;
  modifiers?: string;
  rationale: string;
}

export interface SolventSuggestionResponse {
  reactionSummary: string;
  systems: SolventSystemRecommendation[];
  visualization: {
    primaryStain: string;
    secondaryStain: string;
    stainNotes: string;
  };
  coSpottingProtocol: string[];
}

export interface SolventAdvisorPayload {
  substrates: Array<{
    code?: string;
    name: string;
    smiles?: string;
    role?: string;
  }>;
  expectedProduct?: string;
  reactionClass?: string;
  stationaryPhase?: string;
}

export async function fetchAiSolventSystems(payload: SolventAdvisorPayload): Promise<SolventSuggestionResponse> {
  const data = await postAiJson<{ data: SolventSuggestionResponse }>(
    '/api/ai/solvent-systems',
    payload,
    45000,
    'Solvent system recommendation'
  );
  return data.data;
}

export interface MeetingBulletsPayload {
  runName: string;
  reactionClass?: string;
  designSummary?: string;
  reagents?: any[];
  hitStats?: any;
  topHits?: any[];
}

export async function fetchAiMeetingBullets(payload: MeetingBulletsPayload): Promise<string[]> {
  const data = await postAiJson<{ bullets: string[] }>(
    '/api/ai/meeting-bullets',
    payload,
    45000,
    'Meeting bullets generation'
  );
  return data.bullets;
}

export interface TlcVisionQcLaneSummary {
  well: string;
  laneId: number;
  half: number;
  spots: number[];
}

export interface TlcVisionQcPayload {
  imageBase64: string;
  mimeType: string;
  channelLabel: string;
  plateNumber: number;
  lanesSummary: TlcVisionQcLaneSummary[];
  warnings?: string[];
}

export interface TlcVisionQcAuditItem {
  half: number;
  status: 'ok' | 'shift';
  suggestedShiftRf: number;
  note: string;
}

export interface TlcVisionQcSpotCorrection {
  well: string;
  laneId: number;
  action: 'add' | 'remove';
  rf: number;
  confidence: 'high' | 'medium';
  reason: string;
}

export interface TlcVisionQcResult {
  overallVerdict: 'good' | 'minor_fixes' | 'needs_attention';
  summary: string;
  laneAlignmentWarning: string;
  frontAudit: TlcVisionQcAuditItem[];
  originAudit: TlcVisionQcAuditItem[];
  spotCorrections: TlcVisionQcSpotCorrection[];
  model?: string;
}

export async function fetchAiTlcVisionQc(payload: TlcVisionQcPayload): Promise<TlcVisionQcResult> {
  const data = await postAiJson<{ data: TlcVisionQcResult }>(
    '/api/ai/tlc-vision-qc',
    payload,
    60000,
    'AI Vision QC'
  );
  return data.data;
}
