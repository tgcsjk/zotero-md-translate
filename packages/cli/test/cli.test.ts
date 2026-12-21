import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(__dirname, '..', 'dist', 'zmt.mjs');

describe('zmt CLI end-to-end', () => {
  let server: http.Server;
  let baseUrl = '';
  let lastImportBody: Record<string, unknown> | null = null;
  let tempDir = '';

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zmt-cli-test-'));

    server = http.createServer((req, res) => {
      const url = req.url || '/';
      if (req.method === 'GET' && url === '/zmt/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, plugin: 'zotero-md-translate', version: '0.1.0', activePaper: null }));
        return;
      }
      if (req.method === 'POST' && url === '/zmt/import') {
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          lastImportBody = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              pdfItemKey: 'TEST1234',
              attachmentKey: 'MD567890',
              filePath: 'mock://paper.zh.md',
              updated: false,
            })
          );
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs status, assemble, and import against a mock Zotero local server', async () => {
    if (!fs.existsSync(cliEntry)) {
      throw new Error(`CLI bundle missing at ${cliEntry}. Build @zmt/cli before running tests.`);
    }

    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliEntry, 'status', '--url', baseUrl], {
      encoding: 'utf8',
    });
    const statusJson = JSON.parse(statusOut) as { ok: boolean; plugin: string };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.plugin).toBe('zotero-md-translate');

    const blocksPath = path.join(tempDir, 'translated.json');
    const mdOutPath = path.join(tempDir, 'paper.zh.md');
    fs.writeFileSync(
      blocksPath,
      JSON.stringify({
        title: 'Test Paper',
        sourceFile: 'paper.pdf',
        blocks: [
          { id: 'b0', page: 0, type: 'heading', level: 1, bbox: [100, 80, 900, 130], src: 'Test Paper', translated: '测试论文' },
          { id: 'b1', page: 0, type: 'text', bbox: [80, 180, 900, 300], src: 'Hello world.', translated: '你好世界。' },
        ],
      }),
      'utf8'
    );

    const { stdout: assembleOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'assemble', '--blocks', blocksPath, '--out', mdOutPath, '--push', '--item-key', 'TEST1234', '--url', baseUrl],
      { encoding: 'utf8' }
    );
    const assembleJson = JSON.parse(assembleOut) as { ok: boolean; pdfItemKey: string };
    expect(assembleJson.ok).toBe(true);
    expect(assembleJson.pdfItemKey).toBe('TEST1234');
    expect(fs.existsSync(mdOutPath)).toBe(true);
    expect(String(lastImportBody?.markdown)).toContain('<!-- zt:b0 -->');
    expect(String(lastImportBody?.markdown)).toContain('<!-- zt-meta:v1');

    lastImportBody = null;
    const { stdout: importOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'import', mdOutPath, '--item-key', 'TEST1234', '--url', baseUrl],
      { encoding: 'utf8' }
    );
    const importJson = JSON.parse(importOut) as { ok: boolean };
    expect(importJson.ok).toBe(true);
    const importedBody = lastImportBody as Record<string, unknown> | null;
    expect(importedBody?.itemKey).toBe('TEST1234');
    expect(String(importedBody?.markdown)).toContain('你好世界。');
  });
});
