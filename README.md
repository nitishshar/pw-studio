# pw-studio

A web UI that lets non-technical users **record browser flows**, **auto-convert them to Cucumber BDD** feature files and step definitions via any LLM, and **run them** — all without touching the terminal.

---

## What's inside

```
pw-studio/
├── backend/           ← Node.js + Fastify server  (pick one)
├── backend-python/    ← Python  + FastAPI  server  (pick one)
└── frontend/
    └── index.html     ← single-page UI (open directly or served by either backend)
```

Two backends are provided — they are **functionally identical**. Pick the one that fits your team's stack. Both share the same data folder format and the same frontend.

---

## Prerequisites

Regardless of which backend you use, the following must be installed on your machine:

| Tool | Why it's needed |
|------|----------------|
| **Node.js 18+** | Runs `npx playwright codegen` (recording) and `npx cucumber-js` (test execution) |
| **Python 3.11+** | Only if using the Python/FastAPI backend |
| An **LLM API key** | Anthropic, OpenAI, or Google — your choice |

---

## Option A — Node.js / Fastify backend

### 1. Install dependencies

```bash
cd pw-studio/backend
npm install
npx playwright install chromium
```

### 2. Create a `.env` file in `backend/`

```env
# Choose your LLM provider: anthropic (default) | openai | google
LLM_PROVIDER=anthropic

# API key for the provider you chose (only one is needed)
ANTHROPIC_API_KEY=sk-ant-...
# OPENAI_API_KEY=sk-...
# GOOGLE_API_KEY=AIza...

# Optional — override the default model
# LLM_MODEL=claude-opus-4-5

# Optional — change the port (default: 3333)
# PORT=3333
```

### 3. Start the server

```bash
# Production
npm start

# Development (auto-restarts on file changes)
npm run dev
```

Open **http://localhost:3333** in your browser.

---

## Option B — Python / FastAPI backend

### 1. Install dependencies

```bash
cd pw-studio/backend-python
pip install -r requirements.txt
npx playwright install chromium   # still needs Node for this
```

### 2. Create a `.env` file in `backend-python/`

```env
# Choose your LLM provider: anthropic (default) | openai | google
LLM_PROVIDER=anthropic

# API key for the provider you chose (only one is needed)
ANTHROPIC_API_KEY=sk-ant-...
# OPENAI_API_KEY=sk-...
# GOOGLE_API_KEY=AIza...

# Optional — override the default model
# LLM_MODEL=claude-opus-4-5

# Optional — change the port (default: 3333)
# PORT=3333
```

### 3. Start the server

```bash
# Production
python main.py

# Development (auto-restarts on file changes)
uvicorn main:app --reload --port 3333
```

Open **http://localhost:3333** in your browser.

> **Bonus:** The FastAPI backend auto-generates interactive API docs at **http://localhost:3333/docs**

---

## LLM providers at a glance

| `LLM_PROVIDER` | Default model | API key env var | Get a key |
|---|---|---|---|
| `anthropic` *(default)* | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` | console.anthropic.com |
| `openai` | `gpt-4.1` | `OPENAI_API_KEY` | platform.openai.com |
| `google` | `gemini-1.5-pro` | `GOOGLE_API_KEY` | aistudio.google.com |

To override the model, add `LLM_MODEL=<model-name>` to your `.env`. Examples:
- `LLM_MODEL=claude-opus-4-5`
- `LLM_MODEL=gpt-4-turbo`
- `LLM_MODEL=gemini-2.0-flash`

---

## How to use pw-studio

### Step 1 — Create a new recording

Click **New recording** in the sidebar and fill in three fields:

| Field | What to enter |
|-------|--------------|
| **Flow name** | A short name for this test, e.g. `User checkout flow` |
| **Application URL** | The URL of the app you want to test, e.g. `http://localhost:4200` |
| **What does this flow test?** | A plain-English description of the behaviour — see the [Context field](#the-context-field-most-important) section below |

Click **Start recording**. A real Chromium browser window will open.

### Step 2 — Record the flow

In the browser window, perform the actions you want to test:
- Click buttons and links
- Fill in form fields
- Navigate between pages

Everything is captured automatically in the background.

### Step 3 — Stop and convert

Come back to pw-studio and click **Stop recording**. The recorded actions are sent to your configured LLM, which generates:
- A **`.feature` file** — Gherkin scenarios described in plain English
- A **`.steps.ts` file** — TypeScript step definitions using the pw-craft library
- A **`shared-steps.ts` file** — reusable steps that can be shared across features

### Step 4 — Review and edit

The generated files appear in three tabs in the main panel. You can:
- Read and edit any file directly in the browser
- Click **Save changes** to persist your edits
- Switch between **Feature file**, **Step definitions**, and **Shared steps** tabs

### Step 5 — Run the tests

Click **Run** on a specific flow, or use **Run tests** in the top bar to run multiple flows. A live log streams the output. When the run finishes, each scenario is marked as **passed**, **failed**, or **pending**.

### Re-convert

If the generated output isn't quite right, click **⟳ Re-convert** on any flow. You can add extra context before re-running and the LLM will regenerate from the original recording.

---

## The context field (most important)

The plain-English description you enter before recording is what tells the LLM **how your app behaves**, not just what you clicked. Always describe:

- What the page or form does
- What happens when elements are interacted with  
  *(e.g. "Selecting 'Residential' collapses the business address fields and shows a personal address form")*
- What validates or gates progress to the next step

**Without context:** the LLM generates steps that assert the state of the clicked element — brittle steps that break when the DOM changes.

**With context:** the LLM generates outcome-based steps that describe user intent and survive DOM changes.

---

## File storage

All data lives in the backend's `data/` folder:

```
backend/data/              (or backend-python/data/)
├── flows.json             ← metadata for all recorded flows
├── features/
│   └── <id>.feature       ← generated Gherkin feature file
├── steps/
│   ├── <id>.steps.ts      ← generated TypeScript step definitions
│   └── <id>.shared.ts     ← shared/reusable step candidates
└── <id>.codegen.ts        ← original Playwright codegen output (kept for re-convert)
```

Both backends use the **same folder structure**, so you can switch between them without losing data.

---

## Integrate with your existing pw-craft setup

Copy the generated files into your test project:

```bash
# Feature files
cp backend/data/features/<id>.feature test/features/

# Step definitions
cp backend/data/steps/<id>.steps.ts test/step-definitions/
cp backend/data/steps/<id>.shared.ts test/step-definitions/shared/
```

Then run as normal with your existing Cucumber config:

```bash
npx cucumber-js --config cucumber.config.cjs
```

---

## Environment variables reference

| Variable | Default | Description |
|---|---|---|
| `LLM_PROVIDER` | `anthropic` | LLM provider to use: `anthropic`, `openai`, or `google` |
| `LLM_MODEL` | *(provider default)* | Override the model for the chosen provider |
| `ANTHROPIC_API_KEY` | — | Required when `LLM_PROVIDER=anthropic` |
| `OPENAI_API_KEY` | — | Required when `LLM_PROVIDER=openai` |
| `GOOGLE_API_KEY` | — | Required when `LLM_PROVIDER=google` |
| `PORT` | `3333` | Port the server listens on |

---

## Troubleshooting

**Browser doesn't open when I click Start recording**
- Make sure Playwright's browsers are installed: `npx playwright install chromium`
- On Windows, ensure Node.js is in your PATH

**"LLM did not return valid JSON" error**
- This occasionally happens with any LLM. Click **⟳ Re-convert** to retry.
- Try adding more context in the description field to guide the LLM.

**Tests fail to run**
- Make sure `ts-node` is available: `npm install -g ts-node` or install it in your project
- Check that `cucumber-js` is resolvable from the pw-studio root directory

**Port 3333 is already in use**
- Add `PORT=3334` (or any free port) to your `.env` file and restart
