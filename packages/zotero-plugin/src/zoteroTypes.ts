export interface ZoteroItemLike {
  id: number;
  key: string;
  libraryID: number;
  parentID?: number;
  parentItem?: ZoteroItemLike | false;
  itemType: string;
  isAttachment(): boolean;
  isRegularItem(): boolean;
  isPDFAttachment(): boolean;
  getField(field: string): string;
  getDisplayTitle(): string;
  getFilePath(): string | false;
  getFilePathAsync(): Promise<string | false>;
  getAttachments(): number[];
  getCollections(): number[];
  addToCollection(id: number): void;
  addRelatedItem(item: ZoteroItemLike): boolean;
  relatedItems?: string[];
  getRelatedItemIDs?(): number[];
  getBestAttachment(): Promise<ZoteroItemLike | false> | ZoteroItemLike | false;
  saveTx(options?: Record<string, unknown>): Promise<number>;
  attachmentContentType?: string;
  attachmentFilename?: string;
  attachmentPath?: string;
}

export interface PdfPageLike {
  rotate?: number;
  wrappedJSObject?: PdfPageLike;
  view?: number[];
  getViewport(params: { scale: number; rotation?: number }): {
    width: number;
    height: number;
    viewBox?: number[];
    convertToViewportRectangle?(rect: number[]): number[];
  };
  getTextContent(): Promise<{ items: Array<Record<string, unknown>> }>;
}

export interface PdfPageViewLike {
  div?: HTMLElement;
  viewport?: {
    rotation?: number;
    width: number;
    height: number;
    viewBox?: number[];
    convertToViewportRectangle?(rect: number[]): number[];
  };
  pdfPage?: PdfPageLike;
}

export interface PdfViewerLike {
  container?: HTMLElement;
  pdfDocument?: PdfDocumentLike;
  getPageView?(pageIndex: number): PdfPageViewLike | undefined;
  currentPageNumber?: number;
}

export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
}

export interface ZoteroReaderLike {
  tabID: string;
  itemID: number;
  _iframe?: HTMLIFrameElement;
  _iframeWindow?: Window;
  _internalReader?: {
    _state?: {
      primaryViewStats?: {
        pageIndex?: number;
        pagesCount?: number;
      };
    };
    _primaryView?: {
      _pdfDocument?: PdfDocumentLike;
      _iframe?: HTMLIFrameElement;
      _iframeWindow?: Window;
      _stats?: { pageIndex?: number };
    };
  };
  navigate(location: { pageIndex?: number; position?: Record<string, unknown> }): void;
}

export interface ZoteroServerRequest {
  method?: string;
  pathname?: string;
  query?: Record<string, string>;
  data?: unknown;
  headers?: Record<string, string> | { get?(name: string): string | null };
  searchParams?: URLSearchParams;
}

export interface ZoteroServerEndpointConstructor {
  new (): {
    supportedMethods: string[];
    supportedDataTypes?: string[];
    permitBookmarklet?: boolean;
    init(request: ZoteroServerRequest): Promise<[number, string, string]>;
  };
}

export interface ZoteroGlobal {
  isWin?: boolean;
  debug(message: string): void;
  logError(err: unknown): void;
  Utilities?: { Internal?: { openPreferences?(paneID?: string): void } };
  getMainWindows(): Window[];
  getMainWindow(): Window | undefined;
  getTempDirectory(): { path: string };
  launchFile(path: string): void;
  launchURL?(url: string): void;
  Notifier?: {
    registerObserver(observer: { notify(event: string, type: string, ids: (string | number)[]): void }, types: string[], name: string): string;
    unregisterObserver(id: string): void;
  };
  DataDirectory?: {
    dir?: string;
  };
  File?: {
    pathToFile(path: string): {
      exists(): boolean;
      reveal?(): void;
      launch?(): void;
    };
  };
  Prefs: {
    get(pref: string, global?: boolean): unknown;
    set(pref: string, value: unknown, global?: boolean): void;
  };
  PreferencePanes: {
    register(options: {
      pluginID: string;
      src: string;
      label: string;
      image?: string;
      scripts?: string[];
    }): Promise<string>;
    unregister?(id: string): void;
  };
  Items: {
    get(id: number): ZoteroItemLike | false;
    getAsync(id: number): Promise<ZoteroItemLike | false>;
    getByLibraryAndKeyAsync(libraryID: number, key: string): Promise<ZoteroItemLike | false>;
    getByLibraryAndKey(libraryID: number, key: string): ZoteroItemLike | false;
    getSelectedItems?(): ZoteroItemLike[];
  };
  Libraries: {
    userLibraryID: number;
  };
  PDFWorker?: {
    getFullText(itemID: number, maxPages: null, isPriority: boolean): Promise<{
      text: string;
      totalPages?: number;
    }>;
  };
  Search: new () => {
    libraryID: number;
    addCondition(condition: string, operator: string, value: string | number | boolean): void;
    search(): Promise<number[]>;
  };
  Attachments: {
    importFromFile(options: {
      file: string;
      parentItemID?: number;
      libraryID?: number;
      collections?: number[];
      title?: string;
      contentType?: string;
    }): Promise<ZoteroItemLike>;
  };
  Reader: {
    _readers?: ZoteroReaderLike[];
    getByTabID(tabID: string): ZoteroReaderLike | undefined;
    open(itemID: number, location?: Record<string, unknown>, options?: Record<string, unknown>): Promise<ZoteroReaderLike | undefined>;
    registerEventListener(
      event: string,
      handler: (event: Record<string, unknown>) => void,
      pluginID: string
    ): void;
    unregisterEventListener?(
      event: string,
      handler: (event: Record<string, unknown>) => void
    ): void;
  };
  MenuManager?: {
    registerMenu(options: Record<string, unknown>): string | undefined;
    unregisterMenu(id: string): void;
  };
  Server: {
    Endpoints: Record<string, ZoteroServerEndpointConstructor | undefined>;
  };
  HTTP?: {
    request(
      method: string,
      url: string,
      options?: {
        body?: string | Uint8Array | ArrayBuffer | null;
        headers?: Record<string, string>;
        responseType?: string;
        successCodes?: number[] | false;
        timeout?: number;
      }
    ): Promise<{
      status: number;
      statusText?: string;
      response: unknown;
      responseText?: string;
      getResponseHeader?(name: string): string | null;
    }>;
  };
  ZoteroMdTranslate?: unknown;
}

declare global {
  const Components: { interfaces: { nsIFile: unknown } };
  const ChromeUtils: {
    importESModule(uri: 'resource://gre/modules/Subprocess.sys.mjs'): {
      Subprocess: {
        call(options: { command: string; arguments: string[]; stderr: 'pipe' }): Promise<{
          stdin: { write(data: string): Promise<unknown>; close(): Promise<unknown> };
          stdout: { read(): Promise<ArrayBuffer> };
          stderr: { readString(): Promise<string> };
          wait(): Promise<{ exitCode: number }>;
          kill(): Promise<unknown>;
        }>;
      };
    };
  };
  const Zotero: ZoteroGlobal;
  const Zotero_Tabs: {
    selectedID: string;
    select(tabID: string): void;
    _tabs?: Array<{ id: string; type: string; data?: { itemID?: number } }>;
  };
  const Services: {
    dirsvc: { get(key: string, iface: unknown): { path: string } };
    prompt: {
      confirmCheck(parent: Window | null, title: string, text: string, checkLabel: string, check: { value: boolean }): boolean;
    };
    scriptloader: { loadSubScript(uri: string, target?: object): void };
    wm?: { getMostRecentWindow(type?: string | null): Window | null };
    focus?: { activeWindow: Window | null };
    prefs?: { savePrefFile(file: null): void };
  };
  const IOUtils: {
    read(path: string, options?: { maxBytes?: number }): Promise<Uint8Array>;
    readUTF8(path: string): Promise<string>;
    write(path: string, data: Uint8Array): Promise<number>;
    writeUTF8(path: string, data: string, options?: { tmpPath?: string }): Promise<number>;
    getChildren(path: string): Promise<string[]>;
    exists(path: string): Promise<boolean>;
    stat?(path: string): Promise<{ lastModified?: number; size?: number; type?: string }>;
    remove(path: string, options?: { ignoreAbsent?: boolean }): Promise<void>;
    makeDirectory(path: string, options?: { ignoreExisting?: boolean; createAncestors?: boolean }): Promise<void>;
  };
  const PathUtils: {
    readonly profileDir: string;
    join(...paths: string[]): string;
    filename(path: string): string;
    parent(path: string): string;
  };
}

export {};
