// Route B glue: binds the shared core to the QuickJS-ng engine process. The engine registers its host
// functions as `__byok_engine`; this glue takes them into the closure and deletes the global before any
// plugin code runs, so the plugin sees ECMAScript and `context` only.
const engine = globalThis.__byok_engine;
delete globalThis.__byok_engine;

// Mirrors NSH's Policy::harden on the realm: no eval, no Function constructors, frozen shared intrinsics.
function hardenRealm() {
  delete globalThis.eval;
  const disabled = function Function() {
    throw new TypeError('the Function constructor is disabled');
  };
  const constructors = [
    Function,
    Object.getPrototypeOf(async function () {}).constructor,
    Object.getPrototypeOf(function* () {}).constructor,
    Object.getPrototypeOf(async function* () {}).constructor,
  ];
  disabled.prototype = Function.prototype;
  for (const constructor of constructors) {
    Object.defineProperty(constructor.prototype, 'constructor', { value: disabled, writable: false, configurable: false });
  }
  Object.defineProperty(globalThis, 'Function', { value: disabled, writable: false, configurable: false });
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    const value = globalThis[name];
    if (typeof value === 'function' && value.prototype) Object.freeze(value.prototype);
    if ((typeof value === 'function' || typeof value === 'object') && value !== null && value !== globalThis) Object.freeze(value);
  }
  for (const constructor of constructors) Object.freeze(constructor.prototype);
}

const core = createRunnerCore({
  global: globalThis,
  engine: engine.info,
  send: engine.send,
  readSnapshot: engine.readSnapshot,
  loadPlugin(text) {
    const loaded = engine.loadPlugin(text);
    return loaded.evaluated.then(() => loaded.namespace);
  },
  harden: hardenRealm,
  callState: engine.callState,
  effectiveLimits: requested => ({ ...requested, memoryBytes: engine.memoryLimit(), memoryAccounting: 'engine-allocator' }),
  exit: engine.exit,
});

return { onLine: core.onLine, onClose: core.onClose };
