'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const Fastify = require('fastify');
const path = require('path');
const fs = require('fs-extra');
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');

// ── LLM provider SDKs ──────────────────────────────────────────────────────
const Anthropic = require('@anthropic-ai/sdk');
const { OpenAI } = require('openai');
const { GoogleGenerativeAI } = require('@google/generative-ai');

// ── Fastify instance ───────────────────────────────────────────────────────
const fastify = Fastify({ logger: false });
const { WebSocketServer } = require('ws');

fastify.register(require('@fastify/cors'), { origin: true });
fastify.register(require('@fastify/static'), {
  root: path.join(__dirname, '../../frontend'),
  wildcard: false,
  decorateReply: true,
});

// ── Data store (flat-file JSON, swap for DB as needed) ─────────────────────
const DATA_DIR = path.join(__dirname, '../data');
const FEATURES_DIR = path.join(DATA_DIR, 'features');
const STEPS_DIR = path.join(DATA_DIR, 'steps');
const META_FILE = path.join(DATA_DIR, 'flows.json');

fs.ensureDirSync(FEATURES_DIR);
fs.ensureDirSync(STEPS_DIR);
if (!fs.existsSync(META_FILE)) fs.writeJsonSync(META_FILE, []);

function loadFlows() { return fs.readJsonSync(META_FILE); }
function saveFlows(flows) { fs.writeJsonSync(META_FILE, flows, { spaces: 2 }); }

// ── Active recording/run state ─────────────────────────────────────────────
let activeRecording = null; // { id, process, flowName, appUrl, appContext }
let activeRun = null;       // { id, process }
const wsClients = new Set();

function broadcast(event, data) {
  const msg = JSON.stringify({ event, data, ts: Date.now() });
  wsClients.forEach(ws => {
    if (ws.readyState === 1) ws.send(msg);
  });
}

// ── WebSocket (raw ws server on Fastify's HTTP server) ────────────────────
// Attached in the listen callback so fastify.server is ready.

// ── LLM abstraction ────────────────────────────────────────────────────────
// Set LLM_PROVIDER to: anthropic | openai | google  (default: anthropic)
// Set LLM_MODEL to override the default model for the chosen provider.
// Set the matching API key env var:
//   ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_API_KEY

async function callLLM(systemPrompt, userMessage) {
  const provider = (process.env.LLM_PROVIDER || 'anthropic').toLowerCase();
  const modelOverride = process.env.LLM_MODEL;

  switch (provider) {
    case 'openai': {
      const model = modelOverride || 'gpt-4.1';
      console.log(`[LLM] Calling OpenAI model: ${model}`);
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      const response = await client.chat.completions.create({
        model,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      });
      const text = response.choices[0].message.content;
      console.log(`[LLM] OpenAI responded (${text.length} chars)`);
      return text;
    }

    case 'google': {
      const model = modelOverride || 'gemini-1.5-pro';
      console.log(`[LLM] Calling Google model: ${model}`);
      const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
      const genModel = genAI.getGenerativeModel({ model, systemInstruction: systemPrompt });
      const result = await genModel.generateContent(userMessage);
      const text = result.response.text();
      console.log(`[LLM] Google responded (${text.length} chars)`);
      return text;
    }

    case 'anthropic':
    default: {
      const model = modelOverride || 'claude-sonnet-4-5';
      console.log(`[LLM] Calling Anthropic model: ${model}`);
      const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
      const response = await client.messages.create({
        model,
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      });
      const text = response.content[0].text;
      console.log(`[LLM] Anthropic responded (${text.length} chars)`);
      return text;
    }
  }
}

const SYSTEM_PROMPT = `You are a senior test automation engineer. Convert Playwright codegen output into clean Cucumber BDD feature files and TypeScript step definitions using the pw-craft library.

pw-craft helpers available on \`this\` in steps (PwCraftWorld):
- this.find   → ElementFinder  (byLabel, byRole, byTestId, byFormControl, byPlaceholder)
- this.action → ActionHelper   (click, fill, check, dragAndDrop, pressKey, hover)
- this.wait   → WaitHelper     (forVisible, forHidden, forAngularReady, forPageReady, forDomStability)
- this.assert → AssertHelper   (elementVisible, urlContains, textContains, elementChecked)
- this.nav    → Navigator      (goto, goBack, assertCurrentUrl, waitForUrl)
- SmartWaitHelper: forPageReady, forActionOutcome, forOneOf, forDomStability, isVisibleNow

CRITICAL RULES:
1. After every navigation: await smart.forPageReady({ timeout: 120_000 })
2. After click that may collapse/expand a section: await smart.forDomStability(3_000) — never assert state of the clicked element itself
3. Locator priority: byRole > byLabel > byTestId > byFormControl > byPlaceholder > byCSS
4. Steps must be reusable — no hardcoded values inside step bodies, use {string}/{int} parameters
5. Scenario names describe user intent ("User completes checkout") not UI actions ("Click submit button")
6. Flag any assertion on a clicked element that may leave the DOM — replace with outcome assertion

OUTPUT FORMAT — return valid JSON only, no markdown fences:
{
  "feature": "full .feature file content as a string",
  "steps": "full TypeScript steps file content as a string",
  "sharedSteps": "steps that should move to shared-steps.ts as a string",
  "summary": "2-3 sentence plain English summary of what was recorded"
}`;

async function convertWithLLM(codegenOutput, flowName, appContext, appUrl) {
  console.log(`[CONVERT] Starting conversion for flow: "${flowName}"`);
  console.log(`[CONVERT] Codegen output size: ${codegenOutput.length} chars`);

  const userMessage = `Convert this Playwright codegen output to pw-craft BDD.

FLOW NAME: ${flowName}
APP URL: ${appUrl}
APPLICATION CONTEXT: ${appContext}

CODEGEN OUTPUT:
\`\`\`typescript
${codegenOutput}
\`\`\``;

  const raw = (await callLLM(SYSTEM_PROMPT, userMessage)).trim();
  console.log(`[CONVERT] Raw LLM response preview: ${raw.substring(0, 120).replace(/\n/g, ' ')}...`);

  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    console.error('[CONVERT] ERROR: LLM did not return valid JSON. Full response:');
    console.error(raw);
    throw new Error('LLM did not return valid JSON');
  }

  const parsed = JSON.parse(jsonMatch[0]);
  console.log(`[CONVERT] Parsed OK — feature: ${parsed.feature?.length ?? 0} chars, steps: ${parsed.steps?.length ?? 0} chars`);
  return parsed;
}

// ── API: List all flows ─────────────────────────────────────────────────────
fastify.get('/api/flows', async () => {
  return loadFlows();
});

// ── API: Get single flow ────────────────────────────────────────────────────
fastify.get('/api/flows/:id', async (request, reply) => {
  const flows = loadFlows();
  const flow = flows.find(f => f.id === request.params.id);
  if (!flow) return reply.code(404).send({ error: 'Not found' });

  const featurePath = path.join(FEATURES_DIR, `${flow.id}.feature`);
  const stepsPath = path.join(STEPS_DIR, `${flow.id}.steps.ts`);
  const sharedPath = path.join(STEPS_DIR, `${flow.id}.shared.ts`);

  return {
    ...flow,
    feature: fs.existsSync(featurePath) ? fs.readFileSync(featurePath, 'utf8') : '',
    steps: fs.existsSync(stepsPath) ? fs.readFileSync(stepsPath, 'utf8') : '',
    sharedSteps: fs.existsSync(sharedPath) ? fs.readFileSync(sharedPath, 'utf8') : '',
  };
});

// ── Shared: process codegen file and convert with LLM ─────────────────────
// Called by both the Stop button and the auto-trigger when the browser closes.
async function processRecording({ id, flowName, appUrl, appContext }) {
  broadcast('recording:processing', { id });

  const codegenFile = path.join(DATA_DIR, `${id}.codegen.ts`);
  console.log(`[CONVERT] Codegen file: ${codegenFile}`);

  // Playwright writes the file on exit — wait a moment to ensure it's flushed
  await new Promise(r => setTimeout(r, 600));

  const codegenOutput = fs.existsSync(codegenFile)
    ? fs.readFileSync(codegenFile, 'utf8')
    : '';

  console.log(`[CONVERT] Codegen size: ${codegenOutput.length} chars`);

  if (!codegenOutput.trim()) {
    console.warn('[CONVERT] Codegen file is empty — no actions were recorded');
    const flows = loadFlows();
    const flow = flows.find(f => f.id === id);
    if (flow) { flow.status = 'empty'; saveFlows(flows); }
    broadcast('recording:error', { id, error: 'No actions were recorded' });
    return;
  }

  try {
    broadcast('recording:converting', { id, message: `Asking ${process.env.LLM_PROVIDER || 'anthropic'} to convert...` });
    const converted = await convertWithLLM(codegenOutput, flowName, appContext || '', appUrl);

    const featurePath = path.join(FEATURES_DIR, `${id}.feature`);
    const stepsPath   = path.join(STEPS_DIR, `${id}.steps.ts`);
    const sharedPath  = path.join(STEPS_DIR, `${id}.shared.ts`);

    fs.writeFileSync(featurePath, converted.feature);
    console.log(`[CONVERT] Wrote: ${featurePath}`);
    fs.writeFileSync(stepsPath, converted.steps);
    console.log(`[CONVERT] Wrote: ${stepsPath}`);
    if (converted.sharedSteps) {
      fs.writeFileSync(sharedPath, converted.sharedSteps);
      console.log(`[CONVERT] Wrote: ${sharedPath}`);
    }

    const flows = loadFlows();
    const flow = flows.find(f => f.id === id);
    if (flow) {
      flow.status = 'ready';
      flow.summary = converted.summary;
      flow.convertedAt = new Date().toISOString();
      saveFlows(flows);
    }

    broadcast('recording:done', { id, summary: converted.summary });
    console.log(`[CONVERT] Done — flow ${id} is ready`);
  } catch (err) {
    console.error('[CONVERT] LLM error:', err.message);
    broadcast('recording:error', { id, error: err.message });
    const flows = loadFlows();
    const flow = flows.find(f => f.id === id);
    if (flow) { flow.status = 'error'; flow.errorMessage = err.message; saveFlows(flows); }
  }
}

// ── API: Start recording ────────────────────────────────────────────────────
fastify.post('/api/recording/start', async (request, reply) => {
  if (activeRecording) {
    return reply.code(409).send({ error: 'A recording is already in progress' });
  }

  const { appUrl = 'http://localhost:4200', flowName, appContext } = request.body;
  if (!flowName) return reply.code(400).send({ error: 'flowName is required' });

  const id = uuidv4();

  broadcast('recording:started', { id, flowName, appUrl });

  const proc = spawn('npx', [
    'playwright', 'codegen',
    '--target', 'playwright-test',
    '--output', path.join(DATA_DIR, `${id}.codegen.ts`),
    appUrl,
  ], { shell: true, env: { ...process.env } });

  proc.stdout.on('data', d => broadcast('recording:output', { chunk: d.toString() }));
  proc.stderr.on('data', d => broadcast('recording:log', { msg: d.toString() }));

  proc.on('close', async () => {
    broadcast('recording:closed', {});
    // Auto-convert when the Playwright browser is closed directly
    // (covers the case where user closes the browser instead of clicking Stop)
    if (activeRecording && activeRecording.id === id) {
      console.log('[RECORD] Browser closed — auto-triggering conversion');
      const rec = activeRecording;
      activeRecording = null;
      await processRecording(rec);
    }
  });

  activeRecording = { id, process: proc, flowName, appUrl, appContext };

  const flows = loadFlows();
  flows.unshift({
    id, flowName, appUrl,
    appContext: appContext || '',
    status: 'recording',
    createdAt: new Date().toISOString(),
    lastRunAt: null, lastRunStatus: null,
    summary: '',
    codegenFile: `${id}.codegen.ts`,
  });
  saveFlows(flows);

  return { id, message: 'Recording started — record your flow, then close the browser or click Stop' };
});

// ── API: Stop recording + convert ──────────────────────────────────────────
fastify.post('/api/recording/stop', async (request, reply) => {
  if (!activeRecording) {
    return reply.code(409).send({ error: 'No active recording' });
  }

  const rec = { ...activeRecording };
  try {
    activeRecording.process.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 800));
    activeRecording = null;

    await processRecording(rec);
    const flows = loadFlows();
    const flow = flows.find(f => f.id === rec.id);
    return flow?.status === 'ready'
      ? { id: rec.id, status: 'ready', summary: flow.summary }
      : { id: rec.id, status: flow?.status || 'error' };
  } catch (err) {
    console.error('[STOP] Unexpected error:', err);
    activeRecording = null;
    broadcast('recording:error', { id: rec.id, error: err.message });
    return reply.code(500).send({ error: err.message });
  }
});

// ── API: Delete flow ───────────────────────────────────────────────────────
fastify.delete('/api/flows/:id', async (request) => {
  const { id } = request.params;
  const flows = loadFlows().filter(f => f.id !== id);
  saveFlows(flows);
  fs.removeSync(path.join(FEATURES_DIR, `${id}.feature`));
  fs.removeSync(path.join(STEPS_DIR, `${id}.steps.ts`));
  fs.removeSync(path.join(STEPS_DIR, `${id}.shared.ts`));
  fs.removeSync(path.join(DATA_DIR, `${id}.codegen.ts`));
  return { ok: true };
});

// ── API: Update flow (edit feature/steps manually) ─────────────────────────
fastify.put('/api/flows/:id', async (request, reply) => {
  const { id } = request.params;
  const { feature, steps, sharedSteps, flowName, appContext } = request.body;

  const flows = loadFlows();
  const flow = flows.find(f => f.id === id);
  if (!flow) return reply.code(404).send({ error: 'Not found' });

  if (flowName) flow.flowName = flowName;
  if (appContext !== undefined) flow.appContext = appContext;
  flow.updatedAt = new Date().toISOString();
  saveFlows(flows);

  if (feature !== undefined) fs.writeFileSync(path.join(FEATURES_DIR, `${id}.feature`), feature);
  if (steps !== undefined) fs.writeFileSync(path.join(STEPS_DIR, `${id}.steps.ts`), steps);
  if (sharedSteps !== undefined) fs.writeFileSync(path.join(STEPS_DIR, `${id}.shared.ts`), sharedSteps);

  return { ok: true };
});

// ── API: Run specific flows or all ─────────────────────────────────────────
fastify.post('/api/run', async (request, reply) => {
  if (activeRun) {
    return reply.code(409).send({ error: 'A run is already in progress' });
  }

  const { flowIds } = request.body;
  const allFlows = loadFlows().filter(f => f.status === 'ready');
  const toRun = flowIds && flowIds.length > 0
    ? allFlows.filter(f => flowIds.includes(f.id))
    : allFlows;

  if (toRun.length === 0) {
    return reply.code(400).send({ error: 'No ready flows to run' });
  }

  const runId = uuidv4();
  broadcast('run:started', { runId, flows: toRun.map(f => ({ id: f.id, flowName: f.flowName })) });

  const featurePaths = toRun.map(f => path.join(FEATURES_DIR, `${f.id}.feature`));
  const stepsPaths = toRun.map(f => path.join(STEPS_DIR, `${f.id}.steps.ts`));
  const jsonReportPath = path.join(DATA_DIR, `run-${runId}.json`);

  const tempConfig = path.join(DATA_DIR, `run-${runId}.cjs`);
  fs.writeFileSync(tempConfig, `
module.exports = {
  requireModule: ['ts-node/register'],
  require: [${stepsPaths.map(p => `'${p.replace(/\\/g, '/')}'`).join(', ')}],
  paths: [${featurePaths.map(p => `'${p.replace(/\\/g, '/')}'`).join(', ')}],
  format: ['progress-bar', 'json:${jsonReportPath.replace(/\\/g, '/')}'],
  publishQuiet: true,
};
`);

  const proc = spawn('npx', ['cucumber-js', '--config', tempConfig], {
    shell: true,
    cwd: path.join(__dirname, '../..'),
    env: { ...process.env, FORCE_COLOR: '0' },
  });

  proc.stdout.on('data', d => broadcast('run:output', { runId, chunk: d.toString() }));
  proc.stderr.on('data', d => broadcast('run:output', { runId, chunk: d.toString() }));

  proc.on('close', (code) => {
    activeRun = null;
    fs.removeSync(tempConfig);

    let results = null;
    if (fs.existsSync(jsonReportPath)) {
      try { results = fs.readJsonSync(jsonReportPath); } catch {}
    }

    const flows = loadFlows();
    const passed = code === 0;
    toRun.forEach(f => {
      const flow = flows.find(fl => fl.id === f.id);
      if (flow) {
        flow.lastRunAt = new Date().toISOString();
        flow.lastRunStatus = passed ? 'passed' : 'failed';
      }
    });
    saveFlows(flows);

    broadcast('run:done', { runId, exitCode: code, passed, results });
  });

  activeRun = { id: runId, process: proc };
  return { runId, message: `Running ${toRun.length} flow(s)` };
});

// ── API: Stop run ──────────────────────────────────────────────────────────
fastify.post('/api/run/stop', async (request, reply) => {
  if (!activeRun) return reply.code(409).send({ error: 'No active run' });
  activeRun.process.kill('SIGTERM');
  activeRun = null;
  broadcast('run:stopped', {});
  return { ok: true };
});

// ── API: Re-convert existing flow ──────────────────────────────────────────
fastify.post('/api/flows/:id/reconvert', async (request, reply) => {
  const flows = loadFlows();
  const flow = flows.find(f => f.id === request.params.id);
  if (!flow) return reply.code(404).send({ error: 'Not found' });

  const codegenFile = path.join(DATA_DIR, flow.codegenFile);
  if (!fs.existsSync(codegenFile)) {
    return reply.code(400).send({ error: 'Original codegen file missing' });
  }

  const codegenOutput = fs.readFileSync(codegenFile, 'utf8');
  const { appContext } = request.body;

  broadcast('recording:converting', { id: flow.id, message: `Reconverting with ${process.env.LLM_PROVIDER || 'anthropic'}...` });

  try {
    const converted = await convertWithLLM(
      codegenOutput,
      flow.flowName,
      appContext || flow.appContext || '',
      flow.appUrl
    );

    fs.writeFileSync(path.join(FEATURES_DIR, `${flow.id}.feature`), converted.feature);
    fs.writeFileSync(path.join(STEPS_DIR, `${flow.id}.steps.ts`), converted.steps);
    if (converted.sharedSteps) {
      fs.writeFileSync(path.join(STEPS_DIR, `${flow.id}.shared.ts`), converted.sharedSteps);
    }

    flow.summary = converted.summary;
    flow.status = 'ready';
    flow.convertedAt = new Date().toISOString();
    saveFlows(flows);

    broadcast('recording:done', { id: flow.id, summary: converted.summary });
    return { ok: true, summary: converted.summary };
  } catch (err) {
    return reply.code(500).send({ error: err.message });
  }
});

// ── SPA fallback (serve index.html for non-API routes) ─────────────────────
fastify.setNotFoundHandler((request, reply) => {
  if (!request.url.startsWith('/api')) {
    return reply.sendFile('index.html');
  }
  reply.code(404).send({ error: 'Not found' });
});

// ── Start ──────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3333', 10);

fastify.listen({ port: PORT, host: '0.0.0.0' }, (err) => {
  if (err) { console.error(err); process.exit(1); }

  // Attach raw WebSocket server to Fastify's HTTP server
  const wss = new WebSocketServer({ noServer: true });

  fastify.server.on('upgrade', (request, socket, head) => {
    console.log(`[WS] upgrade request received: ${request.url}`);
    if (request.url === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        console.log('[WS] client connected');
        wsClients.add(ws);
        ws.send(JSON.stringify({
          event: 'connected',
          data: {
            recording: activeRecording ? activeRecording.id : null,
            running: activeRun ? activeRun.id : null,
          },
        }));
        ws.on('close', () => { console.log('[WS] client disconnected'); wsClients.delete(ws); });
        ws.on('error', (e) => console.error('[WS] client error:', e.message));
      });
    } else {
      console.warn(`[WS] rejected unknown path: ${request.url}`);
      socket.destroy();
    }
  });

  const provider = process.env.LLM_PROVIDER || 'anthropic';
  const model = process.env.LLM_MODEL || { anthropic: 'claude-sonnet-4-5', openai: 'gpt-4.1', google: 'gemini-1.5-pro' }[provider];
  console.log(`\n  pw-studio backend running on http://localhost:${PORT}`);
  console.log(`  LLM provider : ${provider} (${model})`);
  console.log(`  API key env  : ${{ anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY' }[provider]}\n`);
});
