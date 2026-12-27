import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { expect, it } from 'vitest';
import { parseZmtMarkdown } from '@zmt/core';
import { renderMarkdownToHtml } from '../src/markdownPanelView';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (name: string) => readFileSync(join(root, name), 'utf8');
const version = JSON.parse(read('packages/zotero-plugin/package.json')).version;
const manifest = JSON.parse(read('packages/zotero-plugin/addon/manifest.json'));
// HTML tokens let the link checker see the README's embedded image paths.
// This parser is never used for panel rendering.
const md = new MarkdownIt({ html: true });
const files = ['README.md', 'AGENT_PROTOCOL.md',
  ...readdirSync(join(root, 'docs'), { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.md')).map(file => join('docs', file))];

function checkDoc(name: string, source: string) {
  const errors: string[] = [];
  const lines = source.split(/\r?\n/);
  const checkPath = (url: string) => {
    const local = url.split(/[?#]/)[0];
    if (!local || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(local)) return;
    if (!existsSync(resolve(root, dirname(name), decodeURIComponent(local)))) errors.push('missing ' + url);
  };
  let archiveDepth = 0;
  for (const token of md.parse(source, {})) {
    if (token.type === 'heading_open' && token.map) {
      const depth = Number(token.tag.slice(1));
      if (depth <= archiveDepth) archiveDepth = 0;
      if (!archiveDepth && /归档|历史版本|实测基线/.test(lines[token.map[0]])) archiveDepth = depth;
    }
    if (token.type === 'fence' && token.map) {
      const last = lines[token.map[1] - 1].trim();
      if (token.map[1] <= token.map[0] + 1 ||
          !last.startsWith(token.markup) || [...last].some(c => c !== token.markup[0])) {
        errors.push('unclosed fence at line ' + (token.map[0] + 1));
      }
      if (token.info.trim() === 'json') {
        try { JSON.parse(token.content); } catch { errors.push('invalid JSON at line ' + (token.map[0] + 1)); }
      }
    }
    for (const item of [token, ...(token.children || [])]) {
      if (item.type === 'link_open' || item.type === 'image') checkPath(item.attrGet(item.type === 'image' ? 'src' : 'href') || '');
      if (item.type === 'html_block' || item.type === 'html_inline') {
        for (const match of item.content.matchAll(/<(?:a|img)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
          checkPath(match[1] || match[2] || match[3]);
        }
      }
    }
    if (!archiveDepth && (token.type === 'inline' || token.type === 'fence')) {
      for (const match of token.content.matchAll(/(?:\bv|zotero-md-translate-)(\d+\.\d+\.\d+)\b/gi)) {
        if (match[1] !== version) errors.push('stale version ' + match[0]);
      }
    }
  }
  return errors;
}

it('keeps the current package, manifest and install example in sync', () => {
  expect(manifest.version).toBe(version);
  expect(manifest.applications.zotero.id).toBe('zotero-md-translate@local.dev');
  const helper = JSON.parse(read('tools/host/manifest.json'));
  for (const addon of [manifest, helper]) {
    expect(addon.applications.zotero).toMatchObject({
      strict_min_version: '6.999',
      strict_max_version: '11.*',
    });
  }
  expect(read('docs/DEVELOPMENT.md')).toContain('zotero-md-translate-' + version + '.xpi');
  for (const file of ['README.md', 'AGENT_PROTOCOL.md', 'docs/USER_GUIDE.md']) expect(read(file)).toContain('v' + version);
});

it('reads the standalone protocol example and renders the documented HTML grid with three formulas', () => {
  const examples = md.parse(read('AGENT_PROTOCOL.md'), {})
    .filter(t => t.type === 'fence' && t.info.trim() === 'markdown').map(t => t.content);
  const complete = examples.find(s => s.includes('<!-- zt-meta:v1'));
  const table = examples.find(s => s.includes('<table>'));
  if (!complete || !table) throw new Error('Missing protocol examples');
  const doc = parseZmtMarkdown(complete);
  expect(doc.meta.parser).toBe('external-agent');
  expect(doc.blocks).toMatchObject([{ id: 'b0', page: 0 }, { id: 'b1', page: 1 }]);
  const html = renderMarkdownToHtml(table);
  expect(html).toContain('<th rowspan="2">');
  expect(html).toContain('<th colspan="2">');
  expect(html).toContain('H<sub>2</sub>O');
  expect(html.match(/class="katex"/g)).toHaveLength(3);
});

it.each(files)('checks local links, images, fenced examples and release references in %s', name => {
  expect(checkDoc(name, read(name))).toEqual([]);
});

it('detects broken examples and skips obsolete versions only inside archived sections', () => {
  const bad = 'zotero-md-translate-0.0.0.xpi';
  const source = ['## 归档 v0.0.0', bad, '## 当前', bad, '[bad](gone.md) ![missing](gone.png)',
    '<img src="missing.gif">', '', '~~~json', '{bad}', '~~~', '~~~js', 'open'].join('\n');
  expect(checkDoc('README.md', source)).toEqual(['missing gone.md', 'missing gone.png', 'missing missing.gif',
    'stale version zotero-md-translate-0.0.0', 'invalid JSON at line 8', 'unclosed fence at line 11']);
});
