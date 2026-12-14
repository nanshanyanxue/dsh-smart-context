// V0.2 leaves compaction policy entirely with the host. Legacy knobs are
// reported for migration visibility; they never enable the former controller.
const legacy = Object.freeze({ hot: 0.8, protect: 0.85, cold: 0.3,
  minContext: 60000, hard: 0.88, tail: 4, cooldownMs: 60000 });
export const defaults = Object.freeze({ threshold: 12000, policyMode: 'native-only' });
export function validateConfig(input = {}) {
  const threshold = input.threshold ?? defaults.threshold;
  if (!Number.isSafeInteger(threshold) || threshold < 1024)
    throw new TypeError('threshold must be a safe integer of at least 1024');
  if (input.policyMode !== undefined && input.policyMode !== 'native-only')
    throw new TypeError('only native-only policyMode is supported');
  const deprecatedOptions = Object.keys(legacy).filter(key => Object.hasOwn(input, key));
  for (const key of deprecatedOptions) {
    const value = input[key];
    if (['hot', 'protect', 'cold', 'hard'].includes(key)) {
      if (!Number.isFinite(value) || value < 0 || value > 1)
        throw new TypeError(`${key} must be a finite ratio between 0 and 1`);
    } else if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`${key} must be a nonnegative safe integer`);
    }
  }
  return { threshold, policyMode: 'native-only', deprecatedOptions,
    deprecatedNonDefaultOptions: deprecatedOptions.filter(key => input[key] !== legacy[key]) };
}
