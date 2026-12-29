import express from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const app = express();
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 100 * 1024 * 1024 } });

const PORT = Number(process.env.PORT || 8090);
const ORCA_BIN = process.env.ORCA_BIN || 'orca-slicer';
const SLICER_API_KEY = (process.env.SLICER_API_KEY || '').trim();
const PROFILES_ROOT = '/opt/orcaslicer/squashfs-root/resources/profiles';

app.use((req, res, next) => {
  if (!SLICER_API_KEY || req.path === '/health') return next();
  const key = String(req.headers['x-slicer-key'] || '').trim();
  if (key !== SLICER_API_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized slicer key' });
  }
  return next();
});

function parseOrcaDurationToSeconds(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  let total = 0;
  const d = s.match(/(\d+)\s*d/);
  const h = s.match(/(\d+)\s*h/);
  const m = s.match(/(\d+)\s*m/);
  const sec = s.match(/(\d+)\s*s/);
  if (d) total += Number(d[1]) * 86400;
  if (h) total += Number(h[1]) * 3600;
  if (m) total += Number(m[1]) * 60;
  if (sec) total += Number(sec[1]);
  return total;
}

function parseOrcaGcodeMetrics(gcode) {
  const headAndTail = gcode.slice(0, 20000) + '\n' + gcode.slice(-24000);
  const matchVal = (re) => {
    const m = headAndTail.match(re);
    return m ? m[1].trim() : '';
  };

  const weightStr = matchVal(/;\s*total filament used \[g\]\s*=\s*([0-9.]+)/i)
    || matchVal(/;\s*filament used \[g\]\s*=\s*([0-9.]+)/i);
  const lenMmStr = matchVal(/;\s*filament used \[mm\]\s*=\s*([0-9.]+)/i);
  const timeStr = matchVal(/;\s*total estimated time:\s*([^\r\n;]+)/i)
    || matchVal(/;\s*model printing time:\s*([^\r\n;]+)/i)
    || matchVal(/;\s*estimated printing time \(normal mode\)\s*=\s*([^\r\n;]+)/i)
    || matchVal(/;\s*estimated printing time\s*=\s*([^\r\n;]+)/i);
  const layersStr = matchVal(/;\s*total layer number:\s*(\d+)/i)
    || matchVal(/;\s*total layers count\s*=\s*(\d+)/i);

  const totalWeightGrams = Math.round((Number(weightStr) || 0) * 10) / 10;
  const filamentMeters = Math.round(((Number(lenMmStr) || 0) / 1000) * 100) / 100;
  const printTimeSeconds = Math.max(60, parseOrcaDurationToSeconds(timeStr));
  const layerCount = Number(layersStr) || 0;

  return {
    totalWeightGrams,
    filamentMeters,
    printTimeSeconds,
    printTimeHours: Math.round((printTimeSeconds / 3600) * 100) / 100,
    layerCount,
  };
}

async function loadInheritedOrcaJson(filePath, seen = new Set()) {
  if (!filePath || seen.has(filePath)) return {};
  seen.add(filePath);
  const raw = await fs.readFile(filePath, 'utf8');
  const obj = JSON.parse(raw);
  if (!obj.inherits) return obj;

  const vendorDir = path.dirname(path.dirname(filePath));
  const subDir = path.basename(path.dirname(filePath));
  const parentCandidates = [
    path.join(vendorDir, subDir, `${obj.inherits}.json`),
    path.join(PROFILES_ROOT, 'BBL', subDir, `${obj.inherits}.json`),
    path.join(PROFILES_ROOT, subDir, `${obj.inherits}.json`),
  ];
  let parentObj = {};
  for (const cand of parentCandidates) {
    try {
      await fs.access(cand);
      parentObj = await loadInheritedOrcaJson(cand, seen);
      break;
    } catch {}
  }
  const merged = { ...parentObj, ...obj };
  delete merged.inherits;
  return merged;
}

async function resolveDefaultOrcaProfiles(outDir, opts) {
  const machineCandidates = [
    path.join(PROFILES_ROOT, 'BBL/machine/Bambu Lab A1 0.4 nozzle.json'),
    path.join(PROFILES_ROOT, 'BBL/machine/Bambu Lab P1S 0.4 nozzle.json'),
    path.join(PROFILES_ROOT, 'Prusa/machine/Prusa MK4 0.4 nozzle.json'),
  ];
  const processCandidates = [
    path.join(PROFILES_ROOT, 'BBL/process/0.20mm Standard @BBL A1.json'),
    path.join(PROFILES_ROOT, 'BBL/process/0.20mm Standard @BBL X1C.json'),
    path.join(PROFILES_ROOT, 'Prusa/process/0.20mm Standard @Prusa MK4.json'),
  ];
  const filamentCandidates = [
    path.join(PROFILES_ROOT, 'BBL/filament/Bambu PLA Basic @BBL A1.json'),
    path.join(PROFILES_ROOT, 'BBL/filament/Generic PLA @BBL A1.json'),
    path.join(PROFILES_ROOT, 'Prusa/filament/Generic PLA @Prusa.json'),
  ];

  const pickFirst = async (list) => {
    for (const p of list) {
      try {
        await fs.access(p);
        return p;
      } catch {}
    }
    return null;
  };

  const machineBasePath = await pickFirst(machineCandidates);
  const processBasePath = await pickFirst(processCandidates);
  const filamentBasePath = await pickFirst(filamentCandidates);

  if (!machineBasePath || !processBasePath) {
    return null;
  }

  const machineObj = await loadInheritedOrcaJson(machineBasePath);
  if (!machineObj.before_layer_change_gcode) {
    machineObj.before_layer_change_gcode = 'G92 E0\n';
  }
  const machinePath = path.join(outDir, 'machine_resolved.json');
  await fs.writeFile(machinePath, JSON.stringify(machineObj, null, 2), 'utf8');

  const processObj = await loadInheritedOrcaJson(processBasePath);
  const customProcess = {
    ...processObj,
    layer_height: String(opts.layerHeight || 0.2),
    initial_layer_print_height: String(opts.initialLayerHeight || opts.layerHeight || 0.2),
    line_width: String(opts.lineWidth || 0.42),
    seam_position: String(opts.seamPosition || 'aligned'),
    wall_loops: String(opts.wallCount || 3),
    top_shell_layers: String(opts.topShellLayers || 4),
    bottom_shell_layers: String(opts.bottomShellLayers || 4),
    sparse_infill_density: `${opts.infillPct ?? 20}%`,
    sparse_infill_pattern: String(opts.infillPattern || 'gyroid'),
    outer_wall_speed: String(opts.outerWallSpeed || 120),
    inner_wall_speed: String(opts.innerWallSpeed || 200),
    sparse_infill_speed: String(opts.infillSpeed || 220),
    travel_speed: String(opts.travelSpeed || 350),
    enable_support: opts.supportEnabled ? '1' : '0',
    support_type: String(opts.supportType || 'tree(auto)'),
    support_threshold_angle: String(opts.supportThresholdAngle || 30),
    brim_type: String(opts.brimType || 'auto'),
  };
  const customProcessPath = path.join(outDir, 'custom_process.json');
  await fs.writeFile(customProcessPath, JSON.stringify(customProcess, null, 2), 'utf8');

  let filamentPath = null;
  if (filamentBasePath) {
    const filObj = await loadInheritedOrcaJson(filamentBasePath);
    filamentPath = path.join(outDir, 'filament_resolved.json');
    await fs.writeFile(filamentPath, JSON.stringify(filObj, null, 2), 'utf8');
  }

  return { machinePath, customProcessPath, filamentPath };
}

async function runOrcaOnFile(modelPath, outDir, opts) {
  const profiles = await resolveDefaultOrcaProfiles(outDir, opts);
  const args = ['-a', ORCA_BIN, '--slice', '0', '--outputdir', outDir];

  if (profiles) {
    args.push('--load-settings', `${profiles.machinePath};${profiles.customProcessPath}`);
    if (profiles.filamentPath) {
      args.push('--load-filaments', profiles.filamentPath);
    }
  }
  args.push(modelPath);

  try {
    await execFileAsync('xvfb-run', args, { timeout: 90000, maxBuffer: 15 * 1024 * 1024 });
  } catch (err) {
    const detail = [err.message, err.stderr, err.stdout].filter(Boolean).join(' | ');
    throw new Error(detail.slice(0, 800));
  }

  const files = await fs.readdir(outDir);
  const gcodeFile = files.find((f) => f.toLowerCase().endsWith('.gcode'));
  if (!gcodeFile) {
    throw new Error(`OrcaSlicer did not produce a .gcode file. Output files: ${files.join(', ')}`);
  }
  const gcodeText = await fs.readFile(path.join(outDir, gcodeFile), 'utf8');
  return { gcodeText, metrics: parseOrcaGcodeMetrics(gcodeText) };
}

app.get('/health', async (_req, res) => {
  try {
    const { stdout } = await execFileAsync(ORCA_BIN, ['--help'], { timeout: 10000 });
    const firstLine = String(stdout || '').split('\n').slice(0, 2).join(' ').trim();
    res.json({ ok: true, engine: 'orca_slicer', version: firstLine || 'ready' });
  } catch (err) {
    res.status(200).json({ ok: true, engine: 'orca_slicer', note: 'service running', error: String(err.message || err) });
  }
});

app.post('/slice', upload.single('file'), async (req, res) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-'));
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Model file is required' });
    }
    const origName = req.file.originalname || 'model.stl';
    const ext = path.extname(origName).toLowerCase();
    const opts = {
      layerHeight: Number(req.body.layerHeight || 0.2),
      initialLayerHeight: Number(req.body.initialLayerHeight || req.body.layerHeight || 0.2),
      lineWidth: Number(req.body.lineWidth || 0.42),
      seamPosition: String(req.body.seamPosition || 'aligned'),
      wallCount: Number(req.body.wallCount || 3),
      topShellLayers: Number(req.body.topShellLayers || 4),
      bottomShellLayers: Number(req.body.bottomShellLayers || 4),
      infillPct: Number(req.body.infillPct ?? 20),
      infillPattern: String(req.body.infillPattern || 'gyroid'),
      outerWallSpeed: Number(req.body.outerWallSpeed || 120),
      innerWallSpeed: Number(req.body.innerWallSpeed || 200),
      infillSpeed: Number(req.body.infillSpeed || 220),
      travelSpeed: Number(req.body.travelSpeed || 350),
      supportEnabled: String(req.body.supportEnabled ?? 'true') !== 'false',
      supportType: String(req.body.supportType || 'tree(auto)'),
      supportThresholdAngle: Number(req.body.supportThresholdAngle || 30),
      brimType: String(req.body.brimType || 'auto'),
      printerProfile: String(req.body.printerProfile || 'bambu_a1'),
      material: String(req.body.material || 'PLA'),
      includeGcode: String(req.body.includeGcode || '0') === '1',
      excludedParts: (() => {
        try { return JSON.parse(req.body.excludedParts || '[]'); } catch { return []; }
      })(),
    };

    const partFiles = [];
    if (ext === '.zip') {
      const zip = new AdmZip(req.file.path);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory || entry.entryName.includes('__MACOSX')) continue;
        const eExt = path.extname(entry.entryName).toLowerCase();
        if (!['.stl', '.3mf', '.obj'].includes(eExt)) continue;
        const base = path.basename(entry.entryName);
        if (opts.excludedParts.includes(entry.entryName) || opts.excludedParts.includes(base)) continue;
        const target = path.join(workDir, base);
        await fs.writeFile(target, entry.getData());
        partFiles.push({ key: entry.entryName, name: base, path: target });
      }
    } else {
      const target = path.join(workDir, path.basename(origName));
      await fs.copyFile(req.file.path, target);
      partFiles.push({ key: origName, name: path.basename(origName), path: target });
    }

    if (partFiles.length === 0) {
      return res.status(400).json({ ok: false, error: 'No sliceable 3D files found' });
    }

    let totalWeight = 0;
    let totalMeters = 0;
    let totalTimeSec = 0;
    let maxLayers = 0;
    let combinedGcode = '';
    const partsBreakdown = [];

    for (let i = 0; i < Math.min(partFiles.length, 12); i++) {
      const pf = partFiles[i];
      const outDir = path.join(workDir, `out_${i}`);
      await fs.mkdir(outDir, { recursive: true });
      const { gcodeText, metrics } = await runOrcaOnFile(pf.path, outDir, opts);
      totalWeight += metrics.totalWeightGrams;
      totalMeters += metrics.filamentMeters;
      totalTimeSec += metrics.printTimeSeconds;
      maxLayers = Math.max(maxLayers, metrics.layerCount);
      if (i === 0 && opts.includeGcode) combinedGcode = gcodeText;

      partsBreakdown.push({
        key: pf.key,
        name: pf.name,
        included: true,
        weightGrams: metrics.totalWeightGrams,
        printTimeHours: metrics.printTimeHours,
        layerCount: metrics.layerCount,
        isDuplicateSuspect: false,
        duplicateOf: '',
      });
    }

    res.json({
      ok: true,
      sliced: true,
      slicerEngine: 'orca_slicer',
      layerCount: maxLayers,
      layerHeightMm: opts.layerHeight,
      wallCount: opts.wallCount,
      infillPct: opts.infillPct,
      supportEnabled: opts.supportEnabled,
      totalWeightGrams: Math.round(totalWeight * 10) / 10,
      modelWeightGrams: Math.round(totalWeight * 10) / 10,
      supportWeightGrams: 0,
      filamentMeters: Math.round(totalMeters * 100) / 100,
      printTimeSeconds: totalTimeSec,
      printTimeHours: Math.round((totalTimeSec / 3600) * 100) / 100,
      partsCount: partFiles.length,
      includedPartsCount: partFiles.length,
      partsBreakdown,
      ...(opts.includeGcode ? { gcodeText: combinedGcode } : {}),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err.message || err) });
  } finally {
    if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.listen(PORT, () => {
  console.log(`STLKala OrcaSlicer Service listening on :${PORT}`);
});
