'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_COMMENT_ID = 'hipcall-coverage-report';
const DEFAULT_TITLE = '📊 Code Coverage Report';
const MAX_GITHUB_COMMENT_LENGTH = 64000;

// ---------------------------------------------------------------------------
// Input & CLI Argument Helpers (Zero External Dependencies)
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      args[key] = token.slice(eqIndex + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

function getInput(name, cliArgs, fallback = '') {
  if (cliArgs[name] !== undefined) {
    return String(cliArgs[name]).trim();
  }
  const ghEnvKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  if (process.env[ghEnvKey] !== undefined && process.env[ghEnvKey] !== '') {
    return process.env[ghEnvKey].trim();
  }
  const ghUnderscoreKey = `INPUT_${name.replace(/[\s-]+/g, '_').toUpperCase()}`;
  if (process.env[ghUnderscoreKey] !== undefined && process.env[ghUnderscoreKey] !== '') {
    return process.env[ghUnderscoreKey].trim();
  }
  const altEnvKey = name.replace(/[\s-]+/g, '_').toUpperCase();
  if (process.env[altEnvKey] !== undefined && process.env[altEnvKey] !== '') {
    return process.env[altEnvKey].trim();
  }
  return fallback;
}

function parseThreshold(value, defaultValue) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseOptionalNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return null;
  }
  const parsed = Number.parseFloat(String(value).trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBoolean(value, defaultValue) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return defaultValue;
  }
  const lower = String(value).trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return defaultValue;
}

function buildCommentMarker(commentId) {
  const sanitized = String(commentId || DEFAULT_COMMENT_ID)
    .replace(/-->/g, '-')
    .replace(/[^a-zA-Z0-9._:-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return `<!-- ${sanitized || DEFAULT_COMMENT_ID} -->`;
}

function parseExtensions(extInput) {
  if (!extInput) return [];
  const raw = extInput
    .split(/[\r\n,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const normalized = new Set();
  for (const ext of raw) {
    normalized.add(ext.startsWith('.') ? ext : `.${ext}`);
  }
  return Array.from(normalized);
}

function setGitHubOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  fs.appendFileSync(outputPath, `${name}=${value}\n`, 'utf8');
}

function writeStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Glob & File Discovery (Zero External Dependencies)
// ---------------------------------------------------------------------------

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function globToRegExp(globPattern) {
  const normalized = toPosix(globPattern).replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i++;
    } else if (ch === '?') {
      regexStr += '[^/]';
      i++;
    } else if ('\\.^$+()[]{}|'.includes(ch)) {
      regexStr += `\\${ch}`;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }

  regexStr += '$';
  return new RegExp(regexStr, process.platform === 'win32' ? 'i' : '');
}

function walkDirectory(dir, baseDir, results) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.venv' || entry.name === '__pycache__') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDirectory(fullPath, baseDir, results);
    } else if (entry.isFile()) {
      const relPath = toPosix(path.relative(baseDir, fullPath));
      results.push({ fullPath, relPath });
    }
  }
}

function getGlobBaseDir(rawPattern, workspaceDir) {
  const posixPattern = toPosix(rawPattern);
  const magicIdx = posixPattern.search(/[*?]/);
  const staticPrefix = magicIdx === -1 ? posixPattern : posixPattern.slice(0, magicIdx);
  const lastSlash = staticPrefix.lastIndexOf('/');
  const dirPart = lastSlash === -1 ? '' : staticPrefix.slice(0, lastSlash + 1);
  if (!dirPart) {
    return path.resolve(workspaceDir);
  }
  const resolved = path.isAbsolute(dirPart)
    ? path.resolve(dirPart)
    : path.resolve(workspaceDir, dirPart);
  return fs.existsSync(resolved) ? resolved : path.resolve(workspaceDir);
}

function resolveCoberturaFiles(patternInput, workspaceDir) {
  const rawPatterns = patternInput
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const matchedPaths = new Set();
  const walkCache = new Map();

  const getFilesUnder = (rootDir) => {
    const key = path.resolve(rootDir);
    if (!walkCache.has(key)) {
      const files = [];
      walkDirectory(key, key, files);
      walkCache.set(key, files);
    }
    return walkCache.get(key);
  };

  for (const rawPattern of rawPatterns) {
    const hasMagic = /[*?]/.test(rawPattern);
    if (!hasMagic) {
      const candidate = path.isAbsolute(rawPattern)
        ? rawPattern
        : path.resolve(workspaceDir, rawPattern);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        matchedPaths.add(path.resolve(candidate));
      }
      continue;
    }

    const searchRoot = getGlobBaseDir(rawPattern, workspaceDir);
    const allFiles = getFilesUnder(searchRoot);
    const regex = globToRegExp(rawPattern);
    const normalizedWs = path.resolve(workspaceDir);

    for (const file of allFiles) {
      const relFromWs = toPosix(path.relative(normalizedWs, file.fullPath));
      if (
        regex.test(relFromWs) ||
        regex.test(file.relPath) ||
        regex.test(toPosix(file.fullPath))
      ) {
        matchedPaths.add(path.resolve(file.fullPath));
      }
    }
  }

  return Array.from(matchedPaths).sort();
}

// ---------------------------------------------------------------------------
// Cobertura XML Parser & Multi-Report Merger (.NET, Python, Node/TS, etc.)
// ---------------------------------------------------------------------------

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseAttributes(attrString) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attrRegex.exec(attrString)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function joinSourceAndFile(rawSource, rawFile) {
  const normSource = toPosix(rawSource).trim();
  const cleanFile = toPosix(rawFile).trim().replace(/^\/+/, '');
  if (!normSource || normSource === '.' || normSource === './') return cleanFile;
  if (normSource === '/') return `/${cleanFile}`;
  return `${normSource.replace(/\/+$/, '')}/${cleanFile}`;
}

function normalizeWorkspacePath(workspaceDir) {
  const raw = toPosix(workspaceDir || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) {
    return raw.replace(/\/+$/, '');
  }
  return toPosix(path.resolve(workspaceDir)).replace(/\/+$/, '');
}

function normalizeSourceFilePath(rawFilename, sources, workspaceDir) {
  let filename = toPosix(rawFilename).trim();
  const normalizedWorkspace = normalizeWorkspacePath(workspaceDir);
  const lowerWs = `${normalizedWorkspace.toLowerCase()}/`;

  // Combine relative filename with <source> entries when helpful (Coverlet, coverage.py, Istanbul/Vitest)
  if (sources.length > 0 && !filename.startsWith('/') && !/^[a-zA-Z]:\//.test(filename)) {
    let matchedCombined = null;
    for (const src of sources) {
      const combined = joinSourceAndFile(src, filename);
      if (combined.toLowerCase().startsWith(lowerWs)) {
        matchedCombined = combined;
        break;
      }
    }
    if (!matchedCombined) {
      for (const src of sources) {
        const combined = joinSourceAndFile(src, filename);
        if (/\/work\/[^/]+\/[^/]+\/.+$/.test(combined)) {
          matchedCombined = combined;
          break;
        }
      }
    }
    if (!matchedCombined) {
      // Handle relative <source> folders like "src" or "packages/sdk/src"
      for (const src of sources) {
        const normSrc = toPosix(src).trim().replace(/^\.\//, '').replace(/\/+$/, '');
        if (normSrc && normSrc !== '.' && !normSrc.startsWith('/') && !/^[a-zA-Z]:/.test(normSrc)) {
          matchedCombined = `${normSrc}/${filename.replace(/^\/+/, '')}`;
          break;
        }
      }
    }
    if (matchedCombined) {
      filename = matchedCombined;
    }
  }

  // Strip workspace root prefix (case-insensitive for Windows paths)
  const lowerFile = filename.toLowerCase();
  if (lowerFile.startsWith(lowerWs)) {
    filename = filename.slice(lowerWs.length);
  } else {
    // Also handle GitHub hosted runner paths like /home/runner/work/<repo>/<repo>/...
    const ghWorkMatch = filename.match(/(?:^|\/)work\/[^/]+\/[^/]+\/(.+)$/);
    if (ghWorkMatch) {
      filename = ghWorkMatch[1];
    }
  }

  return filename.replace(/^\.\//, '').replace(/^\/+/, '');
}

function parseConditionCoverage(attrValue) {
  if (!attrValue) return null;
  // Standard Cobertura format: "50% (1/2)"
  const match = attrValue.match(/\((\d+)\s*\/\s*(\d+)\)/);
  if (!match) return null;
  return {
    covered: Number.parseInt(match[1], 10),
    total: Number.parseInt(match[2], 10),
  };
}

function parseCoberturaXml(xmlContent, workspaceDir) {
  const sources = [];
  const sourceRegex = /<source>([\s\S]*?)<\/source>/gi;
  let srcMatch;
  while ((srcMatch = sourceRegex.exec(xmlContent)) !== null) {
    const val = decodeXmlEntities(srcMatch[1].trim());
    if (val) sources.push(val);
  }

  const rootMatch = xmlContent.match(/<coverage\b([^>]*)>/i);
  const rootAttrs = rootMatch ? parseAttributes(rootMatch[1]) : {};

  // Parse all <class ...>...</class> blocks
  const classes = [];
  const classRegex = /<class\b([^>]*?)(?:\/>|>([\s\S]*?)<\/class>)/gi;
  let clsMatch;
  while ((clsMatch = classRegex.exec(xmlContent)) !== null) {
    const attrs = parseAttributes(clsMatch[1]);
    const body = clsMatch[2] || '';
    const filename = normalizeSourceFilePath(attrs.filename || '', sources, workspaceDir);
    if (!filename) continue;

    // Strip <methods> blocks (both container and self-closing) so we read class-level <lines> without double-counting
    const bodyWithoutMethods = body
      .replace(/<methods\b[^>]*\/>/gi, '')
      .replace(/<methods\b[^>]*>[\s\S]*?<\/methods>/gi, '');
    const lineSearchScope = /<line\b/i.test(bodyWithoutMethods) ? bodyWithoutMethods : body;

    const lines = [];
    const lineRegex = /<line\b([^>]*?)\/?>/gi;
    let lineMatch;
    while ((lineMatch = lineRegex.exec(lineSearchScope)) !== null) {
      const lineAttrs = parseAttributes(lineMatch[1]);
      const number = Number.parseInt(lineAttrs.number, 10);
      if (!Number.isFinite(number)) continue;

      const hits = Number.parseInt(lineAttrs.hits || '0', 10) || 0;
      const isBranch = String(lineAttrs.branch || '').toLowerCase() === 'true';
      const cond = isBranch ? parseConditionCoverage(lineAttrs['condition-coverage']) : null;

      lines.push({
        number,
        hits,
        branchCovered: cond ? cond.covered : 0,
        branchTotal: cond ? cond.total : 0,
      });
    }

    classes.push({
      name: attrs.name || '',
      filename,
      lineRate: Number.parseFloat(attrs['line-rate']),
      branchRate: Number.parseFloat(attrs['branch-rate']),
      lines,
    });
  }

  return {
    root: {
      lineRate: Number.parseFloat(rootAttrs['line-rate']),
      branchRate: Number.parseFloat(rootAttrs['branch-rate']),
      linesCovered: Number.parseInt(rootAttrs['lines-covered'], 10),
      linesValid: Number.parseInt(rootAttrs['lines-valid'], 10),
      branchesCovered: Number.parseInt(rootAttrs['branches-covered'], 10),
      branchesValid: Number.parseInt(rootAttrs['branches-valid'], 10),
    },
    classes,
  };
}

function mergeCoverageReports(filePaths, workspaceDir) {
  /** @type {Map<string, Map<number, { hits: number, branchCovered: number, branchTotal: number }>>} */
  const fileLineMaps = new Map();
  const parsedRoots = [];

  for (const xmlPath of filePaths) {
    const content = fs.readFileSync(xmlPath, 'utf8');
    const parsed = parseCoberturaXml(content, workspaceDir);
    parsedRoots.push(parsed.root);

    for (const cls of parsed.classes) {
      if (!fileLineMaps.has(cls.filename)) {
        fileLineMaps.set(cls.filename, new Map());
      }
      const lineMap = fileLineMaps.get(cls.filename);

      for (const line of cls.lines) {
        const existing = lineMap.get(line.number);
        if (!existing) {
          lineMap.set(line.number, {
            hits: line.hits,
            branchCovered: line.branchCovered,
            branchTotal: line.branchTotal,
          });
        } else {
          existing.hits += line.hits;
          existing.branchCovered = Math.max(existing.branchCovered, line.branchCovered);
          existing.branchTotal = Math.max(existing.branchTotal, line.branchTotal);
        }
      }
    }
  }

  const files = [];
  let totalLinesCovered = 0;
  let totalLinesValid = 0;
  let totalBranchesCovered = 0;
  let totalBranchesValid = 0;

  for (const [filename, lineMap] of fileLineMaps.entries()) {
    let linesCovered = 0;
    let linesValid = 0;
    let branchesCovered = 0;
    let branchesValid = 0;

    for (const entry of lineMap.values()) {
      linesValid++;
      if (entry.hits > 0) linesCovered++;
      if (entry.branchTotal > 0) {
        branchesValid += entry.branchTotal;
        branchesCovered += Math.min(entry.branchCovered, entry.branchTotal);
      }
    }

    if (linesValid === 0) continue;

    totalLinesCovered += linesCovered;
    totalLinesValid += linesValid;
    totalBranchesCovered += branchesCovered;
    totalBranchesValid += branchesValid;

    files.push({
      filename,
      linesCovered,
      linesValid,
      linePct: (linesCovered / linesValid) * 100,
      branchesCovered,
      branchesValid,
      branchPct: branchesValid > 0 ? (branchesCovered / branchesValid) * 100 : null,
    });
  }

  files.sort((a, b) => a.filename.localeCompare(b.filename));

  // Fallback to root XML attributes if no line-level nodes were found
  let totalLinePct = totalLinesValid > 0 ? (totalLinesCovered / totalLinesValid) * 100 : 0;
  let totalBranchPct = totalBranchesValid > 0 ? (totalBranchesCovered / totalBranchesValid) * 100 : null;

  if (totalLinesValid === 0 && parsedRoots.length > 0) {
    let sumCovered = 0;
    let sumValid = 0;
    let sumBrCovered = 0;
    let sumBrValid = 0;
    for (const r of parsedRoots) {
      if (Number.isFinite(r.linesCovered)) sumCovered += r.linesCovered;
      if (Number.isFinite(r.linesValid)) sumValid += r.linesValid;
      if (Number.isFinite(r.branchesCovered)) sumBrCovered += r.branchesCovered;
      if (Number.isFinite(r.branchesValid)) sumBrValid += r.branchesValid;
    }
    totalLinesCovered = sumCovered;
    totalLinesValid = sumValid;
    totalBranchesCovered = sumBrCovered;
    totalBranchesValid = sumBrValid;
    totalLinePct =
      totalLinesValid > 0
        ? (totalLinesCovered / totalLinesValid) * 100
        : Number.isFinite(parsedRoots[0].lineRate)
          ? parsedRoots[0].lineRate * 100
          : 0;
    totalBranchPct =
      totalBranchesValid > 0
        ? (totalBranchesCovered / totalBranchesValid) * 100
        : Number.isFinite(parsedRoots[0].branchRate)
          ? parsedRoots[0].branchRate * 100
          : null;
  }

  return {
    summary: {
      linesCovered: totalLinesCovered,
      linesValid: totalLinesValid,
      linePct: totalLinePct,
      branchesCovered: totalBranchesCovered,
      branchesValid: totalBranchesValid,
      branchPct: totalBranchPct,
    },
    files,
  };
}

// ---------------------------------------------------------------------------
// File Matching & Markdown Table Builder (Language-Agnostic)
// ---------------------------------------------------------------------------

function getStatusLevel(pct, minGreen, minYellow) {
  if (pct === null || !Number.isFinite(pct)) return 'unknown';
  if (pct >= minGreen) return 'green';
  if (pct >= minYellow) return 'yellow';
  return 'red';
}

function getStatusIcon(pct, minGreen, minYellow) {
  const level = getStatusLevel(pct, minGreen, minYellow);
  if (level === 'green') return '🟢';
  if (level === 'yellow') return '🟡';
  if (level === 'red') return '🔴';
  return '⚪';
}

function formatPct(pct, minGreen, minYellow) {
  if (pct === null || !Number.isFinite(pct)) return 'N/A';
  const icon = getStatusIcon(pct, minGreen, minYellow);
  return `${icon} ${pct.toFixed(2)}%`;
}

function escapeMarkdownCell(text) {
  return String(text).replace(/\|/g, '\\|');
}

function detectReportExtensions(coverageFiles) {
  const exts = new Set();
  for (const cf of coverageFiles) {
    const ext = path.extname(cf.filename).toLowerCase();
    if (ext) exts.add(ext);
  }
  return Array.from(exts).sort();
}

function matchChangedSourceFiles(changedFiles, coverageFiles, explicitExtensions = []) {
  const activeExtensions =
    explicitExtensions.length > 0 ? explicitExtensions : detectReportExtensions(coverageFiles);

  const normalizedChanged = changedFiles
    .map((f) => toPosix(f).replace(/^\.\//, '').replace(/^\/+/, ''))
    .filter(Boolean);

  const targetFiles =
    activeExtensions.length > 0
      ? normalizedChanged.filter((f) => {
          const lower = f.toLowerCase();
          return activeExtensions.some((ext) => lower.endsWith(ext));
        })
      : normalizedChanged;

  if (targetFiles.length === 0) {
    return { hasTargetFiles: false, activeExtensions, matched: [], unmatched: [] };
  }

  const matched = [];
  const unmatched = [];
  const usedCoverage = new Set();

  for (const prFile of targetFiles) {
    const prLower = prFile.toLowerCase();

    let found = coverageFiles.find((cf) => cf.filename.toLowerCase() === prLower);
    if (!found) {
      const suffixMatches = coverageFiles
        .filter((cf) => {
          const cfLower = cf.filename.toLowerCase();
          return prLower.endsWith(`/${cfLower}`) || cfLower.endsWith(`/${prLower}`);
        })
        .sort((a, b) => b.filename.length - a.filename.length);
      found = suffixMatches[0];
    }

    if (found) {
      if (!usedCoverage.has(found.filename)) {
        usedCoverage.add(found.filename);
        matched.push({ ...found, displayPath: prFile });
      }
    } else {
      unmatched.push(prFile);
    }
  }

  return { hasTargetFiles: true, activeExtensions, matched, unmatched };
}

function formatExtensionLabel(extensions) {
  if (!extensions || extensions.length === 0) return 'source';
  return extensions.map((ext) => `\`${ext}\``).join(' / ');
}

function buildFilesTable(rows, minGreen, minYellow) {
  const lines = [
    '| File | Line Coverage | Branch Coverage | Lines |',
    '| :--- | :---: | :---: | :---: |',
  ];

  for (const row of rows) {
    const fileLabel = `\`${escapeMarkdownCell(row.displayPath || row.filename)}\``;
    const lineCol = formatPct(row.linePct, minGreen, minYellow);
    const branchCol = formatPct(row.branchPct, minGreen, minYellow);
    const countCol = `${row.linesCovered} / ${row.linesValid}`;
    lines.push(`| ${fileLabel} | ${lineCol} | ${branchCol} | ${countCol} |`);
  }

  return lines.join('\n');
}

function buildMarkdownReport(report, changedFiles, options) {
  const {
    minGreen = 80,
    minYellow = 60,
    reportCount = 1,
    title = DEFAULT_TITLE,
    commentMarker = buildCommentMarker(DEFAULT_COMMENT_ID),
    fileExtensions = [],
    failUnder = null,
    collapseAllFiles = true,
  } = options || {};

  const { summary, files } = report;

  const overallIcon = getStatusIcon(summary.linePct, minGreen, minYellow);
  const lineSummary = `${overallIcon} **${summary.linePct.toFixed(2)}%**`;
  const branchSummary =
    summary.branchPct !== null
      ? `${getStatusIcon(summary.branchPct, minGreen, minYellow)} **${summary.branchPct.toFixed(2)}%**`
      : 'N/A';

  const sections = [];

  // Sticky marker
  sections.push(commentMarker);

  // 1. Overall Summary
  sections.push(`## ${title}`);
  sections.push(
    [
      '| Metric | Coverage | Details |',
      '| :--- | :---: | :---: |',
      `| **Line Coverage** | ${lineSummary} | ${summary.linesCovered} / ${summary.linesValid} lines |`,
      `| **Branch Coverage** | ${branchSummary} | ${summary.branchesValid > 0 ? `${summary.branchesCovered} / ${summary.branchesValid} branches` : 'No branches'} |`,
    ].join('\n')
  );

  const metaParts = [`Thresholds: 🟢 ≥ ${minGreen}% | 🟡 ≥ ${minYellow}% | 🔴 < ${minYellow}%`];
  if (failUnder !== null) {
    const passed = summary.linePct >= failUnder;
    metaParts.push(`Min Required: **${failUnder}%** (${passed ? '✅ Passed' : '❌ Failed'})`);
  }
  if (reportCount > 1) {
    metaParts.push(`Merged **${reportCount}** coverage reports`);
  }
  sections.push(`> ${metaParts.join(' · ')}`);

  // 2. Changed Files
  sections.push('### Changed Files');
  if (changedFiles === null) {
    sections.push('_Changed files are only evaluated on Pull Request events (or via `--changed-files` in dry-run mode)._');
  } else {
    const { hasTargetFiles, activeExtensions, matched, unmatched } = matchChangedSourceFiles(
      changedFiles,
      files,
      fileExtensions
    );
    const extLabel = formatExtensionLabel(activeExtensions);

    if (!hasTargetFiles) {
      sections.push(`_No ${extLabel} files were changed in this Pull Request._`);
    } else if (matched.length === 0) {
      sections.push(
        `_None of the changed ${extLabel} files in this Pull Request have executable coverage metrics (e.g., test files, type definitions, or excluded generated code)._`
      );
    } else {
      sections.push(buildFilesTable(matched, minGreen, minYellow));
      if (unmatched.length > 0) {
        sections.push(
          `> ℹ️ ${unmatched.length} changed ${extLabel} file(s) had no instrumented lines (e.g., test files or generated code).`
        );
      }
    }
  }

  // 3. All Files Coverage (with GitHub 65,536-char comment safety guard)
  const prefixMarkdown = sections.join('\n\n');
  if (files.length > 0) {
    const headerLines = collapseAllFiles
      ? [
          '<details>',
          '<summary>All Files Coverage</summary>',
          '',
          '| File | Line Coverage | Branch Coverage | Lines |',
          '| :--- | :---: | :---: | :---: |',
        ]
      : [
          '### All Files Coverage',
          '',
          '| File | Line Coverage | Branch Coverage | Lines |',
          '| :--- | :---: | :---: | :---: |',
        ];
    const footerLines = collapseAllFiles ? ['', '</details>'] : [];
    const baseLength =
      prefixMarkdown.length + 2 + headerLines.join('\n').length + footerLines.join('\n').length + 120;

    const includedRows = [];
    let currentLength = baseLength;
    for (const row of files) {
      const fileLabel = `\`${escapeMarkdownCell(row.displayPath || row.filename)}\``;
      const lineCol = formatPct(row.linePct, minGreen, minYellow);
      const branchCol = formatPct(row.branchPct, minGreen, minYellow);
      const countCol = `${row.linesCovered} / ${row.linesValid}`;
      const rowStr = `| ${fileLabel} | ${lineCol} | ${branchCol} | ${countCol} |`;

      if (currentLength + rowStr.length + 1 > MAX_GITHUB_COMMENT_LENGTH) {
        break;
      }
      includedRows.push(rowStr);
      currentLength += rowStr.length + 1;
    }

    const omittedCount = files.length - includedRows.length;
    const detailsBody = [...headerLines, ...includedRows];
    if (omittedCount > 0) {
      detailsBody.push('');
      detailsBody.push(
        `> ⚠️ _${omittedCount} additional file(s) omitted to stay within GitHub's 65,536-character PR comment limit._`
      );
    }
    detailsBody.push(...footerLines);
    sections.push(detailsBody.join('\n'));
  } else {
    const emptyBlock = collapseAllFiles
      ? [
          '<details>',
          '<summary>All Files Coverage</summary>',
          '',
          '_No instrumented files found in the coverage report._',
          '',
          '</details>',
        ]
      : ['### All Files Coverage', '', '_No instrumented files found in the coverage report._'];
    sections.push(emptyBlock.join('\n'));
  }

  return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// GitHub REST API Client (Built-in fetch, Zero External Dependencies)
// ---------------------------------------------------------------------------

async function githubApiRequest(method, url, token, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'hipcall-cobertura-coverage-table-action',
  };

  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const response = await fetch(url, init);
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const hint =
      response.status === 403
        ? ' (Check that the workflow grants "pull-requests: write" and "contents: read" permissions.)'
        : '';
    throw new Error(`GitHub API ${method} ${url} failed (${response.status}): ${errText}${hint}`);
  }
  return response.json();
}

async function fetchPaginatedList(baseUrl, token) {
  const items = [];
  let page = 1;
  while (true) {
    const sep = baseUrl.includes('?') ? '&' : '?';
    const pageUrl = `${baseUrl}${sep}per_page=100&page=${page}`;
    const data = await githubApiRequest('GET', pageUrl, token);
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...data);
    if (data.length < 100) break;
    page++;
  }
  return items;
}

function getPullRequestContext() {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!repo || !eventPath || !fs.existsSync(eventPath)) {
    return null;
  }

  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName) return null;

  try {
    const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    const pullNumber =
      payload.pull_request?.number ||
      (payload.issue?.pull_request ? payload.issue.number : null);
    if (!pullNumber) return null;
    return { owner, repo: repoName, pullNumber };
  } catch {
    return null;
  }
}

async function fetchPrChangedFiles(ctx, token) {
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  const url = `${apiBase}/repos/${ctx.owner}/${ctx.repo}/pulls/${ctx.pullNumber}/files`;
  const files = await fetchPaginatedList(url, token);
  return files
    .filter((f) => f && f.filename && f.status !== 'removed')
    .map((f) => f.filename);
}

async function upsertStickyPrComment(ctx, token, markdownBody, commentMarker) {
  const marker = commentMarker || buildCommentMarker(DEFAULT_COMMENT_ID);
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  const listUrl = `${apiBase}/repos/${ctx.owner}/${ctx.repo}/issues/${ctx.pullNumber}/comments`;
  const comments = await fetchPaginatedList(listUrl, token);

  const existing = comments.find(
    (c) => typeof c.body === 'string' && c.body.includes(marker)
  );

  if (existing) {
    const updateUrl = `${apiBase}/repos/${ctx.owner}/${ctx.repo}/issues/comments/${existing.id}`;
    await githubApiRequest('PATCH', updateUrl, token, { body: markdownBody });
    console.log(`Updated existing coverage comment #${existing.id} on PR #${ctx.pullNumber}.`);
  } else {
    const created = await githubApiRequest('POST', listUrl, token, { body: markdownBody });
    console.log(`Created new coverage comment #${created.id} on PR #${ctx.pullNumber}.`);
  }
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

async function run() {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  const dryRun =
    cliArgs['dry-run'] === 'true' ||
    String(process.env.DRY_RUN || '').toLowerCase() === 'true';

  const coberturaPathInput = getInput('cobertura-path', cliArgs);
  if (!coberturaPathInput) {
    throw new Error('Input "cobertura-path" is required (or pass --cobertura-path <path-or-glob>).');
  }

  const githubToken = getInput('github-token', cliArgs, process.env.GITHUB_TOKEN || '');
  const minGreen = parseThreshold(getInput('min-coverage-green', cliArgs, '80'), 80);
  const minYellow = parseThreshold(getInput('min-coverage-yellow', cliArgs, '60'), 60);
  const failUnder = parseOptionalNumber(getInput('fail-under', cliArgs, ''));
  const fileExtensions = parseExtensions(getInput('file-extensions', cliArgs, ''));
  const title = getInput('title', cliArgs, DEFAULT_TITLE) || DEFAULT_TITLE;
  const commentId = getInput('comment-id', cliArgs, DEFAULT_COMMENT_ID) || DEFAULT_COMMENT_ID;
  const commentMarker = buildCommentMarker(commentId);
  const collapseAllFiles = parseBoolean(getInput('collapse-all-files', cliArgs, 'true'), true);
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();

  const xmlFiles = resolveCoberturaFiles(coberturaPathInput, workspaceDir);
  if (xmlFiles.length === 0) {
    throw new Error(`No Cobertura XML files matched pattern: ${coberturaPathInput}`);
  }

  console.log(`Found ${xmlFiles.length} Cobertura XML file(s):`);
  for (const file of xmlFiles) {
    console.log(`  - ${file}`);
  }

  const report = mergeCoverageReports(xmlFiles, workspaceDir);
  const status = getStatusLevel(report.summary.linePct, minGreen, minYellow);

  // Set GitHub Action outputs
  setGitHubOutput('line-coverage', report.summary.linePct.toFixed(2));
  setGitHubOutput(
    'branch-coverage',
    report.summary.branchPct !== null ? report.summary.branchPct.toFixed(2) : 'N/A'
  );
  setGitHubOutput('lines-covered', String(report.summary.linesCovered));
  setGitHubOutput('lines-valid', String(report.summary.linesValid));
  setGitHubOutput('branches-covered', String(report.summary.branchesCovered));
  setGitHubOutput('branches-valid', String(report.summary.branchesValid));
  setGitHubOutput('status', status);

  let changedFiles = null;
  const prContext = dryRun ? null : getPullRequestContext();

  if (dryRun) {
    const dryChangedInput = getInput('changed-files', cliArgs, '');
    if (dryChangedInput) {
      changedFiles = dryChangedInput
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  } else if (prContext && githubToken) {
    changedFiles = await fetchPrChangedFiles(prContext, githubToken);
  }

  const markdown = buildMarkdownReport(report, changedFiles, {
    minGreen,
    minYellow,
    reportCount: xmlFiles.length,
    title,
    commentMarker,
    fileExtensions,
    failUnder,
    collapseAllFiles,
  });

  if (dryRun) {
    console.log('\n--- DRY RUN MARKDOWN OUTPUT ---\n');
    console.log(markdown);
    console.log('\n--- END DRY RUN OUTPUT ---');
  } else {
    // Always write to GitHub Actions Step Summary
    writeStepSummary(markdown);

    if (!prContext) {
      console.log('Not running inside a Pull Request event; wrote report to GITHUB_STEP_SUMMARY only.');
    } else if (!githubToken) {
      console.warn('github-token input was not provided; skipping PR comment.');
    } else {
      await upsertStickyPrComment(prContext, githubToken, markdown, commentMarker);
    }
  }

  if (failUnder !== null && report.summary.linePct < failUnder) {
    throw new Error(
      `Total line coverage ${report.summary.linePct.toFixed(2)}% is below the required threshold of ${failUnder}%.`
    );
  }
}

module.exports = {
  DEFAULT_COMMENT_ID,
  DEFAULT_TITLE,
  parseCliArgs,
  getInput,
  parseThreshold,
  parseOptionalNumber,
  parseBoolean,
  buildCommentMarker,
  parseExtensions,
  globToRegExp,
  resolveCoberturaFiles,
  normalizeSourceFilePath,
  parseCoberturaXml,
  mergeCoverageReports,
  getStatusLevel,
  getStatusIcon,
  detectReportExtensions,
  matchChangedSourceFiles,
  buildMarkdownReport,
  getPullRequestContext,
  fetchPrChangedFiles,
  upsertStickyPrComment,
  run,
};

if (require.main === module) {
  run().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
