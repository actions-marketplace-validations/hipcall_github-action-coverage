'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getInput,
  buildCommentMarker,
  parseExtensions,
  normalizeSourceFilePath,
  mergeCoverageReports,
  resolveCoberturaFiles,
  detectReportExtensions,
  matchChangedSourceFiles,
  buildMarkdownReport,
  getStatusIcon,
  upsertStickyPrComment,
} = require('./index.js');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hipcall-cobertura-test-'));
}

test('getInput supports CLI args, GitHub hyphenated env, underscored INPUT_ env, and plain env', () => {
  const keys = ['INPUT_COBERTURA-PATH', 'INPUT_COBERTURA_PATH', 'COBERTURA_PATH'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];

    process.env.COBERTURA_PATH = 'plain.xml';
    assert.equal(getInput('cobertura-path', {}), 'plain.xml');

    process.env.INPUT_COBERTURA_PATH = 'underscore.xml';
    assert.equal(getInput('cobertura-path', {}), 'underscore.xml');

    process.env['INPUT_COBERTURA-PATH'] = 'gh.xml';
    assert.equal(getInput('cobertura-path', {}), 'gh.xml');

    assert.equal(getInput('cobertura-path', { 'cobertura-path': 'cli.xml' }), 'cli.xml');
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});

test('buildCommentMarker sanitizes comment IDs safely', () => {
  assert.equal(buildCommentMarker('hipcall-coverage-report'), '<!-- hipcall-coverage-report -->');
  assert.equal(buildCommentMarker('python-sdk'), '<!-- python-sdk -->');
  assert.equal(buildCommentMarker('bad-->id!!'), '<!-- bad-id -->');
});

test('parseExtensions normalizes with or without leading dots', () => {
  assert.deepEqual(parseExtensions('py, .ts, .JS\n.cs'), ['.py', '.ts', '.js', '.cs']);
  assert.deepEqual(parseExtensions(''), []);
});

test('normalizeSourceFilePath handles .NET, Python, Node/TS, Windows, Linux /, and GitHub runner paths', () => {
  // .NET Coverlet on Windows
  assert.equal(
    normalizeSourceFilePath('Authentication\\TokenProvider.cs', ['C:\\repo\\Hipcall.Sdk\\'], 'C:\\repo'),
    'Hipcall.Sdk/Authentication/TokenProvider.cs'
  );

  // Python pytest-cov on GitHub Linux runner with subfolder <source>
  assert.equal(
    normalizeSourceFilePath(
      'client.py',
      ['/home/runner/work/hipcall-python/hipcall-python/src/hipcall'],
      '/different/local/dir'
    ),
    'src/hipcall/client.py'
  );

  // Python coverage.py with relative <source>src/hipcall</source>
  assert.equal(
    normalizeSourceFilePath('auth/oauth.py', ['src/hipcall'], '/workspace/repo'),
    'src/hipcall/auth/oauth.py'
  );

  // Node/TS Istanbul/Vitest on GitHub Linux runner
  assert.equal(
    normalizeSourceFilePath(
      'src/client/hipcallClient.ts',
      ['/home/runner/work/hipcall-node/hipcall-node'],
      '/other/dir'
    ),
    'src/client/hipcallClient.ts'
  );
});

test('parses Python pytest-cov Cobertura XML (self-closing <methods/>) and auto-detects .py files', () => {
  const tmpDir = createTempDir();
  try {
    const pyXml = `<?xml version="1.0" ?>
<coverage version="7.6.1" timestamp="1730000000" lines-valid="5" lines-covered="4" line-rate="0.8" branches-covered="1" branches-valid="2" branch-rate="0.5">
  <sources>
    <source>${path.join(tmpDir, 'src', 'hipcall')}</source>
  </sources>
  <packages>
    <package name="." line-rate="0.8" branch-rate="0.5">
      <classes>
        <class name="client.py" filename="client.py" line-rate="0.8" branch-rate="0.5">
          <methods/>
          <lines>
            <line number="1" hits="1"/>
            <line number="2" hits="1"/>
            <line number="5" hits="1" branch="true" condition-coverage="50% (1/2)"/>
            <line number="6" hits="1"/>
            <line number="8" hits="0"/>
          </lines>
        </class>
      </classes>
    </package>
  </packages>
</coverage>`;

    const xmlPath = path.join(tmpDir, 'coverage.xml');
    fs.writeFileSync(xmlPath, pyXml, 'utf8');

    const report = mergeCoverageReports([xmlPath], tmpDir);
    assert.equal(report.summary.linesCovered, 4);
    assert.equal(report.summary.linesValid, 5);
    assert.equal(report.summary.linePct, 80);
    assert.equal(report.summary.branchesCovered, 1);
    assert.equal(report.summary.branchesValid, 2);
    assert.equal(report.summary.branchPct, 50);
    assert.equal(report.files[0].filename, 'src/hipcall/client.py');
    assert.deepEqual(detectReportExtensions(report.files), ['.py']);

    const md = buildMarkdownReport(
      report,
      ['src/hipcall/client.py', 'README.md', 'pyproject.toml'],
      { title: '📊 Python SDK Coverage', commentMarker: buildCommentMarker('python-sdk') }
    );
    assert.ok(md.includes('<!-- python-sdk -->'));
    assert.ok(md.includes('## 📊 Python SDK Coverage'));
    assert.ok(md.includes('| `src/hipcall/client.py` | 🟢 80.00% | 🔴 50.00% | 4 / 5 |'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parses Node.js / TypeScript Vitest/Istanbul Cobertura XML and matches .ts/.js changed files', () => {
  const tmpDir = createTempDir();
  try {
    const nodeXml = `<?xml version="1.0" ?>
<coverage lines-valid="4" lines-covered="3" line-rate="0.75" branches-valid="2" branches-covered="2" branch-rate="1">
  <sources>
    <source>${tmpDir}</source>
  </sources>
  <packages>
    <package name="src" line-rate="0.75" branch-rate="1">
      <classes>
        <class name="client.ts" filename="src\\client.ts" line-rate="0.75" branch-rate="1">
          <methods>
            <method name="fetchCalls" hits="2" signature="()V">
              <lines><line number="10" hits="2"/></lines>
            </method>
          </methods>
          <lines>
            <line number="10" hits="2" branch="false"/>
            <line number="11" hits="2" branch="true" condition-coverage="100% (2/2)"/>
            <line number="12" hits="1" branch="false"/>
            <line number="15" hits="0" branch="false"/>
          </lines>
        </class>
      </classes>
    </package>
  </packages>
</coverage>`;

    const xmlPath = path.join(tmpDir, 'coverage', 'cobertura-coverage.xml');
    fs.mkdirSync(path.dirname(xmlPath), { recursive: true });
    fs.writeFileSync(xmlPath, nodeXml, 'utf8');

    const files = resolveCoberturaFiles('coverage/**/cobertura-coverage.xml', tmpDir);
    assert.equal(files.length, 1);

    const report = mergeCoverageReports(files, tmpDir);
    assert.equal(report.summary.linesCovered, 3);
    assert.equal(report.summary.linesValid, 4);
    assert.equal(report.summary.linePct, 75);
    assert.equal(report.summary.branchPct, 100);
    assert.equal(report.files[0].filename, 'src/client.ts');

    const match = matchChangedSourceFiles(['src/client.ts', 'package.json'], report.files);
    assert.equal(match.hasTargetFiles, true);
    assert.equal(match.matched.length, 1);
    assert.equal(match.unmatched.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('merges multiple .NET Cobertura XML files without double-counting lines', () => {
  const tmpDir = createTempDir();
  try {
    const xml1 = `<?xml version="1.0" encoding="utf-8"?>
<coverage line-rate="0.5" branch-rate="0.5" lines-covered="1" lines-valid="2" branches-covered="1" branches-valid="2">
  <sources><source>${tmpDir}</source></sources>
  <packages><package name="P1"><classes>
    <class name="Foo" filename="Src/Foo.cs" line-rate="0.5" branch-rate="0.5">
      <lines>
        <line number="10" hits="1" branch="True" condition-coverage="50% (1/2)" />
        <line number="11" hits="0" branch="False" />
      </lines>
    </class>
  </classes></package></packages>
</coverage>`;

    const xml2 = `<?xml version="1.0" encoding="utf-8"?>
<coverage line-rate="1.0" branch-rate="1.0" lines-covered="2" lines-valid="2" branches-covered="2" branches-valid="2">
  <sources><source>${tmpDir}</source></sources>
  <packages><package name="P1"><classes>
    <class name="Foo" filename="Src/Foo.cs" line-rate="1.0" branch-rate="1.0">
      <lines>
        <line number="10" hits="2" branch="True" condition-coverage="100% (2/2)" />
        <line number="11" hits="3" branch="False" />
      </lines>
    </class>
    <class name="Bar" filename="Src/Bar.cs" line-rate="0.5" branch-rate="0">
      <lines>
        <line number="1" hits="1" branch="False" />
        <line number="2" hits="0" branch="False" />
      </lines>
    </class>
  </classes></package></packages>
</coverage>`;

    const f1 = path.join(tmpDir, 'proj1', 'coverage.cobertura.xml');
    const f2 = path.join(tmpDir, 'proj2', 'coverage.cobertura.xml');
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    fs.mkdirSync(path.dirname(f2), { recursive: true });
    fs.writeFileSync(f1, xml1, 'utf8');
    fs.writeFileSync(f2, xml2, 'utf8');

    const discovered = resolveCoberturaFiles('**/coverage.cobertura.xml', tmpDir);
    assert.equal(discovered.length, 2);

    const merged = mergeCoverageReports(discovered, tmpDir);
    assert.equal(merged.summary.linesCovered, 3);
    assert.equal(merged.summary.linesValid, 4);
    assert.equal(merged.summary.linePct, 75);
    assert.equal(merged.summary.branchPct, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getStatusIcon and failUnder badge render correctly in Markdown report', () => {
  assert.equal(getStatusIcon(80, 80, 60), '🟢');
  assert.equal(getStatusIcon(65, 80, 60), '🟡');
  assert.equal(getStatusIcon(40, 80, 60), '🔴');
  assert.equal(getStatusIcon(null, 80, 60), '⚪');

  const md = buildMarkdownReport(
    {
      summary: {
        linesCovered: 5,
        linesValid: 10,
        linePct: 50,
        branchesCovered: 0,
        branchesValid: 0,
        branchPct: null,
      },
      files: [{ filename: 'app.py', linesCovered: 5, linesValid: 10, linePct: 50, branchPct: null }],
    },
    ['README.md'],
    { minGreen: 80, minYellow: 60, failUnder: 70 }
  );

  assert.ok(md.includes('Min Required: **70%** (❌ Failed)'));
  assert.ok(md.includes('No `.py` files were changed in this Pull Request.'));
});

test('upsertStickyPrComment isolates comments by custom commentMarker (monorepo support)', async () => {
  const calls = [];
  const originalFetch = global.fetch;

  try {
    global.fetch = async (url, init) => {
      calls.push({ method: init.method, url, body: init.body });
      if (init.method === 'GET') {
        return {
          ok: true,
          json: async () => [
            { id: 10, body: '<!-- python-sdk -->\nold python report' },
            { id: 20, body: '<!-- node-sdk -->\nold node report' },
          ],
        };
      }
      return { ok: true, json: async () => ({ id: 20 }) };
    };

    // Updates ONLY the node-sdk comment (#20)
    await upsertStickyPrComment(
      { owner: 'hipcall', repo: 'sdk', pullNumber: 5 },
      'tok',
      '<!-- node-sdk -->\nnew node report',
      '<!-- node-sdk -->'
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'PATCH');
    assert.ok(calls[1].url.endsWith('/issues/comments/20'));

    // Creates a NEW comment when dotnet-sdk marker does not exist yet
    calls.length = 0;
    await upsertStickyPrComment(
      { owner: 'hipcall', repo: 'sdk', pullNumber: 5 },
      'tok',
      '<!-- dotnet-sdk -->\nnew dotnet report',
      '<!-- dotnet-sdk -->'
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'POST');
    assert.ok(calls[1].url.endsWith('/issues/5/comments'));
  } finally {
    global.fetch = originalFetch;
  }
});
