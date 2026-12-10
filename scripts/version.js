// 0.1.0 -> 0.1.1: every build names the edit it carries (vite.config stamps the version into web/dist/build.json).
export function bump(version) {
  const [major = 0, minor = 0, patch = 0] = String(version).split('.').map(Number);
  return `${major}.${minor}.${(patch || 0) + 1}`;
}
