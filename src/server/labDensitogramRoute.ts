// Robowski Studio - server route that runs the lab's own get_lanes.py (lab_pipeline/) on the app's lanes.
// Runs only on the local dev/app server (Node), never in the browser.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';

const AGG_CHOICES = ['mean', 'max', 'savgol4_25max', 'savgol4_25middle', 'sides_2px', 'savgol_automiddle'];
/** Results go here inside the plate folder, so the lab's own lane_config.csv and lanes/ are never touched */
export const LAB_OUTPUT_SUBFOLDER = 'app_lane_densitograms';

function findUv(): string {
  if (process.env.UV_PATH && fs.existsSync(process.env.UV_PATH)) return process.env.UV_PATH;
  const home = os.homedir();
  for (const p of [
    path.join(home, '.local', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'),
    path.join(home, '.cargo', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'),
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return 'uv'; // rely on PATH
}

function runProcess(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      err += `\nStopped after ${Math.round(timeoutMs / 1000)} s.`;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err + String(e?.message || e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out, err });
    });
  });
}

/** Last useful line of a Python error, for a readable message in the app */
function shortPythonError(err: string): string {
  const lines = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exit = lines.find((l) => /^SystemExit|^\w*Error:/.test(l));
  return (exit || lines[lines.length - 1] || 'unknown error').slice(0, 600);
}

export function registerLabDensitogramRoute(app: Express, repoRoot: string) {
  app.post('/api/tlc/lab-densitograms', async (req, res) => {
    const plateFolder = String(req.body?.plateFolder || '').trim().replace(/^"(.*)"$/, '$1');
    const laneCsv = String(req.body?.laneCsv || '');
    const agg = String(req.body?.agg || 'mean');
    if (!plateFolder || !fs.existsSync(plateFolder) || !fs.statSync(plateFolder).isDirectory()) {
      res.status(400).json({ error: `Data folder not found on this computer: ${plateFolder || '(empty)'}` });
      return;
    }
    const npys = fs.readdirSync(plateFolder).filter((f) => /^uni_linint_corrected_.*_(UV254|UV366|White)\.npy$/.test(f));
    if (npys.length !== 3) {
      res.status(400).json({
        error: `The data folder needs the three uni_linint_corrected_*.npy files (UV254, UV366, White); found ${npys.length}.`,
      });
      return;
    }
    if (!/^\s*id\s*,\s*x0\s*,\s*y0\s*,\s*length\s*,\s*width\s*,\s*direction_angle/i.test(laneCsv)) {
      res.status(400).json({ error: 'The lane file must start with: id,x0,y0,length,width,direction_angle' });
      return;
    }
    if (!AGG_CHOICES.includes(agg)) {
      res.status(400).json({ error: `Unknown method: ${agg}` });
      return;
    }

    const project = path.join(repoRoot, 'lab_pipeline');
    const script = path.join(project, 'run_for_app.py');
    if (!fs.existsSync(script)) {
      res.status(500).json({ error: `Densitogram pipeline runner missing: ${script}` });
      return;
    }
    const outDir = path.join(plateFolder, LAB_OUTPUT_SUBFOLDER, agg);
    const tmpCfg = path.join(os.tmpdir(), `robowski_lanes_${Date.now()}_${Math.random().toString(36).slice(2)}.csv`);
    fs.writeFileSync(tmpCfg, laneCsv.trim() + '\n');
    try {
      // First run also creates lab_pipeline/.venv and installs numpy/opencv/scipy/... (about a minute)
      const r = await runProcess(
        findUv(),
        ['run', '-q', '--project', project, 'python', script, '--plate-folder', plateFolder, '--config', tmpCfg, '--agg', agg, '--out', outDir],
        repoRoot,
        15 * 60 * 1000
      );
      const m = /RESULT_JSON=(.+)\s*$/m.exec(r.out);
      if (r.code !== 0 || !m) {
        const why = /ENOENT|not recognized|cannot find/i.test(r.err)
          ? 'Could not start "uv" (the Python runner). Install uv, or set UV_PATH to uv.exe.'
          : shortPythonError(r.err || r.out);
        res.status(500).json({ error: `Densitogram computation failed: ${why}` });
        return;
      }
      res.type('application/json').send(fs.readFileSync(m[1].trim(), 'utf8'));
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
  });
}
