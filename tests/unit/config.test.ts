import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UasConfigSchema, ConfigError, loadConfig, redactConfig } from '../../src/infrastructure/config/index.js';

describe('config system (IF-001)', () => {
  it('returns defaults with no files and no env', () => {
    const config = loadConfig({ cwd: tmpdir(), env: {} });
    expect(config.storage.backend).toBe('sqlite');
    expect(config.logLevel).toBe('info');
    expect(config.providers).toEqual({});
  });

  it('layers: defaults < global file < project file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    const globalDir = join(dir, 'global');
    const project = join(dir, 'project');
    try {
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(
        join(globalDir, 'config.json'),
        JSON.stringify({ logLevel: 'debug', storage: { backend: 'memory' } })
      );
      mkdirSync(join(project, '.uas'), { recursive: true });
      writeFileSync(join(project, '.uas', 'config.json'), JSON.stringify({ logLevel: 'warn' }));
      const config = loadConfig({ cwd: project, env: {}, globalDir });
      expect(config.logLevel).toBe('warn'); // project wins over global
      expect(config.storage.backend).toBe('memory'); // global fills in
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('session layer sits above project file, below env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    const project = join(dir, 'project');
    try {
      mkdirSync(join(project, '.uas'), { recursive: true });
      writeFileSync(join(project, '.uas', 'config.json'), JSON.stringify({ logLevel: 'debug' }));
      const withSession = loadConfig({
        cwd: project,
        env: {},
        globalDir: join(dir, 'nope'),
        session: { logLevel: 'warn' },
      });
      expect(withSession.logLevel).toBe('warn'); // session beats project file
      const withEnv = loadConfig({
        cwd: project,
        env: { UAS_LOG_LEVEL: 'error' },
        globalDir: join(dir, 'nope'),
        session: { logLevel: 'warn' },
      });
      expect(withEnv.logLevel).toBe('error'); // env beats session
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('env vars override files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    const project = join(dir, 'project');
    try {
      mkdirSync(join(project, '.uas'), { recursive: true });
      writeFileSync(join(project, '.uas', 'config.json'), JSON.stringify({ logLevel: 'debug' }));
      const config = loadConfig({
        cwd: project,
        env: { UAS_LOG_LEVEL: 'error', UAS_STORAGE_BACKEND: 'memory', UAS_STORAGE_PATH: '/tmp/x.db' },
        globalDir: join(dir, 'nope'),
      });
      expect(config.logLevel).toBe('error');
      expect(config.storage.backend).toBe('memory');
      expect(config.storage.path).toBe('/tmp/x.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalid file JSON throws ConfigError', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    const project = join(dir, 'project');
    try {
      mkdirSync(join(project, '.uas'), { recursive: true });
      writeFileSync(join(project, '.uas', 'config.json'), '{not json');
      expect(() => loadConfig({ cwd: project, env: {}, globalDir: join(dir, 'nope') })).toThrow(ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalid values fail validation with field paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    const project = join(dir, 'project');
    try {
      mkdirSync(join(project, '.uas'), { recursive: true });
      writeFileSync(join(project, '.uas', 'config.json'), JSON.stringify({ logLevel: 'verbose' }));
      expect(() => loadConfig({ cwd: project, env: {}, globalDir: join(dir, 'nope') })).toThrow(/logLevel/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redactConfig masks secrets but keeps structure', () => {
    const config = loadConfig({ cwd: tmpdir(), env: {} });
    config.providers.anthropic = { apiKey: 'sk-ant-secret', model: 'claude' };
    const redacted = JSON.parse(redactConfig(config)) as {
      providers: { anthropic: { apiKey: string; model: string } };
      logLevel: string;
    };
    expect(redacted.providers.anthropic.apiKey).toBe('***');
    expect(redacted.providers.anthropic.model).toBe('claude');
    expect(redacted.logLevel).toBe('info');
    expect(redactConfig(config)).not.toContain('sk-ant-secret');
  });

  it('UAS_STORAGE_PATH alone keeps the sqlite backend', () => {
    const config = loadConfig({ cwd: tmpdir(), env: { UAS_STORAGE_PATH: '/tmp/x.sqlite' }, globalDir: '/nonexistent' });
    expect(config.storage).toEqual({ backend: 'sqlite', path: '/tmp/x.sqlite' });
  });
});

describe('subscriptions ids', () => {
  const plan = {
    baseUrl: 'https://llm.example/v1',
    method: 'device-code',
    clientId: 'c',
    tokenUrl: 'https://auth.example/token',
  };
  it('an existing plan id ending in -client still loads (it is refused at use, not at load)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-config-'));
    try {
      const globalDir = join(dir, 'global');
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(
        join(globalDir, 'config.json'),
        JSON.stringify({ subscriptions: { 'foo-client': plan, client: plan, 'my-client-x': plan } })
      );
      const config = loadConfig({ cwd: dir, env: {}, globalDir });
      expect(Object.keys(config.subscriptions)).toEqual(['foo-client', 'client', 'my-client-x']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('shows no fox unless the user turns it on', () => expect(UasConfigSchema.parse({}).fox).toBe(false));

it('adds and uses skills by itself, and turns nothing on, unless the user says so', () => {
  expect(UasConfigSchema.parse({}).chat).toMatchObject({ autoAdd: true, autoUse: true, autoOn: false });
  expect(UasConfigSchema.parse({ chat: { autoAdd: false, autoOn: true } }).chat).toMatchObject({
    autoAdd: false,
    autoOn: true,
  });
});
