import { scanHtmlTables, type HtmlTableRun } from '@zmt/core';
import type MarkdownIt from 'markdown-it';

export function installSafeHtmlTables(md: MarkdownIt): void {
  // Keep native layout for captions and merged headers and scroll only the
  // wrapper. This also applies to Markdown pipe tables.
  md.renderer.rules.table_open = () => '<div class="zmt-table-scroll"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  // Paragraph lookahead can ask about the same table several times.
  const cache = new WeakMap<object, Map<number, HtmlTableRun>>();
  md.block.ruler.before('lheading', 'zmt_html_table', (state, line, endLine, silent) => {
    let runs = cache.get(state);
    if (!runs) {
      runs = scanHtmlTables(state.src);
      cache.set(state, runs);
    }
    const run = runs.get(line);
    if (!run || run.endLine >= endLine) return false;
    if (silent) return true;
    // Normal inline tokens share the same math sequence, image and link
    // policies as the rest of the block. No source HTML is passed through.
    const inline = (text: string) => {
      const token = state.push('inline', '', 0);
      token.content = text;
      token.children = [];
    };
    const paragraph = (text: string) => {
      if (!text.trim()) return;
      state.push('paragraph_open', 'p', 1);
      inline(text.trim());
      state.push('paragraph_close', 'p', -1);
    };
    let cursor = state.bMarks[line] + state.tShift[line];
    for (const table of run.tables) {
      paragraph(state.src.slice(cursor, table.start));
      for (const { tag, nesting, attrs, text } of table.tokens) {
        if (text) {
          inline(state.src.slice(text.start, text.end).trim().replace(/<br\s*\/?>/gi, '  \n'));
        } else {
          const type = tag + (nesting === 1 ? '_open' : nesting === -1 ? '_close' : '');
          const token = state.push(type, tag, nesting);
          if (attrs) token.attrs = attrs;
        }
      }
      cursor = table.end;
    }
    paragraph(state.src.slice(cursor, state.eMarks[run.endLine]));
    state.line = run.endLine + 1;
    return true;
  }, { alt: ['paragraph', 'blockquote'] });
}
