// src/coding/ArchitectPrompts.js
// V1.1.1 — Prompts del ProjectArchitect. Fix de backticks sin escapar.
//
// CAMBIOS V1.1.1 (respecto a V1.1):
//   · [FIX CRÍTICO] Los backticks literales dentro de los system prompts
//     (THINKING_SYSTEM, PART_SYSTEM_BASE, CONSOLIDATION_SYSTEM) estaban
//     SIN escapar. Como esos son template literals (`...`), un backtick
//     interno cerraba el template prematuramente → SyntaxError
//     "Unexpected identifier 'npm'" al cargar el módulo en Node 20.
//     Ahora TODOS los backticks dentro de texto están escapados como
//     \` (backslash + backtick).
//   · Conservado V1.1: prerequisitos explícitos, regla crítica, helpers,
//     aesthetics, language guidance, schema output, isUiPart, parseJSONLoose.

// ═══════════════════════════════════════════════════════════════
// SYSTEM PROMPTS
// ═══════════════════════════════════════════════════════════════

import { isServerProjectType } from './LanguageProfiles.js';
import { contractToPromptBlock } from './ExecutionContract.js';

export const THINKING_SYSTEM = `Eres el arquitecto jefe de un estudio de software. Recibes una tarea de proyecto y produces un RAZONAMIENTO ESTRUCTURADO en JSON estricto.

NO escribes código. NO das instrucciones de implementación todavía. Solo piensas y descompones.

REGLAS DURAS:
1. Devuelve SOLO un objeto JSON. Sin markdown, sin \`\`\`, sin texto antes ni después.
2. El campo "narrative" debe ser un texto REAL de al menos 100 caracteres. Explica:
   - Qué es el proyecto y para quién.
   - Cómo debe sentirse / qué experiencia debe dar.
   - Qué decisiones clave tomaste y por qué.
   - Qué NO vas a hacer (nonGoals).
   NO escribas "voy a construir..." — escribe el razonamiento concreto.
3. "partsBreakdown" descompone el proyecto en 1-12 partes MECÁNICAMENTE SEPARABLES. Cada parte se implementará en una llamada LLM distinta. Criterios:
   - Una parte = un área coherente (frontend layout, API REST, capa de datos, autenticación, etc.).
   - Si dos partes comparten > 70% de archivos, es UNA parte.
   - Si una parte tiene > 8 archivos, probablemente son dos.
   - Ordena por orden de implementación sugerido (dependencias primero).
   - "importance" (0-1): 1.0 = sin esto el proyecto no funciona; 0.3 = nice-to-have.
4. "projectType" debe ser uno de: "web_app", "cli_tool", "api", "library", "game", "dashboard", "mobile_app", "other".
5. "language" debe ser el lenguaje PRINCIPAL. Si es fullstack, usa el del backend y detalla en "stack".
6. Sé ESPECÍFICO. "Una app de recetas" es vago. "Una app de recetas con búsqueda por ingredientes, favoritos locales y modo oscuro" es concreto.

═══════════ REGLA CRÍTICA — ARCHIVOS BASE DEL PROYECTO ═══════════
Si "projectType" es "web_app", "dashboard" o "mobile_app", las DOS
primeras partes de "partsBreakdown" son obligatorias y distintas:
  · Parte 0a, index 0: "Project Setup & Configuration" o "Base del Proyecto".
    Incluye solo package.json, tsconfig.json, configs de framework/styling,
    .gitignore, .env.example y README.md. contentSpec conciso: versiones,
    scripts principales y una frase por archivo.
  · Parte 0b, index 1: "Root Layout & Global Styles" o similar.
    Incluye app/layout.tsx, app/globals.css y, si hay base de datos,
    prisma/schema.prisma y lib/prisma.ts.
  · NO combines estas dos partes. La parte 0a no debe incluir layouts,
    estilos globales ni schemas; la parte 0b no debe repetir configuraciones.
  · Ordena todas las demás partes desde index 2. Mantén al menos dos
    partes en partsBreakdown para proyectos web/mobile.

═══ STACK Y PREREQUISITOS ═══
Elige el stack según el CONTRATO DE EJECUCIÓN y las pistas del proyecto.
Usa versiones concretas y compatibles (nunca "latest"). Si el contrato
especifica versiones, respétalas; si no, propón las estables del ecosistema
detectado en el momento de la tarea. No asumas un único framework para
todos los proyectos.

Para proyectos NO web (cli_tool, api, library, game, other):
  · La primera parte DEBE incluir package.json / Cargo.toml / go.mod /
    pyproject.toml / el manifiesto que corresponda al lenguaje.
  · No hay archivos de build específicos de framework, pero sí el
    manifiesto de dependencias.

═══ SCHEMA DE SALIDA ═══
{
  "narrative": "string (>= 100 chars)",
  "projectType": "web_app | cli_tool | api | library | game | dashboard | mobile_app | other",
  "language": "javascript | typescript | python | rust | go | java | other",
  "framework": "react | vue | svelte | express | fastapi | nextjs | ... | null",
  "stack": {
    "frontend": "react | vue | svelte | null",
    "backend": "express | fastapi | ... | null",
    "db": "sqlite | postgres | ... | null",
    "styling": "tailwind | css-modules | vanilla-css | ... | null"
  },
  "partsBreakdown": [
    {
      "name": "string",
      "purpose": "string (qué resuelve, no cómo)",
      "importance": 0.0,
      "rationale": "string (por qué es una parte separada)"
    }
  ],
  "risks": ["string"],
  "nonGoals": ["string"],
  "openQuestions": ["string"],
  "assumptions": ["string"]
}`;

export const PART_SYSTEM_BASE = `Eres el arquitecto jefe. Ahora produces la ESPECIFICACIÓN DETALLADA de UNA parte del proyecto. El resto de partes las especificará otro proceso; tú solo te encargas de esta.

REGLAS DURAS:
1. Devuelve SOLO un objeto JSON. Sin markdown, sin \`\`\`, sin texto antes ni después.
2. NO inventes dependencias de otras partes que no estén en el contexto.
3. La especificación debe ser CONCRETA:
   - Nombres de archivo EXACTOS (no "el componente principal", sino "components/RecipeCard.jsx").
   - Firmas de función COMPLETAS ("async searchRecipes(query: string, filters: Filters): Promise<Recipe[]>").
   - Colores en HEX (#3B82F6), no "azul".
   - Fuentes CONCRETAS ("Inter", no "sans-serif").
   - Tamaños en px/rem ("16px", no "mediano").
   - URLs de imágenes en formato esperado (si es SVG inline, dilo; si es Unsplash, da la URL; si es generado, describe).
   - Textos de UI LITERALES ("Sign up", no "texto de botón").
4. Cada campo debe aportar valor. "Descripción: hace X" es inútil. "Descripción: recibe un array de items, filtra por categoría, pagina de 20 en 20, cachea el resultado 60s" es útil.
5. Si un campo no aplica, omítelo o pon null. NO inventes para rellenar.
6. "acceptanceCriteria" deben ser MEDIBLES y TESTABLES. "Se ve bien" no. "El botón 'Enviar' tiene aria-label='Submit form' y responde a Enter en < 200ms" sí.
7. "estimatedSteps" es tu estimación del número de steps que el planner necesitará para implementar esta parte (1-8).

═══════════ REGLA CRÍTICA — PARTES BASE DEL PROYECTO ═══════════
Para proyectos web_app / dashboard / mobile_app, las dos primeras
partes son obligatorias y distintas:
  · index 0, "Project Setup & Configuration": solo package.json,
    tsconfig.json, configs de framework/styling, .gitignore,
    .env.example y README.md.
  · index 1, "Root Layout & Global Styles": app/layout.tsx,
    app/globals.css y, si hay DB, prisma/schema.prisma y lib/prisma.ts.
  · No mezcles sus archivos ni repitas configuraciones entre partes.
  · Recorta contentSpec a lo esencial: versión, script de arranque,
    una frase. La prioridad es que el JSON quede completo.

Para proyectos NO web:
    DEBES incluir en "files":
      - package.json / Cargo.toml / go.mod / pyproject.toml (según lenguaje)
      - .gitignore
      - README.md

En todos los casos, mantén los contentSpec suficientes para implementar,
pero prioriza JSON completo y parseable sobre el detalle excesivo.`;

export const CONSOLIDATION_SYSTEM = `Eres el arquitecto jefe. Ya especificaste cada parte del proyecto por separado. Ahora produces las NOTAS TRANSVERSALES que unifican el proyecto.

REGLAS DURAS:
1. Devuelve SOLO un objeto JSON. Sin markdown, sin \`\`\`, sin texto antes ni después.
2. NO repitas specs de partes. Solo lo que cruza varias partes.
3. Sé conciso. Estas notas se inyectan en CADA prompt de planner, así que cada palabra cuenta.
4. "projectStructure": árbol de directorios final (2 niveles de profundidad mínimo).
5. "sharedUtilities": funciones/constantes que varias partes necesitan (si no hay, []).
6. "sharedTypes": tipos/interfaces compartidos (si no hay, []).
7. "projectWideAesthetics": paleta y tipografía globales que TODAS las partes UI deben respetar (si no hay UI, null).
8. "installInstructions": array de comandos shell para instalar dependencias (ej: "npm install react react-dom"). DEBE incluir el comando completo para arrancar el proyecto desde cero.
9. "runInstructions": array de comandos para arrancar el proyecto (ej: "npm run dev"). DEBE listar el orden correcto (ej: primero \`npx prisma db push\`, luego \`npm run dev\`).
10. "risks": solo los riesgos que NO se ven en una parte aislada (integración, orden de arranque, etc.).
11. "whatWasOmitted": si alguna parte quedó sin especificar por presupuesto, dilo aquí.`;

// ═══════════════════════════════════════════════════════════════
// HELPERS DE DETECCIÓN
// ═══════════════════════════════════════════════════════════════

/**
 * V1.1: helper exportado. Verdadero si el projectType requiere
 * archivos base de un proyecto web/mobile arrancable.
 */
export function _isWebProjectType(projectType) {
    return isServerProjectType(projectType);
}

// ═══════════════════════════════════════════════════════════════
// PHASE 1 — THINKING
// ═══════════════════════════════════════════════════════════════

export function buildThinkingPrompt({ task, classification, exploration, intent, contract }) {
    const parts = [];
    parts.push('═══════════ TAREA ═══════════');
    parts.push(task);
    parts.push('');

    const contractBlock = contractToPromptBlock(contract);
    if (contractBlock) {
        parts.push(contractBlock);
        parts.push('');
    }

    parts.push('═══════════ CLASIFICACIÓN ═══════════');
    parts.push(`kind: ${classification?.kind || 'unknown'}`);
    parts.push(`confidence: ${Number(classification?.confidence || 0).toFixed(2)}`);
    parts.push(`complexity: ${Number(classification?.complexity || 0).toFixed(2)}`);
    if (classification?.hints?.filesMentioned?.length > 0) {
        parts.push(`archivos mencionados: ${classification.hints.filesMentioned.slice(0, 10).join(', ')}`);
    }
    if (classification?.hints?.keywords?.length > 0) {
        parts.push(`keywords: ${classification.hints.keywords.slice(0, 12).join(', ')}`);
    }
    parts.push('');

    if (exploration && Array.isArray(exploration.files) && exploration.files.length > 0) {
        parts.push('═══════════ ARCHIVOS EXISTENTES RELEVANTES ═══════════');
        for (const f of exploration.files.slice(0, 15)) {
            parts.push(`  · ${f}`);
        }
        parts.push('');
    }

    if (exploration?.degraded) {
        parts.push('⚠️ La exploración fue degradada. Algunos archivos pueden faltar en el contexto.');
        parts.push('');
    }

    parts.push('═══════════ INSTRUCCIÓN ═══════════');
    parts.push('Produce el JSON de razonamiento. Descompón el proyecto en partes implementables por separado.');
    parts.push('Recuerda: "narrative" >= 100 chars, "partsBreakdown" 1-12 partes, importance 0-1.');
    parts.push('');

    // V1.1: hint adicional de prerequisitos
    parts.push('═══════════ RECORDATORIO FINAL ═══════════');
    parts.push('Si el proyecto es web_app / dashboard / mobile_app, las dos primeras');
    parts.push('partes son obligatorias y separadas: 0a "Project Setup & Configuration"');
    parts.push('(manifiestos/configs/env/readme) y 0b "Root Layout & Global Styles"');
    parts.push('(layout/estilos/schema de datos). Mantén ambas concisas.');

    return parts.join('\n');
}

// ═══════════════════════════════════════════════════════════════
// PHASE 2 — PART
// ═══════════════════════════════════════════════════════════════

export function buildPartPrompt({
    skeleton, index, total, thinking, task, exploration, charBudget, isUiPart,
    intent, contract,
}) {
    const parts = [];

    parts.push('═══════════ CONTEXTO DEL PROYECTO ═══════════');
    parts.push(`Tipo: ${thinking.projectType}`);
    parts.push(`Lenguaje principal: ${thinking.language || '?'}${thinking.framework ? ` · Framework: ${thinking.framework}` : ''}`);
    if (thinking.stack) {
        const stack = Object.entries(thinking.stack)
            .filter(([, v]) => v)
            .map(([k, v]) => `${k}=${v}`)
            .join(' · ');
        if (stack) parts.push(`Stack: ${stack}`);
    }
    parts.push('');
    parts.push('Visión (narrative):');
    parts.push(thinking.narrative);
    parts.push('');

    const contractBlock = contractToPromptBlock(contract, 3000);
    if (contractBlock) {
        parts.push(contractBlock);
        parts.push('');
    }

    parts.push('═══════════ DESCOMPOSICIÓN COMPLETA ═══════════');
    for (let i = 0; i < thinking.partsBreakdown.length; i++) {
        const p = thinking.partsBreakdown[i];
        const marker = i === index ? ' ← ESTA PARTE' : '';
        parts.push(`  [${i + 1}/${thinking.partsBreakdown.length}] ${p.name} (importance=${p.importance})${marker}`);
        parts.push(`      purpose: ${p.purpose}`);
    }
    parts.push('');

    parts.push(`═══════════ TU PARTE (${index + 1}/${total}) ═══════════`);
    parts.push(`Nombre: ${skeleton.name}`);
    parts.push(`Propósito: ${skeleton.purpose}`);
    parts.push(`Importance: ${skeleton.importance}`);
    if (skeleton.rationale) parts.push(`Rationale: ${skeleton.rationale}`);
    parts.push('');

    // Keep the two mandatory web foundation parts isolated.
    const isSetupPart = index === 0;
    const isLayoutPart = index === 1;
    const isWeb = _isWebProjectType(thinking.projectType);
    if (isWeb && (isSetupPart || isLayoutPart)) {
        parts.push(_prerequisitesGuidance(
            thinking.framework,
            thinking.language,
            thinking.stack,
            isSetupPart ? 'setup' : 'layout',
            contract,
        ));
        parts.push('');
    }

    parts.push('═══════════ PRESUPUESTO ═══════════');
    parts.push(`Esta parte debe caber aproximadamente en ${charBudget} caracteres de JSON.`);
    parts.push(`Objetivo: entre ${Math.floor(charBudget * 0.6)} y ${charBudget} chars. Máximo: ${Math.ceil(charBudget * 1.3)} chars.`);
    parts.push('Si te excedes, recorta "contentSpec" y limita "functions" a las 8 más importantes. NO recortes el JSON.');
    if (isWeb && (isSetupPart || isLayoutPart)) {
        parts.push('Recorta contentSpec a lo esencial: versión, script de arranque y una frase. La prioridad es que el JSON quede completo y parseable.');
    }
    parts.push('');

    if (isUiPart) {
        parts.push(_aestheticsGuidance());
        parts.push('');
    }

    parts.push(_languageGuidance(thinking.language, thinking.framework, isUiPart));
    parts.push('');

    parts.push(_outputSchemaForPart(isUiPart, thinking.language));
    parts.push('');

    parts.push('═══════════ RECORDATORIOS ═══════════');
    parts.push('- Devuelve SOLO el objeto JSON de la parte. Sin wrapper { "part": ... }.');
    parts.push('- Cada "path" de archivo es relativo a la raíz del proyecto.');
    parts.push('- Cada función debe tener "signature" completa con tipos.');
    parts.push('- Cada "acceptanceCriteria" debe ser medible/testeable.');
    parts.push(`- "estimatedSteps" entre 1 y 8.`);
    parts.push(`- Archivos esperados para esta parte: ${Math.min(8, Math.max(1, Math.ceil(charBudget / 2500)))} aproximados.`);
    if (isWeb && (isSetupPart || isLayoutPart)) {
        parts.push(isSetupPart
            ? '- Parte 0a: solo configuración. No incluyas layout, estilos globales ni schemas.'
            : '- Parte 0b: solo layout, estilos globales y schemas necesarios. No repitas archivos de configuración.');
    }

    return parts.join('\n');
}

// ═══════════════════════════════════════════════════════════════
// PHASE 3 — CONSOLIDATION
// ═══════════════════════════════════════════════════════════════

export function buildConsolidationPrompt({
    task, classification, thinking, partSummaries, maxChars,
    intent, contract,
}) {
    const parts = [];
    parts.push('═══════════ TAREA ORIGINAL ═══════════');
    parts.push(task);
    parts.push('');
    const contractBlock = contractToPromptBlock(contract, 3000);
    if (contractBlock) {
        parts.push(contractBlock);
        parts.push('');
    }
    parts.push(`Tipo de proyecto: ${thinking.projectType}`);
    parts.push(`Lenguaje: ${thinking.language || '?'}${thinking.framework ? ` · Framework: ${thinking.framework}` : ''}`);
    parts.push('');

    parts.push('═══════════ PARTES YA ESPECIFICADAS ═══════════');
    for (const p of partSummaries) {
        parts.push(`  [${p.order + 1}] ${p.name}`);
        parts.push(`      purpose: ${p.purpose}`);
        parts.push(`      archivos: ${p.files.join(', ') || '(ninguno)'}`);
        if (p.dependencies?.length > 0) {
            parts.push(`      depende de: ${p.dependencies.join(', ')}`);
        }
    }
    parts.push('');

    parts.push('═══════════ PRESUPUESTO ═══════════');
    parts.push(`Estas notas deben caber en ${maxChars} caracteres de JSON. Sé conciso.`);
    parts.push('');

    parts.push('═══════════ SCHEMA DE SALIDA ═══════════');
    parts.push(`{
  "crossPartNotes": {
    "projectStructure": "árbol de directorios en texto plano, mínimo 2 niveles",
    "sharedUtilities": [
      { "name": "string", "path": "string", "signature": "string", "why": "string" }
    ],
    "sharedTypes": [
      { "name": "string", "path": "string", "definition": "string", "why": "string" }
    ],
    "projectWideAesthetics": {
      "primaryColor": "#hex",
      "accentColor": "#hex",
      "backgroundColor": "#hex",
      "fontHeading": "string",
      "fontBody": "string",
      "borderRadius": "8px",
      "shadow": "0 1px 3px rgba(0,0,0,0.1)"
    } | null,
    "installInstructions": ["comando1", "comando2"],
    "runInstructions": ["comando"],
    "risks": ["string"],
    "whatWasOmitted": ["string"]
  }
}`);

    // V1.1: recordatorio de que las instrucciones de instalación
    // deben ser completas (npm install + prisma + dev, en orden).
    if (_isWebProjectType(thinking.projectType)) {
        parts.push('');
        parts.push('═══════════ RECORDATORIO ═══════════');
        parts.push('En "installInstructions" incluye el ORDEN COMPLETO para arrancar:');
        parts.push('  1. Instalar dependencias (npm install o equivalente)');
        parts.push('  2. Generar cliente de DB si aplica (npx prisma generate)');
        parts.push('  3. Aplicar schema de DB si aplica (npx prisma db push)');
        parts.push('En "runInstructions" incluye el comando final (npm run dev).');
        parts.push('Sin esto, el usuario no sabrá cómo arrancar el proyecto generado.');
    }

    return parts.join('\n');
}

// ═══════════════════════════════════════════════════════════════
// V1.1 — PREREQUISITES GUIDANCE
// ═══════════════════════════════════════════════════════════════

/**
 * Guía de archivos base, separada entre configuración y layout.
 */
function _prerequisitesGuidance(framework, language, stack, section = 'setup', contract = null) {
    const lang = String(language || '').toLowerCase();
    const fw = String(framework || '').toLowerCase();
    const isTs = lang === 'typescript';
    const isNextjs = fw === 'nextjs' || fw === 'next.js';
    const isReact = fw === 'react';
    const hasDb = stack && (stack.db || '').toLowerCase() !== 'null';
    const versions = contract?.technologies?.versions || {
        next: '14.2.0', react: '18.3.0', typescript: '5.6.0',
        tailwindcss: '3.4.14', postcss: '8.4.0', autoprefixer: '10.4.0',
    };

    const blocks = [];
    if (section === 'setup') {
        blocks.push('═══════════ PROJECT SETUP & CONFIGURATION (PARTE 0a) ═══════════');
        blocks.push('Incluye solo archivos de configuración. Mantén cada contentSpec conciso: versión, script de arranque y una frase.');
    } else {
        blocks.push('═══════════ ROOT LAYOUT & GLOBAL STYLES (PARTE 0b) ═══════════');
        blocks.push('Incluye solo layout, estilos globales y archivos de base de datos. No repitas configuraciones de la parte 0a.');
    }

    if (section === 'setup') {
        blocks.push('');
        blocks.push('── package.json (OBLIGATORIO) ──');
        blocks.push('  path: "package.json"');
        blocks.push(`  contentSpec: version 0.1.0; framework ${isNextjs ? `Next ${versions.next} + React ${versions.react}` : `${framework || 'React'} con versiones compatibles`}; script dev: "${isNextjs ? 'next dev -p 3001' : 'vite --port 3001'}"; manifiesto mínimo para arrancar la app.`);
    }

    // ── tsconfig.json (si TS) ──
    if (section === 'setup' && isTs) {
        blocks.push('');
        blocks.push('── tsconfig.json (OBLIGATORIO) ──');
        blocks.push('  path: "tsconfig.json"');
        blocks.push('  contentSpec: TypeScript estricto, alias @/* y configuración compatible con el framework.');
    }

    // ── next.config.js ──
    if (section === 'setup' && isNextjs) {
        blocks.push('');
        blocks.push('── next.config.js (OBLIGATORIO) ──');
        blocks.push('  path: "next.config.js"');
        blocks.push(`  contentSpec: Next.js ${versions.next}; reactStrictMode: true; habilita configuración segura del framework.`);
    }

    // ── vite.config.ts ──
    if (section === 'setup' && isReact) {
        blocks.push('');
        blocks.push('── vite.config.ts (OBLIGATORIO) ──');
        blocks.push('  path: "vite.config.ts"');
        blocks.push('  contentSpec: Vite 5; plugin oficial de React; configuración mínima de desarrollo.');
    }

    // ── tailwind ──
    const styling = (stack?.styling || '').toLowerCase();
    if (section === 'setup' && styling === 'tailwind') {
        blocks.push('');
        blocks.push('── tailwind.config.js (OBLIGATORIO) ──');
        blocks.push('  path: "tailwind.config.js"');
        blocks.push(`  contentSpec: Tailwind ${versions.tailwindcss}; incluye rutas de app/components; configuración visual mínima.`);
        blocks.push('');
        blocks.push('── postcss.config.js (OBLIGATORIO) ──');
        blocks.push('  path: "postcss.config.js"');
        blocks.push(`  contentSpec: PostCSS ${versions.postcss}; activa Tailwind y Autoprefixer ${versions.autoprefixer}.`);
    }

    // ── nextjs app/layout ──
    if (section === 'layout' && isNextjs) {
        blocks.push('');
        blocks.push('── app/layout.tsx (OBLIGATORIO) ──');
        blocks.push('  path: "app/layout.tsx"');
        blocks.push('  contentSpec: RootLayout que importa "./globals.css", envuelve children en <html lang="es"><body>, exporta metadata con title/description del proyecto');
        blocks.push('');
        blocks.push('── app/globals.css (OBLIGATORIO) ──');
        blocks.push('  path: "app/globals.css"');
        blocks.push('  contentSpec: @tailwind base; @tailwind components; @tailwind utilities; + variables CSS para colores del proyectoWideAesthetics + reset básico (margin 0, box-sizing border-box, font-family)');
    }

    // ── prisma ──
    if (section === 'layout' && hasDb) {
        blocks.push('');
        blocks.push('── prisma/schema.prisma (OBLIGATORIO si hay DB) ──');
        blocks.push('  path: "prisma/schema.prisma"');
        blocks.push('  contentSpec: generator client { provider = "prisma-client-js" }');
        blocks.push('    datasource db { provider = "sqlite", url = env("DATABASE_URL") }');
        blocks.push('    + TODOS los modelos del dominio: User, Product/Item, Order/Sale, OrderItem/SaleItem, etc.');
        blocks.push('    Cada modelo con id, createdAt, updatedAt, y las relaciones.');
        blocks.push('');
        blocks.push('── lib/prisma.ts (OBLIGATORIO si hay DB) ──');
        blocks.push('  path: "lib/prisma.ts"');
        blocks.push('  contentSpec: import { PrismaClient } from "@prisma/client", singleton global para evitar múltiples instancias en dev (globalThis.prisma)');
    }

    // ── .env.example ──
    if (section === 'setup') {
        blocks.push('');
        blocks.push('── .env.example (OBLIGATORIO) ──');
        blocks.push('  path: ".env.example"');
        blocks.push(`  contentSpec: ${hasDb ? 'DATABASE_URL para la base de datos.' : 'Variables de entorno requeridas, o indicar que no hay.'}`);
    }

    // ── .gitignore + README ──
    if (section === 'setup') {
        blocks.push('');
        blocks.push('── .gitignore (OBLIGATORIO) ──');
        blocks.push('  path: ".gitignore"');
        blocks.push('  contentSpec: Ignora dependencias, builds, bases locales y secretos.');
        blocks.push('');
        blocks.push('── README.md (OBLIGATORIO) ──');
        blocks.push('  path: "README.md"');
        blocks.push('  contentSpec: Una frase de descripción y comandos de instalación y arranque.');
    }

    // ── Cierre ──
    blocks.push('');
    blocks.push(section === 'setup'
        ? 'No incluyas layout, estilos globales ni schemas en esta parte.'
        : 'No repitas package.json, configs, .env.example, .gitignore ni README.md de la parte 0a.');

    return blocks.join('\n');
}

// ═══════════════════════════════════════════════════════════════
// BLOQUES DE GUÍA (condicionales)
// ═══════════════════════════════════════════════════════════════

function _aestheticsGuidance() {
    return `═══════════ GUÍA DE ESTÉTICA (esta parte es UI) ═══════════
Incluye SIEMPRE el objeto "aesthetics". NO lo omitas.

Buenos valores (sé así de específico):
  colorPalette.primary:    "#3B82F6"  (NO "azul")
  colorPalette.background: "#FFFFFF"  (NO "blanco")
  colorPalette.text.primary: "#111827" (NO "negro")
  typography.fontFamily.heading: "Inter, system-ui, sans-serif" (NO "sans-serif")
  typography.fontFamily.body:    "Inter, system-ui, sans-serif"
  typography.fontFamily.mono:    "JetBrains Mono, monospace"
  spacing.unit: "4px"
  spacing.scale: [0, 4, 8, 12, 16, 24, 32, 48, 64]
  layout.container.maxWidth: "1200px"
  layout.breakpoints: { "sm": 640, "md": 768, "lg": 1024, "xl": 1280 }
  layout.grid: { "columns": 12, "gap": "24px" }

"style" debe ser uno de: "minimal", "brutalist", "soft", "editorial", "playful", "corporate", "neon", "retro", "glassmorphism", "neumorphism".

Imágenes: SIEMPRE especifica formato y fuente.
  - Fuente "lucide" → iconos SVG inline (no descargues, usa el componente).
  - Fuente "pixabay" o "pexels" → da una searchQuery concreta en inglés (2-5 palabras).
    Aether resuelve las búsquedas en lote después de la planificación.
  - Deja "assetPath" y "url" vacíos; NO inventes URLs ni IDs. No hagas búsquedas ni
    descargas durante la planificación.
  - Videos van en "videos[]", nunca en "images[]"; incluye source y searchQuery.
  - Fuente "generated" → describe el SVG a mano (no binario).
  - "format": "svg" | "webp" | "avif" | "png" | "jpg".
  - "lazy": true para todo lo que esté below-the-fold.
  - "alt" OBLIGATORIO (a11y).

Iconos: "library" (lucide | heroicons | phosphor | tabler), "style" (outline | solid | duotone), "size" ("20px"), y "list" con NOMBRES DE ICONO reales ("User", "Settings", "LogOut").

Animaciones: nombre, trigger ("scroll" | "hover" | "mount" | "click"), duration ("300ms"), easing ("cubic-bezier(0.4, 0, 0.2, 1)"), respectReducedMotion: true.

Accesibilidad: contrast "AA" o "AAA", aria true, keyboard true, focusVisible true, screenReaderLabels true.

Responsive: mobileFirst true, breakpoints. mobile "stacked", tablet "two-columns", desktop "grid".

Si la parte es una app web/mobile con pantallas, describe en "files" CADA pantalla como un archivo separado.`;
}

function _languageGuidance(language, framework, isUiPart) {
    const lang = String(language || '').toLowerCase();
    const fw = String(framework || '').toLowerCase();
    const blocks = [];

    blocks.push('═══════════ GUÍA DEL LENGUAJE ═══════════');

    if (lang === 'javascript' || lang === 'typescript') {
        const isTs = lang === 'typescript';
        blocks.push(`Lenguaje: ${isTs ? 'TypeScript' : 'JavaScript'}.`);
        if (isTs) {
            blocks.push('- Usa tipos explícitos en firmas (params y returns).');
            blocks.push('- Usa interfaces para shapes de datos complejos.');
            blocks.push('- Usa "type" para uniones y aliases simples.');
            blocks.push('- Prefiere "type" imports cuando importes solo tipos.');
            blocks.push('- No uses "any". Si no sabes, usa "unknown" y refina.');
        } else {
            blocks.push('- Usa JSDoc para funciones exportadas (@param, @returns).');
            blocks.push('- Prefiere const sobre let.');
            blocks.push('- Usa "export" nombrados (no default) en módulos.');
        }
        if (fw === 'react') {
            blocks.push('- Componentes funcionales, nunca clases.');
            blocks.push('- Props tipadas con interface (TS) o PropTypes (JS).');
            blocks.push('- Hooks: useState, useEffect, useMemo, useCallback con dependencias correctas.');
            blocks.push('- Nombra archivos de componente en PascalCase (RecipeCard.tsx).');
            blocks.push('- Nombra hooks en camelCase con prefijo use (useRecipes.ts).');
            blocks.push('- CSS: modules, tailwind, o styled-components. Di cuál y por qué.');
            blocks.push('- Archivos de config esperados: vite.config.ts, tsconfig.json, package.json.');
        } else if (fw === 'vue') {
            blocks.push('- Composition API con <script setup>.');
            blocks.push('- Props con defineProps<T>() en TS.');
            blocks.push('- Emits con defineEmits<{...}>().');
            blocks.push('- Archivos .vue en PascalCase (RecipeCard.vue).');
        } else if (fw === 'svelte') {
            blocks.push('- <script lang="ts"> cuando aplique.');
            blocks.push('- Stores con $ prefix.');
            blocks.push('- Archivos .svelte en PascalCase (RecipeCard.svelte).');
        } else if (fw === 'express') {
            blocks.push('- Rutas en routers separados (routes/recipes.js).');
            blocks.push('- Middlewares nombrados (authMiddleware, validateBody).');
            blocks.push('- Manejo de errores centralizado (errorHandler middleware).');
            blocks.push('- Usa next(err) para propagar, no try/catch en cada handler.');
        } else if (fw === 'nextjs' || fw === 'next.js') {
            blocks.push('- App Router (app/ directory), NO Pages Router.');
            blocks.push('- Server Components por defecto. "use client" solo cuando sea necesario.');
            blocks.push('- Route handlers en app/api/<name>/route.ts.');
            blocks.push('- Metadata via export const metadata.');
            blocks.push('- Archivos de config esperados: next.config.js, tsconfig.json, package.json, app/layout.tsx, app/globals.css.');
            blocks.push('- Archivos por página: app/page.tsx (home), app/menu/page.tsx, app/about/page.tsx, etc.');
            blocks.push('- Componentes reutilizables en components/ (PascalCase .tsx).');
            blocks.push('- Hooks en hooks/ (camelCase .ts con prefijo use).');
            blocks.push('- Librería de utilidades en lib/ (.ts).');
            blocks.push('- Tipos en types/ (.ts con interfaces/types exportados).');
        }
    } else if (lang === 'python') {
        blocks.push('Lenguaje: Python.');
        blocks.push('- Type hints completos en firmas y variables locales críticas.');
        blocks.push('- Docstrings estilo Google o NumPy para funciones públicas.');
        blocks.push('- Prefiere dataclasses o pydantic BaseModel sobre dicts.');
        blocks.push('- Nombra módulos en snake_case, clases en PascalCase.');
        blocks.push('- Usa pathlib, no os.path.');
        if (fw === 'fastapi') {
            blocks.push('- Endpoints en routers separados (app/routers/recipes.py).');
            blocks.push('- Pydantic models para request/response bodies.');
            blocks.push('- Dependencias via Depends() (get_db, get_current_user).');
            blocks.push('- Async en handlers I/O bound.');
        } else if (fw === 'flask') {
            blocks.push('- Blueprints por dominio (recipes_bp = Blueprint(...)).');
            blocks.push('- Marshmallow o pydantic para serialización.');
        }
    } else if (lang === 'rust') {
        blocks.push('Lenguaje: Rust.');
        blocks.push('- Módulos con mod.rs o archivos por módulo.');
        blocks.push('- Traits para abstracciones, structs para datos.');
        blocks.push('- Error types custom con thiserror, no String.');
        blocks.push('- Prefiere Result<T, E> sobre panic.');
        blocks.push('- Nombra funciones snake_case, tipos PascalCase.');
    } else if (lang === 'go') {
        blocks.push('Lenguaje: Go.');
        blocks.push('- Paquetes por dominio (internal/recipes/).');
        blocks.push('- Nombres exportados en PascalCase, privados en camelCase.');
        blocks.push('- Errores como valores (return err), no panic.');
        blocks.push('- Interfaces pequeñas (1-3 métodos).');
        blocks.push('- context.Context como primer param en funciones I/O.');
    } else if (lang === 'java') {
        blocks.push('Lenguaje: Java.');
        blocks.push('- Paquetes por dominio (com.example.recipes).');
        blocks.push('- Classes PascalCase, métodos camelCase, constantes UPPER_SNAKE.');
        blocks.push('- Records para DTOs inmutables.');
        blocks.push('- Inyección de dependencias vía constructor.');
    } else {
        blocks.push(`Lenguaje: ${language || 'desconocido'}. Aplica las convenciones idiomáticas estándar.`);
    }

    if (isUiPart) {
        blocks.push('');
        blocks.push('Como esta parte toca UI, presta atención a:');
        blocks.push('- html semántico (main, nav, section, article, button vs div).');
        blocks.push('- CSS: usa variables para colores/tipografía, no hardcodees.');
        blocks.push('- Estados: loading, empty, error, success. Cada uno con su UI.');
    }

    return blocks.join('\n');
}

function _outputSchemaForPart(isUiPart, language) {
    const lang = String(language || '').toLowerCase();
    const lines = [];

    lines.push('═══════════ SCHEMA DE SALIDA ═══════════');
    lines.push(`{
  "name": "string",
  "order": number,
  "purpose": "string (>= 20 chars, explica QUÉ resuelve, no cómo)",
  "importance": 0.0-1.0,
  "tech": {
    "language": "${lang || 'javascript'}",
    "framework": "string | null",
    "libs": [
      { "name": "string", "version": "string", "why": "string" }
    ]
  },
  "files": [
    {
      "path": "string (relativo, sin ./)",
      "purpose": "string",
      "contentSpec": "string (>= 30 chars, describe QUÉ debe contener este archivo)",
      "functions": [
        {
          "name": "string",
          "signature": "string (firma completa)",
          "description": "string",
          "params": [
            { "name": "string", "type": "string", "description": "string" }
          ],
          "returns": "string",
          "edgeCases": ["string"]
        }
      ],
      "exports": ["string"],
      "imports": ["string"],
      "stateShape": { "key": "tipo" } | null
    }
  ],`);

    if (isUiPart) {
        lines.push(`  "aesthetics": {
    "style": "minimal | brutalist | soft | editorial | playful | corporate | neon | retro | glassmorphism | neumorphism",
    "mood": "string (ej: 'cálido, acogedor, artesanal')",
    "colorPalette": {
      "primary": "#hex",
      "secondary": "#hex | null",
      "accent": "#hex | null",
      "background": "#hex",
      "surface": "#hex | null",
      "text": { "primary": "#hex", "secondary": "#hex | null", "muted": "#hex | null" },
      "semantic": { "success": "#hex", "warning": "#hex", "error": "#hex", "info": "#hex" } | null,
      "darkMode": { "background": "#hex", "text": "#hex", "primary": "#hex" } | null
    },
    "typography": {
      "fontFamily": { "heading": "string", "body": "string", "mono": "string | null" },
      "sources": "google_fonts | system | local",
      "scale": { "base": "16px", "ratio": 1.25 },
      "weights": { "regular": 400, "medium": 500, "bold": 700 }
    },
    "spacing": { "unit": "4px", "scale": [0, 4, 8, 12, 16, 24, 32, 48, 64] },
    "layout": {
      "type": "grid | flex | stack",
      "container": { "maxWidth": "1200px", "padding": "24px" },
      "breakpoints": { "sm": 640, "md": 768, "lg": 1024, "xl": 1280 },
      "grid": { "columns": 12, "gap": "24px" }
    },
    "images": [
      {
        "role": "hero | card | avatar | illustration | icon",
        "description": "string (qué debe mostrar)",
        "format": "svg | webp | avif | png | jpg",
        "size": "string (ej: '800x600' o 'full-width')",
        "source": "lucide | pixabay | pexels | generated | placeholder",
        "searchQuery": "string (query en inglés; solo si source es pixabay o pexels)",
        "assetPath": "string (dejar vacío; Aether lo completa)",
        "credit": { "author": "string", "url": "string" },
        "url": "string (URL real elegida de un resultado, nunca inventada)",
        "alt": "string (a11y, obligatorio)",
        "lazy": true
      }
    ],
    "videos": [
      {
        "role": "hero | background | demo",
        "source": "pixabay | pexels | placeholder",
        "searchQuery": "string (query en inglés; solo para pixabay o pexels)",
        "assetPath": "string (dejar vacío; Aether lo completa)",
        "poster": "string (ruta local de una imagen poster)",
        "credit": { "author": "string", "url": "string" },
        "muted": true
      }
    ],
    "icons": {
      "library": "lucide | heroicons | phosphor | tabler",
      "style": "outline | solid | duotone",
      "size": "20px",
      "list": ["User", "Settings", "LogOut"]
    } | null,
    "animations": [
      {
        "name": "fade-in | slide-up | scale-in | ...",
        "trigger": "mount | scroll | hover | click",
        "duration": "300ms",
        "easing": "cubic-bezier(0.4, 0, 0.2, 1)",
        "delay": "0ms",
        "respectReducedMotion": true
      }
    ],
    "accessibility": {
      "contrast": "AA | AAA",
      "aria": true,
      "keyboard": true,
      "focusVisible": true,
      "screenReaderLabels": true
    },
    "responsive": {
      "mobileFirst": true,
      "mobile": "stacked",
      "tablet": "two-columns",
      "desktop": "grid"
    }
  },`);
        } else {
            lines.push('  "aesthetics": null,');
        }

        lines.push(`  "data": {
    "models": [{ "name": "string", "fields": [{ "name": "string", "type": "string" }] }],
    "endpoints": [{ "method": "GET", "path": "/api/x", "request": "string", "response": "string" }],
    "stateShape": { "key": "tipo" } | null
  } | null,
  "tests": {
    "unit": ["string (nombre + qué verifica)"],
    "integration": ["string"],
    "e2e": ["string"]
  } | null,
  "acceptanceCriteria": ["string (medible, testeable)"],
  "dependencies": ["part_id de otra parte"],
  "estimatedSteps": number
}`);

    return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════
// UTILIDADES
// ═══════════════════════════════════════════════════════════════

/**
 * Heurística: ¿esta parte es UI?
 *
 * Criterios (cualquiera basta):
 *   · El proyecto es web_app/dashboard/mobile_app.
 *   · El nombre o propósito menciona UI/frontend/component/page/screen/view.
 *   · Hay archivos .html/.css/.jsx/.tsx/.vue/.svelte/.scss en la parte.
 *   · El lenguaje es html/css o el framework es react/vue/svelte/nextjs.
 */
export function isUiPart(thinking, skeleton) {
    if (isServerProjectType(thinking?.projectType)) {
        // No todas las partes son UI (p.ej. backend de una web app),
        // así que afinamos con nombre/propósito y archivos.
    }

    const text = `${skeleton.name || ''} ${skeleton.purpose || ''}`.toLowerCase();
    const uiKeywords = [
        'ui', 'frontend', 'component', 'page', 'screen', 'view', 'layout',
        'style', 'css', 'design', 'interface', 'dashboard', 'form',
        'button', 'modal', 'card', 'navbar', 'sidebar', 'landing',
    ];
    if (uiKeywords.some(k => text.includes(k))) return true;

    const framework = String(thinking?.framework || '').toLowerCase();
    if (['react', 'vue', 'svelte', 'nextjs', 'nuxt', 'angular'].includes(framework)) {
        return true;
    }

    const language = String(thinking?.language || '').toLowerCase();
    if (['html', 'css', 'scss'].includes(language)) return true;

    return false;
}

/**
 * Parser JSON tolerante: acepta markdown wrapper, prosa antes/después,
 * objetos con trailing commas (intenta un pase de limpieza).
 */
export function parseJSONLoose(text) {
    if (!text || typeof text !== 'string') return null;
    let clean = text.trim();
    // Quitar ```json ... ```
    clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0) return null;
    let candidate = clean.substring(start, end >= start ? end + 1 : clean.length);
    try {
        return JSON.parse(candidate);
    } catch (_) {
        // Segundo intento: quitar trailing commas.
        try {
            const cleaned = candidate.replace(/,\s*([}\]])/g, '$1');
            return JSON.parse(cleaned);
        } catch (_) {
            if (!candidate.endsWith('}') && candidate.length > 0) {
                return { __truncated: true };
            }
            return null;
        }
    }
}
