/**
 * Composition resolver (blueprint section 5.4, key change 2).
 *
 * Turns `--archetype=` / `--archetypes=` / interview answers into a
 * composition: the selected packs, their effective app paths (after any
 * --force-namespace relocation), and the flat skill set to materialize.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPackNames, loadPack } from './pack-loader.js';
import { saveCheckpoint } from './session-state.js';
import { resolveConflicts, skillSources } from './validate-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The flagship pack is the default when no archetype flag is given. */
export const DEFAULT_ARCHETYPE = 'rr8-supabase-cf';

export function parseArchetypeList(flags = {}) {
  const raw = flags.archetypes ?? flags.archetype;
  if (raw === undefined || raw === null || raw === '') return [DEFAULT_ARCHETYPE];
  const names = String(raw)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? names : [DEFAULT_ARCHETYPE];
}

/**
 * @param {{ archetype?: string, archetypes?: string, forceNamespace?: boolean }} flags
 * @param {{ root?: string }} [options]
 * @returns {{
 *   root: string,
 *   forceNamespace: boolean,
 *   warnings: string[],
 *   archetypes: Array<{ name: string, dir: string, manifest: any, effectiveAppPath: string }>,
 *   skills: Array<{ name: string, pack: string, dir: string, as: string }>,
 * }}
 */
export function composeArchetypes(flags = {}, options = {}) {
  const root = options.root ?? ROOT;
  const forceNamespace = Boolean(flags.forceNamespace);
  const names = parseArchetypeList(flags);
  const available = listPackNames(root);

  const unknown = names.filter((name) => !available.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `unknown archetype(s): ${unknown.join(', ')} — available packs: ${available.join(', ')}`,
    );
  }

  const packs = names.map((name) => loadPack(root, name));
  const conflicts = resolveConflicts(packs, { forceNamespace });

  const archetypes = packs.map((pack) => ({
    name: pack.name,
    dir: pack.dir,
    manifest: pack.manifest,
    effectiveAppPath: conflicts.appPathRenames.get(pack.name) ?? pack.manifest.spec.defaultAppPath,
  }));

  const skills = [];
  for (const pack of packs) {
    for (const [name, source] of Object.entries(skillSources(pack))) {
      skills.push({
        name,
        pack: pack.name,
        dir: source.dir,
        as: conflicts.namespacedSkills.has(name) ? `${pack.name}--${name}` : name,
      });
    }
  }

  return {
    root,
    forceNamespace,
    warnings: conflicts.warnings,
    archetypes,
    skills,
  };
}

const LAYER1_MATCHERS = [
  {
    id: 'rr8-supabase-cf',
    patterns: [/\breact\s*router\s*8\b/i, /\breact-router-8\b/i, /\brr8\b/i, /\brr8-supabase-cf\b/i],
    combo: (text) => /\breact\s*router\b/i.test(text) && /\bsupabase\b/i.test(text),
  },
  {
    id: 'nextjs-prisma-pg',
    patterns: [/\bnext\.?js\b/i, /\bnextjs\b/i, /\bnextjs-prisma-pg\b/i],
  },
  {
    id: 'fastapi-pg',
    patterns: [/\bfastapi\b/i, /\bfast\s*api\b/i, /\bfastapi-pg\b/i],
  },
  {
    id: 'go-chi-postgres',
    patterns: [/\bgo-chi\b/i, /\bgolang\b/i, /\bgo\s+chi\b/i, /\bgo-chi-postgres\b/i],
  },
  {
    id: 'expo-react-native',
    patterns: [/\bexpo\b/i, /\breact\s*native\b/i, /\breact-native\b/i, /\bexpo-react-native\b/i],
  },
  {
    id: 'sveltekit-supabase',
    patterns: [/\bsveltekit\b/i, /\bsvelte\s*kit\b/i, /\bsveltekit-supabase\b/i],
  },
];

const LAYER1_CORE_TOKENS = [
  /^react\s*router(\s*8)?$/i,
  /^rr8(-supabase-cf)?$/i,
  /^supabase$/i,
  /^cloudflare(\s*workers)?$/i,
  /^next\.?js$/i,
  /^nextjs(-prisma-pg)?$/i,
  /^prisma$/i,
  /^postgres(ql)?$/i,
  /^fastapi(-pg)?$/i,
  /^python$/i,
  /^go(-chi(-postgres)?)?$/i,
  /^golang$/i,
  /^chi$/i,
  /^expo(-react-native)?$/i,
  /^react[\s-]*native$/i,
  /^svelte(kit)?(-supabase)?$/i,
  /^typescript$/i,
  /^tailwind(\s*css)?$/i,
];

const LAYER2_INFRA_MATCHERS = [
  { id: 'cloudflare-r2', patterns: [/\bcloudflare[\s-]*r2\b/i, /\br2\b/i] },
  { id: 'qstash', patterns: [/\bupstash[\s-]*qstash\b/i, /\bqstash\b/i] },
  { id: 'cloudflare-cron', patterns: [/\bcloudflare[\s-]*cron\b/i, /\bcron\s*triggers?\b/i] },
  { id: 'redis', patterns: [/\bupstash[\s-]*redis\b/i, /\bredis\b/i] },
];

const LAYER3_GATEWAY_MATCHERS = [
  { id: 'dodopayments', patterns: [/\bdodo[\s-]*payments?\b/i, /\bdodopayments\b/i] },
  { id: 'razorpay', patterns: [/\brazorpay\b/i] },
  { id: 'stripe', patterns: [/\bstripe\b/i] },
  { id: 'resend', patterns: [/\bresend\b/i] },
];

const LAYER4_AI_MATCHERS = [
  { id: 'byok-ai', patterns: [/\bbyok[\s-]*ai\b/i, /\bbyok\b/i] },
  { id: 'anthropic', patterns: [/\banthropic\b/i, /\bclaude\b/i] },
  { id: 'openai', patterns: [/\bopenai\b/i, /\bgpt\b/i] },
  { id: 'gemini', patterns: [/\bgemini\b/i, /\bgoogle\s*ai\b/i] },
];

function toServiceSlug(name) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function inferCustomLayer(name) {
  if (/pay|stripe|billing|checkout|mail|sms|webhook/i.test(name)) return 'gateway';
  if (/ai|llm|gpt|model|vector|embed/i.test(name)) return 'ai';
  return 'infrastructure';
}

/**
 * Persists the 4-layer stack manifest into `.workspace-init-state.json` (`context_data.stack_layers`).
 *
 * @param {string} root
 * @param {Record<string, any>} stackManifest
 */
export function persistStackLayers(root, stackManifest) {
  return saveCheckpoint(root, {
    context_data: {
      stack_layers: stackManifest,
    },
  });
}

/**
 * Classifies a mixed stack description into Layer 1 Core Archetype and Layers 2-4 Modular Services.
 *
 * @param {string} stackDescription
 * @param {Array<string | { name: string }>} [availablePacks]
 * @param {{ root?: string, persist?: boolean }} [options]
 */
export function classifyStackInput(stackDescription = '', availablePacks, options = {}) {
  const root = options.root ?? ROOT;
  const packNames = Array.isArray(availablePacks)
    ? availablePacks.map((p) => (typeof p === 'string' ? p : p.name)).filter(Boolean)
    : listPackNames(root);

  const text = String(stackDescription || '').trim();

  // Layer 1: Core Platform Archetype
  let matchedArchetype = null;
  for (const matcher of LAYER1_MATCHERS) {
    const hits = matcher.patterns.some((re) => re.test(text)) || (matcher.combo ? matcher.combo(text) : false);
    if (hits && (packNames.length === 0 || packNames.includes(matcher.id))) {
      matchedArchetype = matcher.id;
      break;
    }
  }
  const coreArchetype =
    matchedArchetype ??
    (packNames.includes(DEFAULT_ARCHETYPE) ? DEFAULT_ARCHETYPE : (packNames[0] ?? DEFAULT_ARCHETYPE));

  // Layers 2-4: Modular Service Add-Ons
  const infrastructure = [];
  const gateways = [];
  const aiProviders = [];
  const customServices = [];

  const collectMatches = (matchers, target, segment) => {
    let matched = false;
    for (const m of matchers) {
      if (m.patterns.some((re) => re.test(segment))) {
        if (!target.includes(m.id)) target.push(m.id);
        matched = true;
      }
    }
    return matched;
  };

  const segments = text
    .split(/[,;\n+&]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const segment of segments) {
    const isL2 = collectMatches(LAYER2_INFRA_MATCHERS, infrastructure, segment);
    const isL3 = collectMatches(LAYER3_GATEWAY_MATCHERS, gateways, segment);
    const isL4 = collectMatches(LAYER4_AI_MATCHERS, aiProviders, segment);
    if (isL2 || isL3 || isL4) continue;

    const isCoreToken = LAYER1_CORE_TOKENS.some((re) => re.test(segment));
    if (isCoreToken) continue;

    const slug = toServiceSlug(segment);
    if (slug && !customServices.some((c) => c.slug === slug)) {
      customServices.push({
        name: segment,
        slug,
        layer: inferCustomLayer(segment),
        custom: true,
      });
    }
  }

  const manifest = {
    coreArchetype,
    infrastructure,
    gateways,
    aiProviders,
    customServices,
  };

  if (options.persist && options.root) {
    persistStackLayers(options.root, manifest);
  }

  return manifest;
}
