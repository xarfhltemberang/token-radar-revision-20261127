// radar-3 entrypoint (Node 22, standard library only).
//
// Reads the sealed snapshot, fits the radar-3 comps curve in lib/model.ts, writes
// the EV-ranked board to /output/board.json, the dashboard data to /output/data.js,
// copies dashboard/ and screenshots/ to /output, and writes /output/dossier.json
// with the vendored make.fun library.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|dir>
// Add --verify to rebuild the dossier from what was written and compare bytes.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function flagValue(name: string, fallback: string): string {
  const key = `--${name}`;
  let equalsValue: string | undefined;
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]!;
    if (a === key && i + 1 < process.argv.length) return process.argv[i + 1]!;
    if (equalsValue === undefined && a.startsWith(`${key}=`)) equalsValue = a.slice(key.length + 1);
  }
  return equalsValue ?? fallback;
}

function dossierOptions() {
  return {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  };
}

function verifyDossier(out: string): boolean {
  const rebuilt = buildDossier(out, dossierOptions());
  const written = readFileSync(join(out, 'dossier.json'));
  const ok = Buffer.from(rebuilt).equals(written);
  process.stdout.write(`token radar: --verify: dossier.json ${ok ? 'matches' : 'DOES NOT match'} a rebuild (${written.length} bytes)\n`);
  return ok;
}

function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

function fail(message: string): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(1);
}

const inputArg = flagValue('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) fail(`no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input`);
const out = flagValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));
copyDir(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyDir(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`);
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
}

const dossierBytes = buildDossier(out, dossierOptions());
writeFileSync(join(out, 'dossier.json'), dossierBytes);
if (process.argv.includes('--verify') && !verifyDossier(out)) process.exit(1);

const v = radar.validation;
const top5 = board.slice(0, 5).map((r) => `  #${r.rank} ${r.slug} EV $${r.implied_value_usd.toLocaleString('en-US')} (fitted $${r.fitted_value_usd.toLocaleString('en-US')} x odds ${r.odds})`).join('\n');
process.stdout.write(
  `token radar radar-3: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${board.length} rows\n` +
    `token radar: curve ln(mcap) = ${radar.coefficients.intercept} + ${radar.coefficients.lnTvl}*ln(TVL) + ${radar.coefficients.growth}*growth, R2 ${radar.fit.r2}, n=${radar.fit.n} (trimmed ${radar.fit.nTrimmed})\n` +
    `token radar: LOO median |log err| model ${v.looModelErr} vs radar-2 baseline ${v.looBaseErr} = ${v.looRatio}x\n` +
    `token radar: walk-forward ${v.folds.map((f) => `${f.label}: ${f.ratio}x (model ${f.modelErr} vs base ${f.baseErr}, n=${f.nTrain}/${f.nTest})`).join('; ')}\n` +
    `token radar: conformal q90 ${v.conformalQ90} (x${v.conformalFactor}); odds Spearman min ${v.oddsSpearmanMin} (up ${v.oddsSpearmanUp}, down ${v.oddsSpearmanDown}); odds median ${radar.odds.medianOdds}, oldest decile ${radar.odds.oldestDecileOdds}, dAge ${radar.odds.dAge}, alpha ${radar.odds.alpha}\n` +
    `token radar: top 5 by expected value:\n${top5}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')} (${dossierBytes.length} bytes)\n`,
);
