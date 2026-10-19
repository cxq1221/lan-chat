const fs = require('node:fs/promises');
const path = require('node:path');
const pkg = require('../package.json');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

module.exports = async function cleanOldArtifacts(buildResult) {
  const outDir = buildResult?.outDir || path.resolve(__dirname, '..', 'dist');
  const template = pkg.build?.artifactName || '';
  const marker = '${version}';
  const markerIndex = template.indexOf(marker);
  if (markerIndex < 1) return [];

  const prefix = template.slice(0, markerIndex);
  const artifactPattern = new RegExp(
    `^${escapeRegExp(prefix)}(.+?)-(?:mac|windows|linux|win)-`
  );
  let names;
  try {
    names = await fs.readdir(outDir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  let removed = 0;
  let freedBytes = 0;
  for (const name of names) {
    const match = name.match(artifactPattern);
    if (!match || match[1] === pkg.version) continue;
    const filePath = path.join(outDir, name);
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) continue;
    await fs.unlink(filePath);
    removed += 1;
    freedBytes += stat.size;
  }

  if (removed > 0) {
    console.log(`已清理 ${removed} 个旧版本构建文件，释放 ${formatSize(freedBytes)}`);
  }
  return [];
};
