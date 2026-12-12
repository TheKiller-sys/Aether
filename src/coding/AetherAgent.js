// src/coding/AetherAgent.js
// V1.0 — Cerebro único del pipeline.
// Portado de CognitiveComposer (pattern: propositions/dedupe/score/themeMute)
// Portado de SAL/ThoughtSchema (pattern: RULE_DERIVED)
// Portado de HierarchicalPlanner (pattern: signature dedup)

import fs from 'fs';
import path from 'path';
import { tuning } from '../config/tuning.js';
import { systemCore } from '../core/AgentCore.js';
import { autoFixer } from './AutoFixer.js';
import { parseJSONLoose } from './ArchitectPrompts.js';
import { codingLoop } from './CodingLoop.js';
import { runShellSafe } from './sandbox.js';
import { detectLanguageProfiles } from './LanguageProfiles.js';
import { projectArchitect } from './ProjectArchitect.js';
import { newRunId } from '../core/ids.js';

const HIGH_PERSISTENCE = new Set(['INSTALL_MISMATCH', 'SHELL_NEEDED', 'CONFIG_MISSING', 'RULE_DERIVED']);
const THEME_MUTE_THRESHOLD = 3;
const THEME_MUTE_TTL_MS = 3600000;
const DEDUP_WINDOW_MS = 300000;
const HIGH_PERSISTENCE_DEDUP_MS = 3600000;
const RULE_CONFIDENCE_FLOOR = 0.4;

class AetherAgent {
  constructor() {
    this._themeMuteTracker = new Map();
    this.recentPropositions = [];
    this.failedAttempts = [];
    this._actionsThisMinute = 0;
    this._minuteStartAt = Date.now();
    this._lastThemeCleanupAt = 0;
    this._rulesCache = new Map();
    this._rulesLoaded = new Set();
    this.metrics = {
      runsTotal: 0, runsSuccess: 0, runsFailed: 0, runsPartial: 0,
      fixesAttempted: 0, fixesSucceeded: 0, fixesFailed: 0,
      shellCalls: 0, installCalls: 0, ruleApplications: 0,
      themeMutes: 0, propositionsExtracted: 0, strategyLLMCalls: 0,
    };
    this._initialized = false;
    this._initPromise = null;
  }

  async initialize() {
    this._initialized = true;
    systemCore.logSystem(
      '🧠 AetherAgent V1.0 inicializado · reglas per-project (lazy load) · ' +
      'shell whitelist: npm/npx/pnpm/yarn'
    );
  }

  _ensureInitialized() {
    if (this._initialized) return Promise.resolve();
    if (!this._initPromise) {
      this._initPromise = this.initialize().finally(() => { this._initPromise = null; });
    }
    return this._initPromise;
  }

  async _loadRules(projectRoot) {
    if (!projectRoot || this._rulesLoaded.has(projectRoot)) return;
    this._rulesLoaded.add(projectRoot);

    const rulesPath = path.join(projectRoot, '.aether', 'rules.json');
    const cache = new Map();
    this._rulesCache.set(projectRoot, cache);

    try {
      if (fs.existsSync(rulesPath)) {
        const data = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
        if (Array.isArray(data.rules)) {
          for (const r of data.rules) {
            if (!r.id || !r.action) continue;
            cache.set(r.id, {
              id: r.id,
              condition: r.condition || {},
              action: r.action,
              confidence: r.confidence ?? 0.5,
              samples: r.samples ?? 0,
              lastSuccessAt: r.lastSuccessAt ?? 0,
            });
          }
        }
      }
      if (cache.size > 0) {
        systemCore.logSystem(
          `🧠 AetherAgent: ${cache.size} reglas cargadas para ${path.basename(projectRoot)}`
        );
      }
    } catch (err) {
      systemCore.logSystem(`⚠️ AetherAgent: load rules: ${err.message}`, 'warning');
    }

    if (this._rulesCache.size > 20) {
      const oldest = this._rulesCache.keys().next().value;
      this._rulesCache.delete(oldest);
      this._rulesLoaded.delete(oldest);
    }
  }

  async _saveRules(projectRoot) {
    if (!projectRoot) return;
    const cache = this._rulesCache.get(projectRoot);
    if (!cache) return;

    const rulesPath = path.join(projectRoot, '.aether', 'rules.json');
    try {
      const dir = path.dirname(rulesPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const rules = [...cache.values()]
        .filter(r => r.confidence >= RULE_CONFIDENCE_FLOOR && r.samples >= 1)
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, 100);
      fs.writeFileSync(rulesPath, JSON.stringify({
        version: '1.0',
        savedAt: Date.now(),
        projectRoot,
        rules,
      }, null, 2), 'utf8');
    } catch (err) {
      systemCore.logSystem(`⚠️ AetherAgent: save rules: ${err.message}`, 'warning');
    }
  }

  getRulesFor(projectRoot) {
    return this._rulesCache.get(projectRoot) || new Map();
  }

  // ============================================================
  // ENTRY POINT — reemplaza codingLoop.run() en los 4 sitios
  // ============================================================
  async run(task, options = {}) {
    const runId = options.runId || newRunId();

    let acquired = false;
    try {
      acquired = codingLoop._acquireBusy(runId);
    } catch (e) {
      throw new Error(`no pude adquirir el lock de run: ${e.message}`);
    }
    if (!acquired) {
      return { id: null, resolution: { status: 'busy', message: 'hay otro run en curso' } };
    }
    systemCore.systemState.busy = true;
    systemCore.systemState.currentRunId = runId;

    this.metrics.runsTotal++;

    try {
      await this._ensureInitialized();

      const strategy = Array.isArray(options.proposedFixes) && options.proposedFixes.length > 0
        ? { id: 'direct_proposed', reason: 'chat precalculó los steps', source: 'precomputed' }
        : options._forceStrategy
          ? { id: options._forceStrategy, reason: 'forced', source: 'forced' }
          : { id: 'plan', reason: 'pending', source: 'deferred' };
      systemCore.logSystem(
        `🧠 AetherAgent.run: strategy=${strategy.id} (${strategy.reason}) mode=${options.mode || 'create'}`
      );

      const run = await codingLoop.run(task, {
        ...options,
        runId,
        _aetherAgent: this,
        _strategy: strategy,
        _alreadyBusy: true,
      });

      if (run && run.resolution) {
        const finalStrategy = run._strategy || strategy;
        if (!run.resolution._strategy) {
          run.resolution._strategy = finalStrategy.id;
          run.resolution._strategyReason = finalStrategy.reason;
        }
        if (run.resolution.status === 'success' || run.resolution.status === 'success_with_warnings') {
          this.metrics.runsSuccess++;
        } else if (run.resolution.status === 'partial' || run.resolution.status === 'partial_truncated') {
          this.metrics.runsPartial++;
        } else if (run.resolution.status === 'failed') {
          this.metrics.runsFailed++;
        }
      }
      return run;
    } catch (err) {
      try { codingLoop._releaseBusy(runId); } catch (_) {}
      try {
        systemCore.systemState.busy = false;
        systemCore.systemState.currentRunId = null;
      } catch (_) {}
      throw err;
    }
  }

  // ============================================================
  // STRATEGY — LLM SIEMPRE (con 2 short-circuits pre-LLM)
  // ============================================================
  async _decideStrategyWithLLM(task, options) {
    // Short-circuit 1: proposedFixes del chat → no re-decidir
    if (Array.isArray(options.proposedFixes) && options.proposedFixes.length > 0) {
      return { id: 'direct_proposed', reason: 'chat precalculó los steps', source: 'precomputed' };
    }
    // Short-circuit 2: force explícito (tests / caller)
    if (options._forceStrategy) {
      return { id: options._forceStrategy, reason: 'forced', source: 'forced' };
    }

    this.metrics.strategyLLMCalls++;
    try {
      const { llmBridge } = await import('../conversation/LLMBridge.js');
      const prompt = `You are the strategic brain of a coding agent. Given a task, decide the execution strategy.

Strategies:
- "architect": complex features (>3 files, multiple parts). Decomposes via ProjectArchitect.
- "plan": medium features/bugs. Uses EditPlanner for a step-by-step plan.
- "fix_targeted": concrete diagnosis (file:line errors). Fix directly.
- "investigate": question, not a change.

Task: "${String(task).substring(0, 800)}"
Classification kind: ${options.classification?.kind || 'unknown'}
Classification confidence: ${Number(options.classification?.confidence || 0).toFixed(2)}
Classification complexity: ${Number(options.classification?.complexity || 0).toFixed(2)}
Diagnosis errors: ${(options.diagnosis || []).length}
Mode: ${options.mode || 'create'}

Respond ONLY with JSON: {"strategy": "...", "reason": "..."}`;

      const r = await llmBridge.call({
        role: 'analyst',
        system: 'You are the strategic brain of a coding agent. Output only JSON.',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 400,
        jsonMode: true,
      });
      if (r?.ok && r.text) {
        const parsed = parseJSONLoose(r.text);
        const valid = ['architect', 'plan', 'fix_targeted', 'investigate'];
        if (parsed && typeof parsed === 'object' && valid.includes(parsed.strategy)) {
          return { id: parsed.strategy, reason: parsed.reason || 'llm', source: 'llm' };
        }
      }
    } catch (err) {
      systemCore.logSystem(`⚠️ AetherAgent: strategy LLM falló: ${err.message}`, 'warning');
    }

    return this._fallbackStrategy(options);
  }

  _fallbackStrategy(options) {
    if ((options.diagnosis || []).length > 0) return { id: 'fix_targeted', reason: 'diagnosis disponible (LLM falló)', source: 'fallback' };
    const kind = options.classification?.kind || 'other';
    const complexity = Number(options.classification?.complexity || 0.3);
    if (kind === 'add_feature' && complexity > 0.6) return { id: 'architect', reason: 'feature compleja (LLM falló)', source: 'fallback' };
    if (kind === 'investigate') return { id: 'investigate', reason: 'pregunta (LLM falló)', source: 'fallback' };
    return { id: 'plan', reason: 'default (LLM falló)', source: 'fallback' };
  }

  // ============================================================
  // EXECUTE STRATEGY — CodingLoop llama esto
  // ============================================================
  async executeStrategy(run, task) {
    let strategy = run._strategy;
    const hasPlan = run._hasPlan ||
      (Array.isArray(run.proposedFixes) && run.proposedFixes.length > 0);
    const isShortCircuit = strategy && (
      strategy.source === 'precomputed' || strategy.source === 'forced'
    );

    if (hasPlan) {
      strategy = { id: 'direct_proposed', reason: 'plan precalculado', source: 'precomputed' };
      run._strategy = strategy;
    } else if (!isShortCircuit) {
      const gateArchitect = projectArchitect.shouldRun(run.classification, {
        forceArchitect: run._forceArchitect,
        skipArchitect: run._skipArchitect,
        hasPlan: run._hasPlan,
      });
      strategy = gateArchitect
        ? { id: 'architect', reason: 'gate determinista shouldRun', source: 'forced' }
        : await this._decideStrategyWithLLM(task, {
            classification: run.classification,
            diagnosis: run.diagnosis || [],
            mode: run.mode,
            proposedFixes: run.proposedFixes,
          });
      if (run._skipArchitect && !run._forceArchitect && strategy.id === 'architect') {
        strategy = { id: 'plan', reason: 'architect omitido por el lanzador', source: 'forced' };
      }
      run._strategy = strategy;
      if (run.resolution) run.resolution._strategy = strategy.id;
      try {
        systemCore.logSystem(`🧠 strategy(late)=${strategy.id} (${strategy.reason})`);
      } catch (_) {}
    }

    if (!hasPlan && run._skipArchitect && !run._forceArchitect && strategy?.id === 'architect') {
      strategy = { id: 'plan', reason: 'architect omitido por el lanzador', source: 'forced' };
      run._strategy = strategy;
    }

    switch (strategy?.id) {
      case 'architect':
        return await codingLoop._runWithArchitect(run, task);
      case 'direct_proposed':
      case 'fix_targeted':
      case 'investigate':
      case 'plan':
      default:
        return await codingLoop._runStandardPlan(run, task);
    }
  }

  // ============================================================
  // FIX — loop unificado con propositions
  // ============================================================
  async fix({
    run, projectRoot, initialErrors, projectType, stack, additionalErrors = null,
  }) {
    if (!this._initialized) await this.initialize();
    await this._loadRules(projectRoot);
    this.metrics.fixesAttempted++;

    const collectAdditionalErrors = async () => {
      if (typeof additionalErrors !== 'function') return [];
      try {
        const extra = await additionalErrors();
        return Array.isArray(extra) ? extra : [];
      } catch (error) {
        systemCore.logSystem(
          `AetherAgent: no se pudieron recopilar errores adicionales: ${error.message}`,
          'warning'
        );
        return [];
      }
    };
    const mergeErrors = (...lists) => {
      const merged = [];
      const seen = new Set();
      for (const error of lists.flat()) {
        const key = JSON.stringify([
          error?.file || error?.path || '',
          error?.line || '',
          error?.code || error?.type || '',
          error?.assetUrl || '',
          error?.message || '',
        ]);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(error);
      }
      return merged;
    };

    let errors = Array.isArray(initialErrors) ? initialErrors.slice() : [];
    if (errors.length === 0) errors = await this._collectErrors(projectRoot);
    errors = mergeErrors(errors, await collectAdditionalErrors());
    if (errors.length === 0) {
      this.metrics.fixesSucceeded++;
      return { ok: true, reason: 'no_errors', iterations: 0, remainingErrors: [] };
    }

    if (!run.errorBudget) {
      let baselineGlobal = errors.length;
      try {
        baselineGlobal = await codingLoop._countTscErrors(projectRoot);
      } catch (_) {}
      run.errorBudget = {
        current: { global: baselineGlobal, perFile: new Map() },
        history: [],
      };
    }
    if (!run.repairCycle) {
      run.repairCycle = {
        number: 1,
        attempted: new Set(),
        lastGlobalCount: run.errorBudget.current.global,
        stalledCycles: 0,
        history: [],
      };
    }

    let iterations = 0;
    const maxIterations = tuning('coding.agentMaxIterations', 10);
    const maxPerMinute = tuning('coding.agentMaxActionsPerMinute', 12);
    const maxStalledCycles = tuning('coding.maxStalledCycles', 2);
    const maxEmptyPlanCascade = tuning('coding.maxEmptyPlanCascade', 3);
    let consecutiveEmptyPlans = 0;

    while (errors.length > 0 && iterations < maxIterations) {
      iterations++;
      this._resetMinuteCounterIfNeeded();
      if (this._actionsThisMinute >= maxPerMinute) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }

      // 1. Proposiciones
      const propositions = this._extractPropositions({ errors, run, projectRoot });
      this.metrics.propositionsExtracted += propositions.length;
      if (propositions.length === 0) {
        return {
          ok: false,
          reason: 'no_propositions',
          iterations,
          remainingErrors: errors,
          cycles: run.repairCycle.number,
        };
      }

      // 2. Dedupe (muted themes / recentPropositions)
      const fresh = this._deduplicate(propositions);
      const cycleFresh = fresh.filter(p =>
        !run.repairCycle.attempted.has(p._signature)
      );

      if (cycleFresh.length === 0) {
        const cycle = run.repairCycle;
        const progressed = errors.length < cycle.lastGlobalCount;

        if (progressed) {
          cycle.stalledCycles = 0;
        } else {
          cycle.stalledCycles++;
        }

        if (cycle.stalledCycles >= maxStalledCycles) {
          systemCore.logSystem(
            `🔇 AetherAgent: sin convergencia tras ${cycle.number} ciclos ` +
            `(${errors.length} errores persistentes)`,
            'warning'
          );
          return {
            ok: false,
            reason: 'no_convergence',
            iterations,
            remainingErrors: errors,
            cycles: cycle.number,
            stalledCycles: cycle.stalledCycles,
          };
        }

        cycle.number++;
        cycle.attempted.clear();
        cycle.lastGlobalCount = errors.length;
        systemCore.logSystem(
          `🔄 AetherAgent: ciclo ${cycle.number} · ` +
          `${errors.length} errores restantes · ` +
          `(stalled=${cycle.stalledCycles})`
        );
        continue;
      }

      // 4. Score SOLO entre las fresh de este ciclo
      const winner = this._scorePropositions(cycleFresh, errors)[0];
      run.repairCycle.attempted.add(winner._signature);
      systemCore.logSystem(
        `🧠 AetherAgent iter ${iterations} ciclo ${run.repairCycle.number}: ` +
        `${winner.type} ${winner.subject} (score=${winner._score.toFixed(2)})`
      );

      // 5. Ejecutar
      let result;
      try {
        result = await this._executeProposition(winner, {
          run, projectRoot, projectType, stack,
        });
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      this._actionsThisMinute++;

      this.failedAttempts.push({ proposition: winner, result, at: Date.now() });
      if (this.failedAttempts.length > 200) this.failedAttempts.shift();

      if (result && result.ok === false && Number(result.emptyPlans) > 0) {
        consecutiveEmptyPlans += 1;
      } else {
        consecutiveEmptyPlans = 0;
      }

      if (consecutiveEmptyPlans >= maxEmptyPlanCascade) {
        this.metrics.fixesFailed++;
        systemCore.logSystem(
          `🛑 AetherAgent: ${consecutiveEmptyPlans} proposiciones seguidas sin pasos ` +
          `ejecutables (emptyPlans>0) → aborto cascada para no quemar ` +
          `${errors.length} error(es) restantes`,
          'warning'
        );
        return {
          ok: false,
          reason: 'no_executable_steps_cascade',
          iterations,
          remainingErrors: errors,
          cycles: run.repairCycle?.number || 0,
          consecutiveEmptyPlans,
        };
      }

      // 6. Verificar
      const newErrors = mergeErrors(
        await this._collectErrors(projectRoot),
        await collectAdditionalErrors()
      );
      const delta = this._computeDelta(errors, newErrors);
      run.errorBudget.current.global = newErrors.length;
      run.repairCycle.history.push({
        cycle: run.repairCycle.number,
        file: winner.subject,
        type: winner.type,
        before: errors.length,
        after: newErrors.length,
        delta,
      });

      // 7. Aprender
      if (winner._ruleId) await this._updateRule(winner._ruleId, delta, projectRoot);
      this._recordTheme(this._themeOf(winner), delta);

      // 8. Decidir
      if (delta === 'fixed') {
        await this._considerRuleLearning(winner, delta, projectRoot);
        this.metrics.fixesSucceeded++;
        return {
          ok: true,
          errors: [],
          iterations,
          appliedProposition: winner,
          cycles: run.repairCycle.number,
        };
      }
      if (delta === 'worsened') {
        this.metrics.fixesFailed++;
        return {
          ok: false,
          reason: 'regression',
          iterations,
          remainingErrors: newErrors,
          cycles: run.repairCycle.number,
        };
      }
      errors = newErrors;
    }

    this.metrics.fixesFailed++;
    return {
      ok: false,
      reason: 'max_iterations',
      iterations,
      remainingErrors: errors,
      cycles: run.repairCycle?.number || 0,
    };
  }

  _resetMinuteCounterIfNeeded() {
    const now = Date.now();
    if (now - this._minuteStartAt > 60000) {
      this._minuteStartAt = now;
      this._actionsThisMinute = 0;
    }
  }

  // ============================================================
  // PROPOSITIONS
  // ============================================================
  _extractPropositions({ errors, run, projectRoot }) {
    const props = [];
    const seen = new Set();

    for (const e of errors) {
      if (!e) continue;

      if (this._isInstallError(e)) {
        const pkg = this._packageFromError(e);
        const sig = `install:${pkg || 'unknown'}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'INSTALL_MISMATCH',
            subject: pkg,
            relation: 'necesita_instalar',
            object: this._versionHint(pkg),
            confidence: 0.85,
            _priority: 0.85,
            _signature: sig,
            _error: e,
          });
        }
        continue;
      }

      if (this._isShellRequired(e)) {
        const sig = 'shell:prisma-generate';
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'SHELL_NEEDED',
            subject: 'prisma',
            relation: 'necesita_generar',
            object: 'npx prisma generate',
            command: 'npx prisma generate',
            confidence: 0.9,
            _priority: 0.9,
            _signature: sig,
            _error: e,
          });
        }
        continue;
      }

      if (this._isConfigError(e)) {
        const sig = 'config:tsconfig-paths';
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'CONFIG_MISSING',
            subject: 'tsconfig.json',
            relation: 'falta',
            object: 'paths["@/*"]',
            confidence: 0.8,
            _priority: 0.75,
            _signature: sig,
            _error: e,
          });
        }
        continue;
      }

      if (!e.file && (e.type === 'build' || e.type === 'tsc')) {
        const sig = 'shell:build-diag';
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'SHELL_DIAG',
            subject: 'build',
            relation: 'necesita_diagnóstico',
            object: 'npm run build 2>&1 | head -80',
            command: 'npm run build 2>&1 | head -80',
            confidence: 0.7,
            _priority: 0.6,
            _signature: sig,
            _error: e,
          });
        }
        continue;
      }

      if (e.file) {
        const sig = `code:${e.file}:${e.line || 0}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'CODE_BUG',
            subject: e.file,
            relation: 'tiene_error_en',
            object: String(e.line || '?'),
            confidence: 0.6,
            _priority: 0.5,
            _signature: sig,
            _error: e,
          });
        }
      }
    }

    // RULE_DERIVED
    const projectRules = this.getRulesFor(projectRoot);
    for (const rule of projectRules.values()) {
      if (rule.confidence < 0.7) continue;
      if (!this._matchesRule(rule, errors)) continue;
      const sig = `rule:${rule.id}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      props.push({
        type: 'RULE_DERIVED',
        subject: rule.condition?.type || 'error',
        relation: 'implica',
        object: rule.action?.type || 'action',
        confidence: rule.confidence,
        _priority: rule.confidence,
        _signature: sig,
        _ruleId: rule.id,
        _error: errors[0],
      });
    }

    const mediaRequested = this._looksLikeMediaRequest(run?.task || '');
    const assetMissing = (errors || []).filter(e => e.type === 'asset_missing');
    if (mediaRequested || assetMissing.length > 0) {
      const targetFiles = new Set(assetMissing.map(e => e.file).filter(Boolean));
      if (targetFiles.size > 0) {
        for (const file of targetFiles) {
          const sig = `media:${file}`;
          if (seen.has(sig)) continue;
          seen.add(sig);
          props.push({
            type: 'MEDIA_NEEDED',
            subject: file,
            relation: 'necesita_imagenes_en',
            object: 'assets descargados de Pixabay',
            confidence: 0.75,
            _priority: 0.7,
            _signature: sig,
            _mediaTarget: file,
            _error: assetMissing.find(e => e.file === file) || null,
          });
        }
      } else {
        const sig = 'media:global';
        if (!seen.has(sig)) {
          seen.add(sig);
          props.push({
            type: 'MEDIA_NEEDED',
            subject: projectRoot,
            relation: 'necesita_imagenes',
            object: 'assets descargados de Pixabay',
            confidence: 0.7,
            _priority: 0.65,
            _signature: sig,
            _mediaTarget: null,
            _error: null,
          });
        }
      }
    }

    return props;
  }

  _looksLikeMediaRequest(task) {
    const text = String(task || '');
    return /\b(im[aá]genes?|fotos?|fotograf[ií]as?|picture|photo|image|media|galer[ií]a)\b/i.test(text)
      && /\b(a[ñn]ade|a[ñn]adir|agrega|agregar|pon(?:le)?|poner|coloca|colocar|incluye|incluir|inserta|insertar|usa|usar|descarga|descargar|busca|buscar)\b/i.test(text);
  }

  _isInstallError(e) {
    const msg = `${e.message || ''} ${e.stderr || ''}`;
    return /not exported from|did not initialize|Cannot find module.*node_modules|npm ERR!|ERESOLVE|ETARGET|E404|EJSONPARSE|EACCES.*install/i.test(msg);
  }
  _isShellRequired(e) {
    const msg = `${e.message || ''} ${e.stderr || ''}`;
    return /@prisma\/client.*did not initialize|prisma generate|prisma migrate/i.test(msg);
  }
  _isConfigError(e) {
    return /TS2307/.test(e.code || '') && /['"]@\//.test(String(e.message || ''));
  }
  _packageFromError(e) {
    const msg = `${e.message || ''} ${e.stderr || ''}`;
    let m = msg.match(/not exported from ['"]([^'"]+)['"]/);
    if (m) return m[1];
    m = msg.match(/Cannot find module ['"]([^'"]+)['"]/);
    if (m) return m[1];
    m = msg.match(/['"]([a-z@][a-z0-9._\-\/]+)['"]/i);
    if (m && !m[1].includes('node_modules') && m[1].length < 60) return m[1];
    return null;
  }
  _versionHint(pkg) {
    if (!pkg) return 'latest';
    if (pkg === 'react-hook-form') return '7';
    if (pkg === 'zod') return '3';
    return 'latest';
  }

  // ============================================================
  // DEDUPE + THEME MUTING (portado de CognitiveComposer)
  // ============================================================
  _deduplicate(propositions) {
    const now = Date.now();
    this.recentPropositions = this.recentPropositions.filter(p => {
      const ttl = HIGH_PERSISTENCE.has(p.type) ? HIGH_PERSISTENCE_DEDUP_MS : DEDUP_WINDOW_MS;
      return (now - p._recordedAt) < ttl;
    });
    this._cleanupThemeTracker(now);
    return propositions.filter(p => {
      if (this.recentPropositions.some(r => r._signature === p._signature)) return false;
      if (this._isThemeMuted(p._signature)) return false;
      return true;
    });
  }
  _themeOf(p) { return p._signature || `${p.type}:${p.subject}`; }
  _isThemeMuted(theme) {
    const entry = this._themeMuteTracker.get(theme);
    if (!entry) return false;
    if (Date.now() - entry.firstAt > THEME_MUTE_TTL_MS) {
      this._themeMuteTracker.delete(theme);
      return false;
    }
    return entry.count >= THEME_MUTE_THRESHOLD;
  }
  _recordTheme(theme, delta) {
    if (!theme) return;
    const now = Date.now();
    const entry = this._themeMuteTracker.get(theme) || { count: 0, firstAt: now, lastAt: now };
    const isProgress = delta === 'fixed' || delta === 'improved';
    if (!isProgress) entry.count++;
    entry.lastAt = now;
    if (entry.count >= THEME_MUTE_THRESHOLD && !entry._muted) {
      entry._muted = true;
      this.metrics.themeMutes++;
      systemCore.logSystem(
        `🔇 AetherAgent: tema muteado (${theme}) tras ${entry.count} intentos sin progreso`,
        'warning'
      );
    }
    this._themeMuteTracker.set(theme, entry);
  }
  _cleanupThemeTracker(now) {
    if (now - this._lastThemeCleanupAt < 300000) return;
    this._lastThemeCleanupAt = now;
    for (const [theme, entry] of this._themeMuteTracker) {
      if (now - entry.lastAt > THEME_MUTE_TTL_MS) this._themeMuteTracker.delete(theme);
    }
  }

  // ============================================================
  // SCORE
  // ============================================================
  _scorePropositions(propositions, errors) {
    for (const p of propositions) {
      p._novelty = this._computeNovelty(p);
      p._urgency = this._computeUrgency(p, errors);
      p._score = (p._priority || 0.5) * 0.6 + p._novelty * 0.25 + p._urgency * 0.15;
    }
    return propositions.sort((a, b) => b._score - a._score);
  }
  _computeNovelty(p) {
    const matches = this.recentPropositions.filter(r => r._signature === p._signature);
    if (matches.length === 0) return 1.0;
    const mostRecent = Math.max(...matches.map(m => m._recordedAt));
    const window = HIGH_PERSISTENCE.has(p.type) ? HIGH_PERSISTENCE_DEDUP_MS : DEDUP_WINDOW_MS;
    return Math.max(0, Math.min(1, (Date.now() - mostRecent) / window));
  }
  _computeUrgency(p, errors) {
    let same = 0;
    for (const e of errors) {
      if (p.type === 'INSTALL_MISMATCH' && this._isInstallError(e) && this._packageFromError(e) === p.subject) same++;
      else if (p.type === 'SHELL_NEEDED' && this._isShellRequired(e)) same++;
      else if (p.type === 'CONFIG_MISSING' && this._isConfigError(e)) same++;
      else if (p.type === 'CODE_BUG' && e.file === p.subject) same++;
      else if (p.type === 'MEDIA_NEEDED' && e.type === 'asset_missing' && e.file === p._mediaTarget) same++;
    }
    const ratio = errors.length > 0 ? same / errors.length : 0;
    return Math.min(1, ratio + 0.3);
  }

  // ============================================================
  // EXECUTE
  // ============================================================
  async _executeProposition(p, ctx) {
    switch (p.type) {
      case 'INSTALL_MISMATCH': return await this._solveInstall(p, ctx);
      case 'SHELL_NEEDED':     return await this._solveShell(p, ctx);
      case 'SHELL_DIAG':       return await this._solveShell(p, ctx);
      case 'CONFIG_MISSING':   return await this._solveConfig(p, ctx);
      case 'CODE_BUG':         return await this._solveBuild(p, ctx);
      case 'RULE_DERIVED':     return await this._followRule(p, ctx);
      case 'MEDIA_NEEDED':     return await this._solveMedia(p, ctx);
      default: return { ok: false, error: `unknown type: ${p.type}` };
    }
  }

  async _solveInstall(p, { projectRoot }) {
    if (!p.subject) return { ok: false, error: 'no package' };
    const ver = p.object && p.object !== 'latest' ? `@${p.object}` : '';
    let pm = 'npm';
    let args = `install ${p.subject}${ver}`;
    if (tuning('coding.polyglotEnabled', false) === true) {
      const profiles = detectLanguageProfiles({
        has: (file) => fs.existsSync(path.join(projectRoot, file)),
      });
      if (profiles.primary === 'python') {
        pm = 'python';
        args = `-m pip install ${p.subject}${ver ? `==${p.object}` : ''}`;
      } else if (profiles.primary === 'rust') {
        pm = 'cargo';
        args = `add ${p.subject}${ver}`;
      } else if (profiles.primary === 'go') {
        pm = 'go';
        args = `get ${p.subject}${ver || '@latest'}`;
      } else if (profiles.primary === 'php') {
        pm = 'composer';
        args = `require ${p.subject}${ver}`;
      } else if (profiles.primary === 'ruby') {
        pm = 'bundle';
        args = `add ${p.subject}${ver ? ` --version ${p.object}` : ''}`;
      } else if (profiles.primary === 'java') {
        pm = 'mvn';
        args = `dependency:get -Dartifact=${p.subject}${ver ? `:${p.object}` : ''}`;
      }
    }
    if (pm === 'npm' && fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) {
      pm = 'pnpm'; args = `add ${p.subject}${ver}`;
    } else if (pm === 'npm' && fs.existsSync(path.join(projectRoot, 'yarn.lock'))) {
      pm = 'yarn'; args = `add ${p.subject}${ver}`;
    } else if (pm === 'npm' && (
      fs.existsSync(path.join(projectRoot, 'bun.lockb')) ||
      fs.existsSync(path.join(projectRoot, 'bun.lock'))
    )) {
      pm = 'bun'; args = `add ${p.subject}${ver}`;
    }

    const cmd = `${pm} ${args}`;
    systemCore.logSystem(`🧠 AetherAgent: install → ${cmd}`);
    this.metrics.installCalls++;
    this.metrics.shellCalls++;
    const r = await runShellSafe(cmd, { cwd: projectRoot, timeoutMs: 180000 });
    return { ok: r.ok, command: cmd, stderr: r.stderr, stdout: r.stdout };
  }

  async _solveShell(p, { projectRoot }) {
    if (!p.command) return { ok: false, error: 'no command' };
    systemCore.logSystem(`🧠 AetherAgent: shell → ${p.command}`);
    this.metrics.shellCalls++;
    const r = await runShellSafe(p.command, { cwd: projectRoot, timeoutMs: 120000 });
    return { ok: r.ok, command: p.command, stderr: r.stderr, stdout: r.stdout };
  }

  async _solveConfig(p, { projectRoot, run }) {
    if (p.subject === 'tsconfig.json') return await this._fixTsconfigPaths(projectRoot);
    return await this._delegateToAutoFixer(p, { projectRoot, run });
  }

  async _solveBuild(p, { projectRoot, run }) {
    return await this._delegateToAutoFixer(p, { projectRoot, run });
  }

  async _solveMedia(p, { run, projectRoot }) {
    try {
      const { mediaPlanner } = await import('./MediaPlanner.js');
      const needs = await mediaPlanner.deriveMediaNeeds({
        task: run?.task || '',
        classification: run?.classification,
        max: 4,
      });
      if (needs.length === 0) {
        return { ok: false, error: 'no pude derivar búsquedas de imágenes del contexto' };
      }

      const { mediaAgent } = await import('./MediaAgent.js');
      const destDir = tuning('media.resolver.destDirWeb', 'public/assets/media');
      const result = await mediaAgent.runPlan({
        queries: needs.map(need => need.query),
        kind: 'image',
        destDir,
        limit: Math.min(6, Number(tuning('media.resolver.maxAssetsPerRun', 60)) || 6),
        minWidth: 800,
      });
      const downloaded = result.downloaded || [];
      if (downloaded.length === 0) {
        return { ok: false, error: 'media_agent_no_descargó', stats: result.stats };
      }

      const targetFile = p._mediaTarget || null;
      const { editPlanner } = await import('./EditPlanner.js');
      const plan = await editPlanner.planFromPrompt({
        system: 'Eres un editor de código. Inserta las imágenes ya descargadas en el proyecto usando las rutas exactas provistas. No inventes rutas.',
        user: [
          `Tarea: ${run?.task || 'añadir imágenes'}`,
          targetFile ? `Archivo destino: ${targetFile}` : 'Elige el/los archivo(s) web más apropiados.',
          'Imágenes disponibles (usa estas rutas tal cual):',
          ...downloaded.map(asset =>
            `  · ${asset.query} → ${asset.path} (${asset.publicUrl || asset.path})`
          ),
          'Devuelve steps JSON: write/edit con las rutas exactas de arriba.',
        ].join('\n'),
        label: `autofix:media:${targetFile || 'global'}`,
        mode: 'edit',
      });
      const steps = (plan?.steps || []).filter(step =>
        step.kind === 'write' || step.kind === 'edit'
      );
      if (steps.length === 0) {
        return { ok: false, error: 'planner no generó steps de inserción', downloaded };
      }

      const exec = await codingLoop._executeSteps(run, steps, 0, { isPart: false });
      return {
        ok: exec?.ok !== false,
        downloaded,
        stepsApplied: steps.length,
        error: exec?.error || null,
      };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async _delegateToAutoFixer(p, { projectRoot, run }) {
    if (!p._error) return { ok: false, error: 'no error for AutoFixer' };
    const r = await autoFixer.fix({
      run,
      projectRoot,
      initialErrors: [p._error],
      maxIterations: 4,
      projectType: run.projectType || 'web_app',
      stack: run.stack || {},
      executor: (steps, opts) => codingLoop._executeSteps(run, steps, 0, opts),
      onEvent: (type, data) => systemCore.dispatchEvent(type, data),
    });
    return {
      ok: r.ok,
      iterations: r.iterations,
      reason: r.reason,
      remainingErrors: r.remainingErrors,
      emptyPlans: Number(r.emptyPlans) || 0,
      guardrailEmptyPlans: Number(r.guardrailEmptyPlans) || 0,
      blacklistedFiles: r.blacklistedFiles || [],
    };
  }

  async _followRule(p, { projectRoot, run }) {
    const rule = this.getRulesFor(projectRoot).get(p._ruleId);
    if (!rule || !rule.action) return { ok: false, error: 'rule not found' };
    this.metrics.ruleApplications++;
    return await this._executeProposition({
      type: rule.action.type,
      subject: rule.action.subject,
      relation: rule.action.relation,
      object: rule.action.object,
      command: rule.action.command,
      confidence: rule.confidence,
      _error: p._error,
    }, { projectRoot, run });
  }

  async _fixTsconfigPaths(projectRoot) {
    const p = path.join(projectRoot, 'tsconfig.json');
    try {
      const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const parsed = raw ? JSON.parse(raw) : { compilerOptions: {} };
      if (!parsed.compilerOptions) parsed.compilerOptions = {};
      parsed.compilerOptions.baseUrl = '.';
      if (!parsed.compilerOptions.paths) parsed.compilerOptions.paths = {};
      parsed.compilerOptions.paths['@/*'] = ['./*'];
      fs.writeFileSync(p, JSON.stringify(parsed, null, 2), 'utf8');
      return { ok: true, action: 'tsconfig_paths_added' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // ============================================================
  // LEARNED RULES
  // ============================================================
  _matchesRule(rule, errors) {
    if (!rule.condition) return false;
    if (rule.condition.type && !errors.some(e => {
      if (rule.condition.type === 'INSTALL_MISMATCH') return this._isInstallError(e);
      if (rule.condition.type === 'SHELL_NEEDED') return this._isShellRequired(e);
      if (rule.condition.type === 'CONFIG_MISSING') return this._isConfigError(e);
      return false;
    })) return false;
    return true;
  }

  async _considerRuleLearning(winner, delta, projectRoot) {
    if (delta !== 'fixed') return;
    if (!['INSTALL_MISMATCH', 'SHELL_NEEDED', 'CONFIG_MISSING'].includes(winner.type)) return;
    const ruleId = winner._signature;
    const cache = this.getRulesFor(projectRoot);
    const existing = cache.get(ruleId);
    if (existing) {
      existing.confidence = Math.min(1, existing.confidence + 0.1);
      existing.samples++;
      existing.lastSuccessAt = Date.now();
    } else {
      cache.set(ruleId, {
        id: ruleId,
        condition: { type: winner.type },
        action: { type: winner.type, subject: winner.subject, object: winner.object, command: winner.command },
        confidence: 0.5,
        samples: 1,
        lastSuccessAt: Date.now(),
      });
    }
    await this._saveRules(projectRoot);
  }

  async _updateRule(ruleId, delta, projectRoot) {
    const rule = this.getRulesFor(projectRoot).get(ruleId);
    if (!rule) return;
    if (delta === 'fixed' || delta === 'improved') {
      rule.confidence = Math.min(1, rule.confidence + 0.1);
      rule.samples++;
      rule.lastSuccessAt = Date.now();
    } else if (delta === 'worsened') {
      rule.confidence = Math.max(0, rule.confidence - 0.2);
      rule.samples++;
    }
    await this._saveRules(projectRoot);
  }

  // ============================================================
  // COLLECT + DELTA
  // ============================================================
  async _collectErrors(projectRoot) {
    try {
      return await autoFixer._collectErrors({ projectRoot, level: 'build' });
    } catch (_) { return []; }
  }

  _computeDelta(before, after) {
    if (!after || after.length === 0) return 'fixed';
    if (after.length > before.length) return 'worsened';
    if (after.length < before.length) return 'improved';
    const signature = error => JSON.stringify([
      error?.file || error?.path || '',
      error?.line || '',
      error?.code || error?.type || '',
      error?.assetUrl || '',
      error?.message || '',
    ]);
    const b = new Set(before.map(signature));
    const a = new Set(after.map(signature));
    return [...b].every(s => a.has(s)) ? 'same' : 'changed';
  }

  // ============================================================
  // SNAPSHOT para chat
  // ============================================================
  getMemorySnapshot(projectRoot = null) {
    const cache = projectRoot ? this.getRulesFor(projectRoot) : new Map();
    const topRules = [...cache.values()]
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 5)
      .map(r => ({ id: r.id, confidence: +r.confidence.toFixed(2), samples: r.samples, action: r.action?.type }));
    const mutedThemes = [...this._themeMuteTracker.entries()]
      .filter(([_, e]) => e.count >= THEME_MUTE_THRESHOLD)
      .map(([theme, e]) => ({ theme, count: e.count }));
    const recentFails = this.failedAttempts.slice(-5).map(a => ({
      type: a.proposition?.type, subject: a.proposition?.subject, delta: a.result?.delta,
    }));
    return { learnedRules: topRules, mutedThemes, recentFails, metrics: { ...this.metrics } };
  }

  getState() {
    let totalRules = 0;
    for (const cache of this._rulesCache.values()) totalRules += cache.size;
    return {
      initialized: this._initialized,
      learnedRulesCount: totalRules,
      projectsWithRules: this._rulesCache.size,
      themeMutesActive: [...this._themeMuteTracker.values()].filter(e => e.count >= THEME_MUTE_THRESHOLD).length,
      recentPropositionsCount: this.recentPropositions.length,
      failedAttemptsCount: this.failedAttempts.length,
      metrics: { ...this.metrics },
    };
  }

  reset() {
    this._themeMuteTracker.clear();
    this.recentPropositions = [];
    this.failedAttempts = [];
    this._rulesCache.clear();
    this._rulesLoaded.clear();
    this._actionsThisMinute = 0;
    this._minuteStartAt = Date.now();
    this.metrics = {
      runsTotal: 0, runsSuccess: 0, runsFailed: 0, runsPartial: 0,
      fixesAttempted: 0, fixesSucceeded: 0, fixesFailed: 0,
      shellCalls: 0, installCalls: 0, ruleApplications: 0,
      themeMutes: 0, propositionsExtracted: 0, strategyLLMCalls: 0,
    };
  }
}

export const aetherAgent = new AetherAgent();