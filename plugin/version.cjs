'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');

function readPluginManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  } catch {
    return { name: 'agy-lab', displayName: 'AGY Lab', version: '0.3.0', repository: '' };
  }
}

function parseRepoSlug(raw) {
  if (!raw) return '';
  const url = typeof raw === 'string' ? raw : raw.url || '';
  const match = /github\.com[/:]([^/\s]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#]|$)/i.exec(url);
  if (match) return match[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(url.trim())) return url.trim();
  return '';
}

function parseSemver(version) {
  const clean = String(version || '').trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(clean);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

function getVersionInfo() {
  const manifest = readPluginManifest();
  const repoSlug = parseRepoSlug(process.env.AGY_LAB_REPO || manifest.repository || manifest.homepage);
  return {
    name: manifest.name || 'agy-lab',
    displayName: manifest.displayName || 'AGY Lab',
    version: manifest.version || '0.3.0',
    repoSlug,
    repositoryUrl: repoSlug ? `https://github.com/${repoSlug}` : '',
  };
}

async function checkForUpdates({ repoSlug: explicitSlug, currentVersion: explicitVer, timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const info = getVersionInfo();
  const currentVersion = explicitVer || info.version;
  const repoSlug = parseRepoSlug(explicitSlug) || info.repoSlug;
  const checkedAt = new Date().toISOString();

  if (!repoSlug) {
    return {
      ok: false,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      repoSlug: '',
      checkedAt,
      error: '尚未配置 GitHub 仓库地址。',
    };
  }

  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': `agy-lab-plugin/${currentVersion}`,
  };
  const signal = AbortSignal.timeout(timeoutMs);

  // 1. Prefer GitHub Releases (latest published release)
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repoSlug}/releases/latest`, { headers, signal });
    if (res.ok) {
      const data = await res.json();
      const latestVersion = String(data.tag_name || '').replace(/^v/i, '');
      const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
      return {
        ok: true,
        source: 'release',
        repoSlug,
        currentVersion,
        latestVersion,
        updateAvailable,
        releaseName: data.name || data.tag_name || latestVersion,
        releaseUrl: data.html_url || `https://github.com/${repoSlug}/releases`,
        publishedAt: data.published_at || null,
        releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 1500) : '',
        checkedAt,
      };
    }
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      return { ok: false, repoSlug, currentVersion, latestVersion: null, updateAvailable: false, checkedAt, error: '检查更新超时，请检查网络连接。' };
    }
  }

  // 2. Fallback to plugin.json on main branch
  try {
    const res = await fetchImpl(`https://raw.githubusercontent.com/${repoSlug}/main/plugin.json`, { headers, signal });
    if (res.ok) {
      const remoteManifest = await res.json();
      const latestVersion = String(remoteManifest.version || '').replace(/^v/i, '');
      const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
      return {
        ok: true,
        source: 'main-manifest',
        repoSlug,
        currentVersion,
        latestVersion,
        updateAvailable,
        releaseName: latestVersion ? `v${latestVersion}` : 'main',
        releaseUrl: `https://github.com/${repoSlug}`,
        publishedAt: null,
        releaseNotes: '',
        checkedAt,
      };
    }
    return {
      ok: false,
      repoSlug,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      checkedAt,
      error: `GitHub 仓库暂无 Release 或 plugin.json（HTTP ${res.status}）。`,
    };
  } catch (err) {
    return {
      ok: false,
      repoSlug,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      checkedAt,
      error: `检查更新失败：${err.message}`,
    };
  }
}

module.exports = {
  readPluginManifest,
  parseRepoSlug,
  parseSemver,
  compareSemver,
  getVersionInfo,
  checkForUpdates,
};
