#!/usr/bin/env node
// P-0006, F-0012, design/dispatch.md#ready-state
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, need, parseArgs, UsageError } from './lib/args.mjs';
import { git } from './lib/git-plumbing.mjs';
import { loadPlan, parsePlan, planContext, readyPlan, snapshot, validatePlan } from './lib/plan.mjs';
import { hostLoad, resolveOwnerStore } from './lib/registry.mjs';
import { cliClock, integrationTarget, reconcilePlans } from './loop.mjs';
import { measurePlan, renderMeasures } from './lib/plan-measures.mjs';
import { compilePlan } from './lib/plan-compile.mjs';
import { resolvePackageTask } from './lib/task-render.mjs';

function compile(args) {
  need(args, 'records', 'from', 'ruling');
  const fields = ['_', 'records', 'from', 'ruling', 'plan', 'scope', 'phase', 'supersedes', 'base', 'write', 'dry-run', 'json'];
  for (const key of Object.keys(args)) if (!fields.includes(key)) throw new UsageError('unsupported compile option --' + key);
  if (args._.length !== 1 || args.write || args['dry-run'] || args.json) throw new UsageError('unexpected compile argument');
  if ('write' in args && 'dry-run' in args) throw new UsageError('choose --write or --dry-run');
  const state = snapshot(args.records);
  const result = compilePlan(state, args);
  if ('write' in args) {
    const dest = resolve(state.records, result.path), dir = dirname(dest);
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error('plans must be a directory');
    if (state.files.has(result.path) && state.read(result.path) !== result.text)
      throw new Error('refusing to replace committed ' + result.path);
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (!existing) writeFileSync(dest, result.text, { flag: 'wx' });
    else if (!existing.isFile() || readFileSync(dest, 'utf8') !== result.text)
      throw new Error('refusing to replace modified ' + result.path);
  }
  process.stdout.write('json' in args ? JSON.stringify(result, null, 2) + '\n' : result.text);
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv), [operation, file] = args._;
  if (operation === 'compile') return compile(args);
  if (!['validate', 'ready', 'measure', 'render-task'].includes(operation)) throw new UsageError('plan.mjs compile --records R --from ID --ruling ID [--write] | render-task --records R --plan PL-NNNN --package id | validate <file> [--records R] | ready|measure --records R --plan PL-NNNN [--json]');
  if (operation === 'validate') {
    if (!file) throw new UsageError('validate needs a plan file');
    const records = args.records ?? git(dirname(resolve(file)), 'rev-parse', '--show-toplevel');
    const state = snapshot(records);
    const errors = validatePlan(parsePlan(readFileSync(file, 'utf8')), state);
    if (errors.length) { console.error(errors.join('\n')); return 1; }
    console.log(`Valid plan (${state.revision})`);
    return 0;
  }
  const clock = cliClock(args);
  need(args, 'records', 'plan');
  const state = snapshot(args.records), plan = loadPlan(state, args.plan);
  if (operation === 'render-task') {
    need(args, 'package');
    const pkg = plan.packages.find(p => p.id === args.package);
    if (!pkg) throw new UsageError(`unknown package ${args.package} in ${plan.id}`);
    const cfg = Object.hasOwn(plan, 'source-handoff') ? null : planContext(state, plan, { live: false }).cfg;
    process.stdout.write(resolvePackageTask({ state, plan, pkg, cfg }).task);
    return 0;
  }
  let result;
  if (operation === 'ready') {
    const context = planContext(state, plan);
    let base, unread = null;
    try { base = integrationTarget(context.cfg); } catch (error) { unread = `The integration SHA cannot be read (${error.message}): a judge package's command names no --base.`; }
    const host = hostLoad({ cfg: context.cfg, store: resolveOwnerStore() });
    const current = reconcilePlans(state.records, state.revision, plan.phase, { host, base, now: clock.now }).plans.find(p => p.plan.id === plan.id);
    if (current?.problem) throw new Error(current.problem);
    result = current?.result ?? readyPlan(state, plan, { context, host, base, now: clock.now });
    if (unread) result.unknowns.push(unread);
  } else result = measurePlan(state, plan, clock);
  if ('json' in args) console.log(JSON.stringify(result, null, 2));
  else if (operation === 'measure') console.log(renderMeasures(result));
  else console.log([`Plan ${plan.id} · records ${state.revision}`,
    ...result.packages.map(p => `${p.id}: ${p.status}${p.command ? `\n  ${p.command}` : ''}${p.holds.length ? '\n  ' + p.holds.map(h => `${h.kind}: ${h.target}; release: ${h.release}${h.computed === false ? ` (${p.unchecked.review})` : ''}`).join('\n  ') : ''}`),
    ...result.unknowns].join('\n'));
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) cli(() => main());
