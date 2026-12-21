import { afterEach, describe, expect, it, vi } from 'vitest';
import { findTranslationAttachment, getPaperContext, resolvePdfItem } from '../src/attachmentStore';
import { getPluginConfig } from '../src/prefs';
import type { ZoteroItemLike } from '../src/zoteroTypes';

afterEach(() => vi.unstubAllGlobals());

describe('Zotero 10 attachments', () => {
  it('uses only available title and publication fields for context, without guessing a field for a standalone PDF', () => {
    const fields: Record<string, string> = {
      title: ' Summer rainfall ', proceedingsTitle: 'Conference on Climate', author: 'Private author',
      abstractNote: 'Private notes', DOI: 'Private ID',
    };
    const parent = { getField: (key: string) => {
      if (!(key in fields)) throw new Error('Unavailable field');
      return fields[key];
    } } as ZoteroItemLike;
    expect(getPaperContext(parent)).toEqual({ title: 'Summer rainfall', journal: 'Conference on Climate' });
    expect(getPaperContext(null)).toEqual({});
  });

  it('defaults to automatic selection and reads custom settings from Zotero', () => {
    const values: Record<string, unknown> = {};
    vi.stubGlobal('Zotero', { Prefs: { get: (name: string) => values[name] } });
    expect(getPluginConfig()).toMatchObject({ translationMode: 'auto', filterNonContent: true, translationPrompt: '' });
    values['extensions.zotero.zmt.translationMode'] = 'small';
    values['extensions.zotero.zmt.filterNonContent'] = false;
    values['extensions.zotero.zmt.translationPrompt'] = '  Custom\nstyle  ';
    expect(getPluginConfig()).toMatchObject({ translationMode: 'small', filterNonContent: false, translationPrompt: 'Custom\nstyle' });
  });

  it('finds a standalone PDF translation by its related item key in the same library', async () => {
    const pdf = {
      libraryID: 4,
      relatedItems: ['TRANSL01'],
      getFilePathAsync: async () => 'test.pdf',
      getDisplayTitle: () => 'Test',
    } as unknown as ZoteroItemLike;
    const md = {
      isAttachment: () => true,
      getField: () => '',
      attachmentFilename: 'test.zh.md',
    };
    const getByLibraryAndKeyAsync = vi.fn(async () => md);
    vi.stubGlobal('PathUtils', { filename: (s: string) => s });
    vi.stubGlobal('Zotero', { Items: { getByLibraryAndKeyAsync } });
    expect(await findTranslationAttachment(pdf)).toBe(md);
    expect(getByLibraryAndKeyAsync).toHaveBeenCalledWith(4, 'TRANSL01');
  });

  it('awaits the best attachment of a parent item', async () => {
    const pdf = { isPDFAttachment: () => true };
    const parent = {
      isPDFAttachment: () => false,
      isAttachment: () => false,
      isRegularItem: () => true,
      getBestAttachment: async () => pdf,
    } as unknown as ZoteroItemLike;
    expect(await resolvePdfItem(parent)).toBe(pdf);
  });
});
