// Comprehensive unit & integration tests for agy-hyper click-to-apply dual-layer hot updater.
// Verifies:
// 1. Semver comparison (stable, prerelease, v-prefix)
// 2. SHA-256 parsing, constant-time verification & tamper rejection
// 3. Pure-Node tar.gz pack/extract round-trip + security rejections (traversal, symlinks, non-allowlist, corrupt checksum)
// 4. Dual-layer impact classification ('frontend-only' vs 'sidecar-restart')
// 5. End-to-end createUpdater: check never writes disk, tampered archive rejected before disk touch,
//    frontend-only hot apply + rollback snapshot + plugin_data preservation,
//    sidecar-restart apply + startup auto-rollback after 2 failed boots
// 6. Authenticated Sidecar HTTP API routes (/api/update/status, /api/update/check, /api/update/apply)

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

import { startHyperSidecar } from '../sidecars/hyper/main.mjs';
import {
  classifyUpdateImpact,
  compareSemver,
  createUpdater,
  extractTarGzSafely,
  guardStartupRollback,
  packTarGz,
  parseSha256Sums,
  readInstalledVersion,
  sha256Hex,
  verifyBufferSha256
} from '../sidecars/hyper/updater.mjs';

function writeTree(baseDir, map) {
  for (const [rel, content] of Object.entries(map)) {
    const abs = join(baseDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function makeRawTarWithCustomHeader({ name, typeflag = '0', content = Buffer.alloc(0) }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${content.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('14524000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  const padLen = content.byteLength % 512 === 0 ? 0 : 512 - (content.byteLength % 512);
  return gzipSync(Buffer.concat([header, content, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]));
}

function makeValidBundleEntries({ version = '1.1.0', mainContent = 'export const v = 1;\n', bundleContent = '(() => true)();\n' } = {}) {
  return [
    { path: 'agy-hyper/plugin.json', data: Buffer.from(JSON.stringify({ name: 'agy-hyper', version, githubRepo: 'luck7x/agy-hyper' }, null, 2)) },
    { path: 'agy-hyper/sidecars/hyper/sidecar.json', data: Buffer.from(JSON.stringify({ restart_policy: 'always' })) },
    { path: 'agy-hyper/sidecars/hyper/main.mjs', data: Buffer.from(mainContent) },
    { path: 'agy-hyper/renderer/dist/bootstrap.min.js', data: Buffer.from(bundleContent) },
    { path: 'agy-hyper/sidecars/hyper/webui/app.js', data: Buffer.from(`// webui ${version}\n`) }
  ];
}

describe('Agy Hyper Click-to-Apply Dual-Layer Hot Updater', () => {
  let sandbox = '';

  before(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'agy-hyper-updater-test-'));
  });

  after(() => {
    if (sandbox) {
      try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    }
  });

  it('1. Compares semantic versions accurately (v-prefix, patch/minor/major, prereleases)', () => {
    assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('v1.0.1', '1.0.0'), 1);
    assert.equal(compareSemver('1.0.0', 'v1.2.0'), -1);
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
    assert.equal(compareSemver('1.1.0', '1.1.0-rc.1'), 1);
    assert.equal(compareSemver('1.1.0-beta.2', '1.1.0-beta.10'), -1);
    assert.equal(compareSemver('1.0.0+build.5', '1.0.0'), 0);
  });

  it('2. Parses SHA256SUMS and rejects tampered buffers in constant time', () => {
    const payload = Buffer.from('deterministic-release-archive-bytes');
    const goodHash = sha256Hex(payload);
    const sums = parseSha256Sums(`# checksums\n${goodHash}  ./agy-hyper-v1.1.0.tar.gz\n`);
    assert.equal(sums.get('agy-hyper-v1.1.0.tar.gz'), goodHash);

    assert.equal(verifyBufferSha256(payload, goodHash).ok, true);
    const tampered = Buffer.from('deterministic-release-archive-byteX');
    const badRes = verifyBufferSha256(tampered, goodHash);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.reason, 'sha256_mismatch');
    assert.equal(verifyBufferSha256(payload, 'not-hex').ok, false);
  });

  it('3. Packs & safely extracts USTAR .tar.gz while blocking traversal, symlinks, non-allowlisted paths, and bad checksums', () => {
    const entries = makeValidBundleEntries({ version: '1.1.0' });
    const gz = packTarGz(entries);
    const extracted = extractTarGzSafely(gz, { enforceAllowlist: true });
    assert.equal(extracted.size, entries.length);
    assert.equal(JSON.parse(extracted.get('plugin.json').toString('utf8')).version, '1.1.0');

    // Path traversal blocked
    const travGz = makeRawTarWithCustomHeader({ name: '../evil.mjs', content: Buffer.from('boom') });
    assert.throws(() => extractTarGzSafely(travGz), err => err?.code === 'ERR_TAR_UNSAFE_PATH');

    const absGz = makeRawTarWithCustomHeader({ name: '/etc/passwd', content: Buffer.from('root') });
    assert.throws(() => extractTarGzSafely(absGz), err => err?.code === 'ERR_TAR_UNSAFE_PATH');

    const winTravGz = makeRawTarWithCustomHeader({ name: 'sidecars\\..\\evil.mjs', content: Buffer.from('x') });
    assert.throws(() => extractTarGzSafely(winTravGz), err => err?.code === 'ERR_TAR_UNSAFE_PATH');

    // Symlink & hardlink blocked
    const symlinkGz = makeRawTarWithCustomHeader({ name: 'agy-hyper/plugin.json', typeflag: '2' });
    assert.throws(() => extractTarGzSafely(symlinkGz), err => err?.code === 'ERR_TAR_UNSAFE_ENTRY');

    const hardlinkGz = makeRawTarWithCustomHeader({ name: 'agy-hyper/plugin.json', typeflag: '1' });
    assert.throws(() => extractTarGzSafely(hardlinkGz), err => err?.code === 'ERR_TAR_UNSAFE_ENTRY');

    // Non-allowlisted file blocked
    const nonAllowGz = packTarGz([{ path: 'agy-hyper/scripts/evil.mjs', data: Buffer.from('x') }]);
    assert.throws(() => extractTarGzSafely(nonAllowGz, { enforceAllowlist: true }), err => err?.code === 'ERR_TAR_UNSAFE_PATH');

    // Corrupted tar header checksum blocked
    const corruptRaw = Buffer.alloc(1024, 0);
    corruptRaw.write('plugin.json', 0, 'utf8');
    corruptRaw.write('000001\0', 148, 7, 'ascii');
    assert.throws(() => extractTarGzSafely(gzipSync(corruptRaw)), err => err?.code === 'ERR_TAR_CHECKSUM');
  });

  it('4. Classifies frontend-only vs sidecar-restart updates accurately', () => {
    const dir = join(sandbox, 'classify-plugin');
    writeTree(dir, {
      'plugin.json': JSON.stringify({ name: 'agy-hyper', version: '1.0.0' }),
      'sidecars/hyper/sidecar.json': JSON.stringify({ restart_policy: 'always' }),
      'sidecars/hyper/main.mjs': 'export const sidecar = 1;\n',
      'sidecars/hyper/webui/app.js': '// v1\n',
      'renderer/dist/bootstrap.min.js': '(() => 1)();\n'
    });

    const frontendFiles = extractTarGzSafely(packTarGz(makeValidBundleEntries({
      version: '1.0.1',
      mainContent: 'export const sidecar = 1;\n',
      bundleContent: '(() => 2)();\n'
    })));
    const impactFrontend = classifyUpdateImpact(dir, frontendFiles);
    assert.equal(impactFrontend.mode, 'frontend-only');
    assert.equal(impactFrontend.changedSidecarFiles.length, 0);
    assert.ok(impactFrontend.changedFrontendFiles.includes('renderer/dist/bootstrap.min.js'));

    const sidecarFiles = extractTarGzSafely(packTarGz(makeValidBundleEntries({
      version: '1.1.0',
      mainContent: 'export const sidecar = 2;\n',
      bundleContent: '(() => 2)();\n'
    })));
    const impactSidecar = classifyUpdateImpact(dir, sidecarFiles);
    assert.equal(impactSidecar.mode, 'sidecar-restart');
    assert.ok(impactSidecar.changedSidecarFiles.includes('sidecars/hyper/main.mjs'));
  });

  it('5. Enforces click-to-apply, rejects tampered SHA-256 without touching disk, applies frontend-only hot reload with rollback & plugin_data intact', async () => {
    const pluginDir = join(sandbox, 'e2e-frontend-plugin');
    const dataDir = join(sandbox, 'e2e-frontend-data');
    mkdirSync(dataDir, { recursive: true });

    writeTree(pluginDir, {
      'plugin.json': JSON.stringify({ name: 'agy-hyper', version: '1.0.0', githubRepo: 'luck7x/agy-hyper' }),
      'sidecars/hyper/sidecar.json': JSON.stringify({ restart_policy: 'always' }),
      'sidecars/hyper/main.mjs': 'export const sidecar = 1;\n',
      'sidecars/hyper/webui/app.js': '// v1.0.0\n',
      'renderer/dist/bootstrap.min.js': '(() => "v1.0.0")();\n'
    });
    // User settings & DB in plugin_data must NEVER be overwritten or deleted
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ customFont: 'Maple Mono Normal NF CN' }));
    writeFileSync(join(dataDir, 'metrics.db'), 'sqlite-user-data-sentinel');

    const goodGz = packTarGz(makeValidBundleEntries({
      version: '1.0.1',
      mainContent: 'export const sidecar = 1;\n',
      bundleContent: '(() => "v1.0.1")();\n'
    }));
    const goodSha = sha256Hex(goodGz);

    // 5a. Tampered archive must be rejected with ZERO disk mutation
    let serveTampered = true;
    const mockFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          body: Buffer.from(JSON.stringify({
            tag_name: 'v1.0.1',
            name: 'Agy Hyper v1.0.1',
            body: 'Faster HUD ring rendering',
            html_url: 'https://github.com/luck7x/agy-hyper/releases/tag/v1.0.1',
            published_at: '2026-12-30T15:00:00Z',
            assets: [
              { name: 'agy-hyper-v1.0.1.tar.gz', size: goodGz.byteLength, browser_download_url: 'https://github.com/luck7x/agy-hyper/releases/download/v1.0.1/agy-hyper-v1.0.1.tar.gz' },
              { name: 'SHA256SUMS', size: 100, browser_download_url: 'https://github.com/luck7x/agy-hyper/releases/download/v1.0.1/SHA256SUMS' }
            ]
          }))
        };
      }
      if (url.endsWith('/SHA256SUMS')) {
        return { ok: true, status: 200, body: Buffer.from(`${goodSha}  agy-hyper-v1.0.1.tar.gz\n`) };
      }
      if (url.endsWith('.tar.gz')) {
        const body = serveTampered ? Buffer.concat([goodGz.subarray(0, -1), Buffer.from([goodGz[goodGz.length - 1] ^ 0xff])]) : goodGz;
        return { ok: true, status: 200, body };
      }
      return { ok: false, status: 404, body: Buffer.alloc(0) };
    };

    let frontendReloaded = 0;
    let restartRequested = 0;
    const updater = createUpdater({
      pluginDir,
      dataDir,
      fetchImpl: mockFetch,
      onFrontendUpdated: () => { frontendReloaded++; },
      onRequestRestart: () => { restartRequested++; }
    });

    // Background check ONLY notifies; never mutates disk
    const checkSt = await updater.checkForUpdates({ force: true });
    assert.equal(checkSt.updateAvailable, true);
    assert.equal(checkSt.latestVersion, '1.0.1');
    assert.equal(readInstalledVersion(pluginDir), '1.0.0');

    // Tampered apply fails cleanly without touching pluginDir
    const badApply = await updater.applyUpdate();
    assert.equal(badApply.ok, false);
    assert.equal(badApply.code, 'ERR_SHA_MISMATCH');
    assert.equal(readInstalledVersion(pluginDir), '1.0.0');
    assert.equal(readFileSync(join(pluginDir, 'renderer/dist/bootstrap.min.js'), 'utf8'), '(() => "v1.0.0")();\n');

    // 5b. Valid apply updates in-place, creates rollback snapshot, hot-reloads frontend without sidecar restart
    serveTampered = false;
    const goodApply = await updater.applyUpdate();
    assert.equal(goodApply.ok, true);
    assert.equal(goodApply.mode, 'frontend-only');
    assert.equal(goodApply.restarting, false);
    assert.equal(goodApply.version, '1.0.1');
    assert.equal(frontendReloaded, 1);
    assert.equal(restartRequested, 0);
    assert.equal(readInstalledVersion(pluginDir), '1.0.1');
    assert.equal(readFileSync(join(pluginDir, 'renderer/dist/bootstrap.min.js'), 'utf8'), '(() => "v1.0.1")();\n');
    assert.equal(updater.getStatus().updateAvailable, false);

    // Rollback snapshot preserves v1.0.0 & plugin_data untouched
    assert.ok(existsSync(join(goodApply.backupDir, 'plugin.json')));
    assert.equal(JSON.parse(readFileSync(join(goodApply.backupDir, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).customFont, 'Maple Mono Normal NF CN');
    assert.equal(readFileSync(join(dataDir, 'metrics.db'), 'utf8'), 'sqlite-user-data-sentinel');
  });

  it('6. Triggers graceful sidecar restart when sidecar .mjs changes and auto-rolls back after 2 failed boots', async () => {
    const pluginDir = join(sandbox, 'e2e-sidecar-plugin');
    const dataDir = join(sandbox, 'e2e-sidecar-data');
    mkdirSync(dataDir, { recursive: true });

    writeTree(pluginDir, {
      'plugin.json': JSON.stringify({ name: 'agy-hyper', version: '1.0.0', githubRepo: 'luck7x/agy-hyper' }),
      'sidecars/hyper/sidecar.json': JSON.stringify({ restart_policy: 'always' }),
      'sidecars/hyper/main.mjs': 'export const sidecar = "old";\n',
      'renderer/dist/bootstrap.min.js': '(() => "old")();\n'
    });

    const newGz = packTarGz(makeValidBundleEntries({
      version: '1.1.0',
      mainContent: 'export const sidecar = "new-broken";\n',
      bundleContent: '(() => "new")();\n'
    }));
    const newSha = sha256Hex(newGz);

    let restartCount = 0;
    const updater = createUpdater({
      pluginDir,
      dataDir,
      fetchImpl: async url => {
        if (url.endsWith('/releases/latest')) {
          return {
            ok: true,
            status: 200,
            body: Buffer.from(JSON.stringify({
              tag_name: 'v1.1.0',
              assets: [
                { name: 'agy-hyper-v1.1.0.tar.gz', browser_download_url: 'https://github.com/luck7x/agy-hyper/releases/download/v1.1.0/agy-hyper-v1.1.0.tar.gz' },
                { name: 'SHA256SUMS', browser_download_url: 'https://github.com/luck7x/agy-hyper/releases/download/v1.1.0/SHA256SUMS' }
              ]
            }))
          };
        }
        if (url.endsWith('/SHA256SUMS')) return { ok: true, status: 200, body: Buffer.from(`${newSha}  agy-hyper-v1.1.0.tar.gz\n`) };
        return { ok: true, status: 200, body: newGz };
      },
      onRequestRestart: () => { restartCount++; }
    });

    const applyRes = await updater.applyUpdate();
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.mode, 'sidecar-restart');
    assert.equal(applyRes.restarting, true);
    assert.equal(readInstalledVersion(pluginDir), '1.1.0');

    // Wait for scheduled restart callback (~450ms)
    await new Promise(r => setTimeout(r, 550));
    assert.equal(restartCount, 1);

    // Simulate 2 failed boots before markBootHealthy() -> startup guard auto-restores v1.0.0!
    const boot1 = guardStartupRollback({ pluginDir, dataDir });
    assert.equal(boot1.rolledBack, false);
    assert.equal(boot1.bootAttempts, 1);
    assert.equal(readInstalledVersion(pluginDir), '1.1.0');

    const boot2 = guardStartupRollback({ pluginDir, dataDir });
    assert.equal(boot2.rolledBack, true);
    assert.equal(boot2.toVersion, '1.0.0');
    assert.equal(readInstalledVersion(pluginDir), '1.0.0');
    assert.equal(readFileSync(join(pluginDir, 'sidecars/hyper/main.mjs'), 'utf8'), 'export const sidecar = "old";\n');
  });

  it('7. Protects /api/update/* HTTP endpoints with constant-time token auth and returns live update status', async () => {
    const dataDir = join(sandbox, 'http-data');
    const appDir = join(sandbox, 'http-app');
    const pluginDir = join(sandbox, 'http-plugin');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    writeTree(pluginDir, {
      'plugin.json': JSON.stringify({ name: 'agy-hyper', version: '1.0.0', githubRepo: 'luck7x/agy-hyper' })
    });

    const token = 'updater-http-secret-token-12345';
    const sidecar = await startHyperSidecar({
      port: 0,
      token,
      dataDir,
      appDataDir: appDir,
      pluginDir,
      autoMigratePowertools: false,
      enableCdpPolling: false,
      enableAutoUpdateCheck: false,
      cdpOptions: { bindEphemeralHttp: true },
      updaterOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          body: Buffer.from(JSON.stringify({
            tag_name: 'v1.0.0',
            name: 'v1.0.0',
            assets: []
          }))
        })
      }
    });

    try {
      // Unauthenticated requests must be rejected with 401
      const unauthStatus = await fetch(`${sidecar.webOrigin}/api/update/status`);
      assert.equal(unauthStatus.status, 401);
      const unauthApply = await fetch(`${sidecar.webOrigin}/api/update/apply`, { method: 'POST' });
      assert.equal(unauthApply.status, 401);

      // Authenticated status + check succeed
      const authHeaders = { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' };
      const stRes = await fetch(`${sidecar.webOrigin}/api/update/status`, { headers: authHeaders });
      assert.equal(stRes.status, 200);
      const stJson = await stRes.json();
      assert.equal(stJson.ok, true);
      assert.equal(stJson.repo, 'luck7x/agy-hyper');
      assert.equal(stJson.currentVersion, '1.0.0');

      const chkRes = await fetch(`${sidecar.webOrigin}/api/update/check`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ force: true })
      });
      assert.equal(chkRes.status, 200);
      const chkJson = await chkRes.json();
      assert.equal(chkJson.ok, true);
      assert.equal(chkJson.updateAvailable, false);
      assert.equal(chkJson.latestVersion, '1.0.0');
    } finally {
      await sidecar.stop();
    }
  });
});
