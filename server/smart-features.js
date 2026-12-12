export const smartFeatureKeys = ['context', 'skills', 'followThrough', 'advice'];

export function smartEnabled(config, key) {
  return config?.orchestration?.smartFeatures?.[key] !== false;
}
