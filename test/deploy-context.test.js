// #1216: what a deploy request says about how it was made: the CLI version,
// the OS, CI or not, and the generator. Nothing else.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { deployContext, runningInCI } from '../src/deploy.js';
import { detectGenerator } from '../src/detect.js';

const { version } = createRequire(import.meta.url)('../package.json');

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ee-gen-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

describe('detectGenerator', () => {
  it('reads the built site\'s generator meta tag first', () => {
    const dir = project({ 'index.html': '<html><head><meta name="generator" content="Publii Open-Source CMS for Static Site"></head></html>' });
    assert.equal(detectGenerator({ cwd: dir, dir }), 'publii');
    const hugo = project({ 'index.html': '<meta content="Hugo 0.139.0" name="generator">' });
    assert.equal(detectGenerator({ cwd: hugo, dir: hugo }), 'hugo');
  });

  it('falls back to the project in cwd', () => {
    const cwd = project({ 'zola.toml': 'base_url = "https://x"', 'public/index.html': '<html></html>' });
    assert.equal(detectGenerator({ cwd, dir: join(cwd, 'public') }), 'zola');
    const eleventy = project({ 'package.json': JSON.stringify({ devDependencies: { '@11ty/eleventy': '3' } }) });
    assert.equal(detectGenerator({ cwd: eleventy }), 'eleventy');
  });

  it('says unknown instead of guessing or throwing', () => {
    const empty = project({ 'index.html': '<html></html>' });
    assert.equal(detectGenerator({ cwd: empty, dir: empty }), 'unknown');
    assert.equal(detectGenerator({ cwd: join(empty, 'missing'), dir: join(empty, 'missing') }), 'unknown');
    const two = project({ 'hugo.toml': '', 'mkdocs.yml': '' });
    assert.equal(detectGenerator({ cwd: two }), 'unknown');
  });
});

describe('runningInCI', () => {
  it('follows the CI variables', () => {
    assert.equal(runningInCI({}), false);
    assert.equal(runningInCI({ CI: 'true' }), true);
    assert.equal(runningInCI({ CI: 'false' }), false);
    assert.equal(runningInCI({ GITHUB_ACTIONS: 'true' }), true);
  });
});

describe('deployContext', () => {
  it('is the version, the OS, CI and the generator, and nothing else', () => {
    const dir = project({ 'index.html': '<meta name="generator" content="Jekyll v4.3.4">' });
    const ctx = deployContext({ dir, env: { GITHUB_ACTIONS: 'true', HOME: '/home/someone', EE_CDN_TOKEN: 'secret' }, platform: 'darwin' });
    assert.deepEqual(ctx, { cliVersion: version, os: 'darwin', ci: '1', generator: 'jekyll' });
  });

  it('takes the generator it is given (the Astro integration)', () => {
    assert.equal(deployContext({ generator: 'astro', env: {} }).generator, 'astro');
    assert.equal(deployContext({ generator: 'astro', env: {} }).ci, '');
  });
});
