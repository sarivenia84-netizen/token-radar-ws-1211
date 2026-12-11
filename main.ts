// token-radar-01 entrypoint: Node 22, standard library only, no network or generated timestamps.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const DOSSIER_OPTIONS = {
  text_max_bytes: 65_536,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
};

function argument(name: string, fallback: string): string {
  const flag = `--${name}`, at = process.argv.indexOf(flag);
  if (at >= 0) {
    if (at + 1 >= process.argv.length || process.argv[at + 1]!.startsWith('--')) throw new Error(`${flag} needs a value`);
    return process.argv[at + 1]!;
  }
  const inline = process.argv.find(arg => arg.startsWith(`${flag}=`));
  return inline ? inline.slice(flag.length + 1) : fallback;
}

/** Recursive regular-file copy; editor metadata and dot-directories never enter a submission. */
function copyTree(from: string, to: string): number {
  if (!existsSync(from)) return 0;
  let copied = 0;
  mkdirSync(to, { recursive: true });
  const entries = readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory()) copied += copyTree(source, target);
    else if (entry.isFile()) { copyFileSync(source, target); copied++; }
  }
  return copied;
}

function run(): void {
  const input = resolve(argument('input', '/input'));
  const inputFile = statSync(input).isDirectory() ? join(input, 'snapshot.json') : input;
  const output = resolve(argument('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output'));
  const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
  const data = buildRadar(snapshot), issue = boardIssue(data.rows, snapshot);
  if (issue) {
    process.stderr.write(`token-radar: refusing invalid board: ${issue}\n`);
    process.exit(1);
  }

  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'board.json'), `${JSON.stringify({ rows: data.rows })}\n`);
  writeFileSync(join(output, 'data.js'), dataScript(data));
  const dashboardFiles = copyTree(join(ROOT, 'dashboard'), join(output, 'dashboard'));
  const screenshotFiles = copyTree(join(ROOT, 'screenshots'), join(output, 'screenshots'));
  const hasDashboard = existsSync(join(ROOT, 'dashboard')), hasScreenshots = existsSync(join(ROOT, 'screenshots'));
  let dossierBytes = 0;
  if (hasDashboard || hasScreenshots) {
    if (!hasDashboard || !hasScreenshots) throw new Error('dashboard/ and screenshots/ must be supplied together');
    const dossier = buildDossier(output, DOSSIER_OPTIONS);
    writeFileSync(join(output, 'dossier.json'), dossier);
    dossierBytes = dossier.length;
  } else {
    // Session A builds data only; later sessions add both visual asset directories.
    rmSync(join(output, 'dossier.json'), { force: true });
  }
  process.stdout.write(
    `token-radar: ${data.summary.rows} rows (${data.summary.early_rows} early), ${data.summary.watchlist_protocols}/${snapshot.watchlist.length} watchlist covered\n` +
    `token-radar: size peers=${data.summary.tokened_peers}, logistic AUC=${data.model_notes.token_odds.auc}, Brier=${data.model_notes.token_odds.brier}\n` +
    `token-radar: budget gross=$${data.summary.gross_allocated_usd}, net=$${data.summary.net_allocated_usd}, fees=$${data.summary.estimated_fees_usd}\n` +
    `token-radar: wrote board.json and data.js to ${output}; copied ${dashboardFiles} dashboard files and ${screenshotFiles} screenshots` +
    (dossierBytes ? `; dossier=${dossierBytes} bytes\n` : '; dossier deferred until visual assets exist\n'),
  );
}

try { run(); } catch (error) {
  process.stderr.write(`token-radar: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
