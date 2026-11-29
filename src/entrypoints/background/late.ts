/**
 * Late binding for the worker's wiring (#274). The services form cycles (reconciler ↔ safety ↔ dedupe ↔ anchors ↔
 * projects ↔ sources ↔ permissions), so a closure handed to one service often names a service that is built further
 * down. Every such reference reads this registry (`late.safety.isPaused()`) instead of a `const` declared later: a
 * field is assigned once, where its service is built, and reading it earlier throws an error that names it (a bare
 * later `const` would throw a temporal-dead-zone ReferenceError that neither TypeScript nor ESLint reports).
 * `what` names the registry in those errors.
 */
export function lateBound<T extends object>(what: string): T {
  const built = new Map<string | symbol, unknown>();
  return new Proxy({} as T, {
    get(_target, key) {
      if (!built.has(key)) throw new Error(`[tabchef] ${what} "${String(key)}" was read before it was built`);
      return built.get(key);
    },
    set(_target, key, value) {
      if (built.has(key)) throw new Error(`[tabchef] ${what} "${String(key)}" was built twice`);
      built.set(key, value);
      return true;
    },
  });
}
