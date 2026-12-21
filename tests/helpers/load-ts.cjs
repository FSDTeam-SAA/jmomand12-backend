const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Loads a TypeScript source file with its imports replaced by the given fakes.
// Relative imports that are not listed resolve to {} so unrelated modules never load.
function loadTs(relativePath, dependencies = {}) {
  const filename = path.join(__dirname, '..', '..', relativePath);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const module = { exports: {} };
  const mockedRequire = (id) => {
    if (id in dependencies) return dependencies[id];
    if (!id.startsWith('.')) return require(id);
    return {};
  };
  new Function('require', 'module', 'exports', outputText)(mockedRequire, module, module.exports);
  return module.exports;
}

// Chainable query stub: await-able and tolerant of populate/select/lean/limit.
function query(value) {
  return {
    sort() { return this; },
    select() { return this; },
    populate() { return this; },
    lean() { return this; },
    limit() { return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

// Tiny evaluator for the aggregation-pipeline update expressions used by the
// reservation code ($max, $subtract, $ifNull, $cond, $lte and "$field" refs).
function evalExpr(expr, doc) {
  if (typeof expr === 'string' && expr.startsWith('$')) return doc[expr.slice(1)];
  if (Array.isArray(expr) || expr === null || typeof expr !== 'object') return expr;
  const [op] = Object.keys(expr);
  const args = expr[op];
  const v = (a) => evalExpr(a, doc);
  switch (op) {
    case '$max': return Math.max(...args.map(v));
    case '$subtract': return v(args[0]) - v(args[1]);
    case '$ifNull': return v(args[0]) ?? v(args[1]);
    case '$lte': return v(args[0]) <= v(args[1]);
    case '$gte': return v(args[0]) >= v(args[1]);
    case '$cond': return v(args[0]) ? v(args[1]) : v(args[2]);
    default: throw new Error(`Unsupported expression ${op}`);
  }
}

module.exports = { loadTs, query, evalExpr };
