import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseZmtMarkdown } from '@zmt/core';
import { expect, it } from 'vitest';

it('assembles the documented JSON with the CLI and reads its physical pages and formulas back in Core', () => {
  const protocol = readFileSync(new URL('../../../AGENT_PROTOCOL.md', import.meta.url), 'utf8');
  const example = protocol.match(/^### 用结构化块导入\s+[\s\S]*?^```json\s*\r?\n([\s\S]*?)^```\s*$/m);
  if (!example) throw new Error('Missing structured blocks example in AGENT_PROTOCOL.md');
  const dir = mkdtempSync(join(tmpdir(), 'zmt-protocol-'));
  try {
    const cli = fileURLToPath(new URL('../dist/zmt.mjs', import.meta.url));
    writeFileSync(join(dir, 'translated-blocks.json'), example[1]);
    execFileSync(process.execPath, [cli, 'assemble', '--blocks', 'translated-blocks.json', '--out', 'paper.zh.md'], {
      cwd: dir, timeout: 10_000,
    });
    const doc = parseZmtMarkdown(readFileSync(join(dir, 'paper.zh.md'), 'utf8'));
    expect(doc.meta).toMatchObject({ version: 1, coordSpace: 'norm1000', sourceFile: 'paper.pdf' });
    expect(doc.blocks).toMatchObject([
      { id: 'b0', type: 'heading', level: 1, page: 0, bbox: [100, 60, 900, 125],
        src: 'Spin correlations', translated: '# 自旋关联' },
      { id: 'b1', type: 'text', page: 1, bbox: [80, 210, 490, 340],
        src: 'Spin correlations decay with distance $r$.', translated: '自旋关联随距离 $r$ 衰减。' },
    ]);
    const anchor = protocol.match(/<!-- zt:b1 p=2 -->/)?.[0];
    expect(anchor).toBeDefined();
    expect(parseZmtMarkdown(`${anchor}\n${doc.blocks[1].translated}`).blocks)
      .toMatchObject([{ id: 'b1', page: 1, translated: doc.blocks[1].translated }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
