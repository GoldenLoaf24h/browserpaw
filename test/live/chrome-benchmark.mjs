import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const WARMUPS = 3;
const SAMPLES = 30;
const FIELD_COUNT = 160;
const DENSE_FIELD_COUNT = 2_560;
const denseFieldIds = Array.from(
  { length: DENSE_FIELD_COUNT },
  (_, index) => `bench-field-${index + 1}`,
);
const fieldIds = denseFieldIds.slice(0, FIELD_COUNT);
const updatedField = fieldIds[Math.floor(fieldIds.length / 2)];

export function serveBenchmarkForm(request, response) {
  const path = request.url.split('?')[0];
  if (path === '/benchmark/edge-target') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><meta charset="utf-8"><title>BrowserPaw click target fixture</title>
      <style>
        #edge-button { position: fixed; left: 60px; top: 50px; width: 180px; height: 40px; }
        #edge-cover { position: fixed; left: 86px; top: 45px; width: 160px; height: 50px; background: white; }
      </style>
      <button id="edge-button">Partially visible target</button><div id="edge-cover"></div>
      <script>
        globalThis.fixtureClickTargets = [];
        document.addEventListener('click', event => fixtureClickTargets.push(event.target.id));
      </script>`);
    return true;
  }
  const ids =
    path === '/benchmark/form'
      ? fieldIds.slice(0, 2)
      : path === '/benchmark/large-form'
        ? fieldIds
        : path === '/benchmark/dense-form'
          ? denseFieldIds
          : undefined;
  if (!ids) return false;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(`<!doctype html><meta charset="utf-8"><title>BrowserPaw performance form</title>
    <style>
      body { margin: 0; font: 14px sans-serif; }
      h1 { margin: 0; font-size: 20px; }
      form { display: grid; grid-template-columns: repeat(16, minmax(0, 1fr)); gap: 2px; }
      input { box-sizing: border-box; min-width: 0; width: 100%; height: 22px; }
    </style>
    <main><h1>Performance form</h1><form>${ids
      .map(
        (id, index) =>
          `<input id="${id}" aria-label="Field ${index + 1}" value="样本 ${index + 1}">`,
      )
      .join('')}</form></main>`);
  return true;
}

function assertFieldRecall({ treeString }, ids) {
  const reported = [...treeString.matchAll(/^\s*\[\d+\][^\n]*#(bench-field-\d+)\b/gm)].map(
    (match) => match[1],
  );
  assert.equal(reported.length, ids.length, 'Every fixture field must have exactly one ref.');
  assert.deepEqual(new Set(reported), new Set(ids));
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    p50: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

export async function runChromeBenchmark(url, invoke, report, cliOutputDir) {
  const benchmark = (report.benchmark = {
    status: 'failed',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    warmupsPerScenario: WARMUPS,
    samplesPerScenario: SAMPLES,
    fieldsInLargeForm: FIELD_COUNT,
    fieldsInDenseForm: DENSE_FIELD_COUNT,
    scenarios: {},
  });
  const request = async (args) => {
    const start = performance.now();
    const { stdout } = await invoke(args);
    const durationMs = performance.now() - start;
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.ok, true);
    let data = receipt.data;
    let resultFileBytes = 0;
    if (data?.resultPath) {
      const path = relative(cliOutputDir, data.resultPath);
      assert.ok(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
      const raw = await readFile(data.resultPath);
      resultFileBytes = raw.length;
      const result = JSON.parse(raw);
      data =
        result.structuredContent ??
        JSON.parse(
          result.content.find((part) => part.type === 'text' && part.text.startsWith('{')).text,
        );
    }
    return { data, durationMs, stdoutBytes: Buffer.byteLength(stdout, 'utf8'), resultFileBytes };
  };
  const { data: started } = await request(['task', 'start', 'Performance baseline']);
  const taskArgs = ['--task', started.task.id];
  let tabId;
  let failure;
  try {
    const { data: opened } = await request(['open', url + '/benchmark/form', ...taskArgs]);
    tabId = opened.tabId;
    const page = (args) => request([...args, ...taskArgs, '--tab', String(tabId)]);
    const navigate = async (path) => {
      await page(['nav', url + path]);
      await request(['task', 'resume', '--adopt', ...taskArgs]);
    };
    const observe = ['observe'];
    const { data: viewport } = await page([
      'eval',
      '({width:innerWidth,height:innerHeight,devicePixelRatio})',
    ]);
    benchmark.viewport = viewport.resultValue ?? JSON.parse(viewport.result);

    const measure = async (name, round, args, verify) => {
      const scenario = (benchmark.scenarios[name] ??= { samples: [], successCount: 0 });
      try {
        const { data, ...metrics } = await page(args);
        await verify(data);
        if (round >= 0) {
          scenario.samples.push(metrics);
          scenario.successCount++;
        }
      } catch (error) {
        const attempt = round < 0 ? `warmup ${round + WARMUPS + 1}` : `sample ${round + 1}`;
        throw new Error(`${name} ${attempt}: ${error.stdout || error.message}`, { cause: error });
      }
    };

    for (let round = -WARMUPS; round < SAMPLES; round++) {
      await navigate(`/benchmark/form?round=${round}`);
      await measure('observe-first', round, observe, (data) =>
        assertFieldRecall(data, fieldIds.slice(0, 2)),
      );
      await navigate(`/benchmark/large-form?round=${round}`);
      const assertLargeForm = (data) => assertFieldRecall(data, fieldIds);
      await measure('large-form-first', round, observe, assertLargeForm);
      await measure('large-form-repeat', round, observe, assertLargeForm);
      await page([
        'eval',
        `const field = document.getElementById('${updatedField}');
         const replacement = field.cloneNode();
         replacement.setAttribute('aria-label', 'Updated field');
         field.replaceWith(replacement);`,
      ]);
      await measure('large-form-after-update', round, observe, (data) => {
        assertLargeForm(data);
        assert.match(data.treeString, new RegExp(`Updated field[^\\n]*#${updatedField}\\b`));
      });
    }

    await navigate('/');
    for (let round = -WARMUPS; round < SAMPLES; round++) {
      await measure('observe-iframe', round, observe, ({ treeString }) => {
        assert.match(treeString, /^\[\d+\][^\n]*Frame input[^\n]*#inner[^\n]*frame="[1-9]\d*"/m);
        assert.match(treeString, /^\[\d+\][^\n]*Public name[^\n]*#name\b/m);
      });
    }

    await navigate('/benchmark/dense-form');
    for (let round = -WARMUPS; round < SAMPLES; round++) {
      await measure('dense-form-budget', round, observe, (data) => {
        assert.match(data.treeString, /^\s*\[\d+\][^\n]*#bench-field-1\b/m);
        assert.ok(data.omittedCandidates > 0, 'A budget-limited result must disclose omissions.');
        assert.ok(data.totalCandidates >= data.omittedCandidates + 1);
        assert.deepEqual(data.coverage.budgetLimitedFrameIds, [0]);
      });
    }

    await navigate('/benchmark/edge-target');
    const { data: edgeObservation } = await page(observe);
    const edgeRef = /^\s*\[(\d+)\][^\n]*#edge-button\b/m.exec(edgeObservation.treeString)?.[1];
    assert.ok(edgeRef, 'The visible part of the target must be observed.');
    await page(['click', edgeRef]);
    const { data: edgeClicks } = await page(['eval', 'globalThis.fixtureClickTargets']);
    assert.deepEqual(edgeClicks.resultValue ?? JSON.parse(edgeClicks.result), ['edge-button']);
    benchmark.edgeClickTargetVerified = true;

    await navigate('/slow-destination');
    for (let round = -WARMUPS; round < SAMPLES; round++) {
      const { data: occluded } = await page([
        'eval',
        `const field = document.getElementById('mid-note');
         field.blur();
         field.value = '';
         scrollTo(0, 0);
         const rect = field.getBoundingClientRect();
         return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== field;`,
      ]);
      assert.equal(occluded.result, 'true', 'Each fill sample must start with the input covered.');
      const { data: found } = await page(['observe', '--scope', 'main']);
      const ref = /^\[(\d+)\][^\n]*Mid-covered note[^\n]*scroll down to reveal/m.exec(
        found.treeString,
      )?.[1];
      assert.ok(ref, 'The covered input must be observable with a scroll hint.');
      const value = `Performance sample ${round}`;
      await measure('fill-occluded', round, ['fill', ref, value], async (data) => {
        assert.equal(data.chainedSnapshot?.activeElement?.id, 'mid-note');
        const { data: state } = await page(['eval', "document.getElementById('mid-note').value"]);
        assert.equal(state.result, value);
      });
    }

    for (const scenario of Object.values(benchmark.scenarios)) {
      scenario.sampleCount = scenario.samples.length;
      scenario.durationMs = summarize(scenario.samples.map((sample) => sample.durationMs));
      scenario.stdoutBytes = summarize(scenario.samples.map((sample) => sample.stdoutBytes));
      scenario.resultFileBytes = summarize(
        scenario.samples.map((sample) => sample.resultFileBytes),
      );
    }
  } catch (error) {
    benchmark.failure = error.stdout || error.message;
    failure = error;
  } finally {
    try {
      await request(['task', 'finish', ...taskArgs]);
      const { data: inventory } = await request(['tabs']);
      assert.ok(
        inventory.windows.every(({ tabs }) => tabs.every((tab) => tab.tabId !== tabId)),
        'Finishing the benchmark must close its fixture tab.',
      );
    } catch (error) {
      benchmark.cleanupError = error.stdout || error.message;
      failure ??= error;
    }
  }
  if (failure) throw failure;
  benchmark.status = 'passed';
}
