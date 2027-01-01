import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { ImportedCookie } from '../../effects/cookie-import.ts';
import type { BrowserClickTarget } from '../../effects/protocol.ts';
import type { BrowserCdp } from './cdp.ts';
import type { BrowserControl, BrowserNavigation, BrowserOpener, BrowserTabView, BrowserView } from './types.ts';
import { openViewerServer } from './viewer-server.ts';
import type { ViewerSocket } from './websocket.ts';

const maxFiles = 20;
const maxFileBytes = 16 * 1024 * 1024;
const modifiers = z.number().int().min(0).max(15);
const viewerMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('watch'), width: z.number().int().positive(), height: z.number().int().positive() }),
  z.strictObject({ type: z.literal('ack') }),
  z.strictObject({
    type: z.literal('mouse'), eventType: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']),
    x: z.number(), y: z.number(), button: z.enum(['none', 'left', 'middle', 'right', 'back', 'forward']),
    buttons: z.number().int().min(0).max(31), clickCount: z.number().int().nonnegative(), modifiers,
    deltaX: z.number().optional(), deltaY: z.number().optional(),
  }),
  z.strictObject({
    type: z.literal('key'), eventType: z.enum(['keyDown', 'keyUp']), key: z.string().max(64), code: z.string().max(64),
    windowsVirtualKeyCode: z.number().int().nonnegative(), modifiers, text: z.string().max(8).optional(),
    commands: z.array(z.enum(['selectAll', 'cut', 'undo', 'redo'])).max(1).optional(),
  }),
  z.strictObject({ type: z.literal('insert'), text: z.string().max(1024 * 1024) }),
  z.strictObject({ type: z.literal('copy') }),
  z.strictObject({ type: z.literal('takeControl') }),
  z.strictObject({
    type: z.literal('drop'),
    files: z.array(z.strictObject({
      name: z.string().min(1).max(255).refine(name => !/[\\/\x00]/.test(name) && name !== '.' && name !== '..'),
      data: z.base64().max(Math.ceil(maxFileBytes / 3) * 4),
    })).min(1).max(maxFiles),
  }),
]);
type ViewerInput = Exclude<z.infer<typeof viewerMessage>, { type: 'watch' | 'ack' }>;

interface Frame {
  readonly type: 'frame';
  readonly data: string;
  readonly metadata: { readonly deviceWidth: number; readonly deviceHeight: number };
}
interface Viewer {
  size?: { width: number; height: number };
  inFlight: boolean;
  pending?: Frame | undefined;
}
interface Tab {
  readonly id: string;
  readonly opener: BrowserOpener;
  readonly session: string;
  readonly viewers: Map<ViewerSocket, Viewer>;
  control: BrowserControl;
  needsYou: string | null;
  url?: string;
  title?: string;
  stream: Promise<void>;
  streamSize?: { width: number; height: number } | undefined;
  input: Promise<void>;
  removing?: Promise<void>;
  uploadDir?: string;
  frame?: Frame | undefined;
  target?: BrowserClickTarget | undefined;
}

type ViewerServer = Awaited<ReturnType<typeof openViewerServer>>;

export class BrowserPages {
  readonly #tabs = new Map<string, Tab>();
  readonly #threads = new Map<string, Promise<Tab>>();
  readonly #changed: () => void;
  readonly #openViewer: typeof openViewerServer;
  #cdp: BrowserCdp | undefined;
  #viewer: Promise<ViewerServer> | undefined;
  #origin: string | null = null;
  #startup: Promise<void> | undefined;
  #hintPending = false;

  constructor(changed: () => void, openViewer = openViewerServer) {
    this.#changed = changed;
    this.#openViewer = openViewer;
  }

  connect(cdp: BrowserCdp): Promise<void> {
    this.#cdp = cdp;
    cdp.on('Target.targetInfoChanged', ({ targetInfo }) => {
      const { targetId, url, title } = targetInfo as { targetId: string; url: string; title: string };
      const tab = this.#tabs.get(targetId);
      if (!tab || (tab.url === url && tab.title === title)) return;
      tab.url = url;
      tab.title = title;
      this.#notify();
    });
    cdp.on('Target.targetDestroyed', ({ targetId }) => {
      const tab = this.#tabs.get(targetId as string);
      if (tab) void this.#remove(tab).catch(error => console.error('Could not remove browser tab files:', error));
    });
    cdp.on('Page.screencastFrame', (params, session) => {
      const tab = [...this.#tabs.values()].find(candidate => candidate.session === session);
      this.#background(cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, session), tab);
      if (!tab || ![...tab.viewers.values()].some(viewer => viewer.size !== undefined)) return;
      tab.frame = { type: 'frame', data: params.data as string, metadata: params.metadata as Frame['metadata'] };
      for (const [socket, viewer] of tab.viewers) this.#frame(socket, viewer, tab.frame);
    });

    const viewer = this.#viewer ??= this.#openViewer(id => {
      const tab = this.#tabs.get(id);
      if (!tab) return undefined;
      return {
        connect: socket => this.#watch(tab, socket),
        disconnect: socket => this.#unwatch(tab, socket),
      };
    }).catch(error => {
      this.#viewer = undefined;
      throw error;
    });
    const startup = Promise.all([viewer, cdp.send('Target.setDiscoverTargets', { discover: true })]).then(([server]) => {
      if (this.#cdp !== cdp) throw new Error('Chrome disconnected while starting');
      this.#origin = server.origin;
      this.#notify();
    });
    this.#startup = startup;
    return startup;
  }

  get ready(): boolean { return this.#origin !== null; }

  async view(enabled: boolean, importOffered: boolean): Promise<BrowserView> {
    const state = enabled ? this.ready ? 'ready' : 'starting' : 'off';
    return {
      state, viewerOrigin: state === 'ready' ? this.#origin : null,
      tabs: state === 'ready' ? await Promise.all([...this.#tabs.values()].map(tab => this.#view(tab))) : [],
      importOffered: state === 'ready' && importOffered,
    };
  }

  async open(url: string, opener: BrowserOpener): Promise<BrowserTabView> {
    return this.#view(await this.#create(url, opener));
  }

  threadTarget(botId: string, threadId: string, threadTitle: string | null): Promise<string> {
    const key = this.#threadKey(botId, threadId);
    let opening = this.#threads.get(key);
    if (!opening) {
      opening = this.#create('about:blank', { kind: 'bot', botId, threadId, threadTitle });
      this.#threads.set(key, opening);
      const attempt = opening;
      void attempt.catch(() => { if (this.#threads.get(key) === attempt) this.#threads.delete(key); });
    }
    return opening.then(tab => tab.id);
  }

  connectedTo(cdp: BrowserCdp | undefined): boolean { return cdp !== undefined && this.#cdp === cdp; }

  dispatch(id: string, target?: BrowserClickTarget): 'person_in_control' | 'tool_failed' | undefined {
    const tab = this.#tabs.get(id);
    if (!tab) return 'tool_failed';
    if (tab.control === 'user') {
      if (tab.target) this.#clickTarget(id);
      return 'person_in_control';
    }
    if (tab.target !== target) this.#clickTarget(id, target);
    return undefined;
  }

  async closeBotTabs(botId: string): Promise<void> {
    await Promise.all([...this.#tabs.values()].filter(tab => tab.opener.kind === 'bot' && tab.opener.botId === botId)
      .map(tab => this.close(tab.id)));
  }

  setControl(id: string, control: BrowserControl): void {
    const tab = this.#tab(id);
    const needsYou = control === 'bot' ? null : tab.needsYou;
    if (tab.control === control && tab.needsYou === needsYou) return;
    tab.control = control;
    tab.needsYou = needsYou;
    if (control === 'user' && tab.target) this.#clickTarget(id);
    this.#notify();
  }

  needsPerson(id: string, reason: string): void {
    const tab = this.#tab(id);
    if (tab.needsYou !== reason) {
      tab.needsYou = reason;
      this.#notify();
    }
    this.setControl(id, 'user');
  }

  #clickTarget(id: string, target?: BrowserClickTarget): void {
    const tab = this.#tabs.get(id);
    if (!tab) return;
    tab.target = target;
    for (const socket of tab.viewers.keys()) this.#sendTarget(socket, target);
  }

  async navigate(id: string, to: BrowserNavigation): Promise<void> {
    const tab = this.#tab(id);
    if (typeof to === 'object') {
      const reply = await this.#send<{ errorText?: string }>(tab, 'Page.navigate', { url: to.url });
      if (reply.errorText) throw new Error('The browser could not load the address');
    } else if (to === 'reload') {
      await this.#send(tab, 'Page.reload');
    } else {
      const history = await this.#history(tab);
      const entry = history.entries[history.currentIndex + (to === 'back' ? -1 : 1)];
      if (entry) await this.#send(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    }
    this.#notify();
  }

  async close(id: string): Promise<void> {
    const tab = this.#tab(id);
    await this.#cdp!.send('Target.closeTarget', { targetId: id });
    await this.#remove(tab);
  }

  async setCookies(cookies: readonly ImportedCookie[]): Promise<void> {
    if (!this.#cdp) throw new Error('The browser is not running');
    await this.#cdp.send('Storage.setCookies', { cookies });
  }

  async clearCookiesAndCache(): Promise<void> {
    const cdp = this.#cdp;
    if (!cdp) return;
    await cdp.send('Storage.clearCookies');
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: [...this.#tabs.keys()][0] ?? (await cdp.send<{ targetInfos: { type: string; targetId: string }[] }>('Target.getTargets'))
        .targetInfos.find(target => target.type === 'page')?.targetId, flatten: true,
    });
    try { await cdp.send('Network.clearBrowserCache', {}, sessionId); }
    finally { await cdp.send('Target.detachFromTarget', { sessionId }); }
  }

  async disconnect(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = undefined;
    this.#startup = undefined;
    this.#origin = null;
    cdp?.close();
    const tabs = [...this.#tabs.values()];
    this.#threads.clear();
    await Promise.all(tabs.map(tab => this.#remove(tab)));
    this.#notify();
  }

  async shutdown(): Promise<void> {
    await this.disconnect();
    if (this.#viewer) await (await this.#viewer).close();
  }

  async #create(url: string, opener: BrowserOpener): Promise<Tab> {
    const cdp = this.#cdp;
    await this.#startup;
    if (!cdp || this.#cdp !== cdp) throw new Error('Chrome is disconnected');
    const { targetId: id } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', background: true });
    try {
      const { sessionId: session } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: id, flatten: true });
      const tab: Tab = {
        id, opener, session, control: opener.kind === 'bot' ? 'bot' : 'idle', needsYou: null,
        viewers: new Map(), stream: Promise.resolve(), input: Promise.resolve(),
      };
      this.#tabs.set(id, tab);
      if (url !== 'about:blank') await this.navigate(id, { url });
      this.#notify();
      return tab;
    } catch (error) {
      await cdp.send('Target.closeTarget', { targetId: id }).finally(() => {
        const tab = this.#tabs.get(id);
        if (tab) return this.#remove(tab);
      });
      throw error;
    }
  }

  #remove(tab: Tab): Promise<void> {
    if (tab.removing) return tab.removing;
    this.#tabs.delete(tab.id);
    const { opener } = tab;
    if (opener.kind === 'bot' && opener.threadId !== null) this.#threads.delete(this.#threadKey(opener.botId, opener.threadId));
    for (const socket of tab.viewers.keys()) socket.close();
    tab.viewers.clear();
    this.#notify();
    return tab.removing = tab.input.then(async () => {
      if (tab.uploadDir) await rm(tab.uploadDir, { recursive: true, force: true });
    });
  }

  #notify(): void {
    if (this.#hintPending) return;
    this.#hintPending = true;
    queueMicrotask(() => {
      this.#hintPending = false;
      this.#changed();
    });
  }

  #threadKey(botId: string, threadId: string): string { return JSON.stringify([botId, threadId]); }

  #tab(id: string): Tab {
    const tab = this.#tabs.get(id);
    if (!tab) throw new Error('The browser tab is closed');
    return tab;
  }

  #history(tab: Tab) {
    return this.#send<{ currentIndex: number; entries: { id: number; url: string; title: string }[] }>(tab, 'Page.getNavigationHistory');
  }

  async #view(tab: Tab): Promise<BrowserTabView> {
    const [history, viewer] = await Promise.all([this.#history(tab), this.#viewer!]);
    const page = history.entries[history.currentIndex];
    const address = tab.url ?? page?.url ?? 'about:blank';
    return {
      id: tab.id, url: address === 'about:blank' ? '' : address,
      title: address === 'about:blank' ? '' : tab.title ?? page?.title ?? '',
      opener: tab.opener, control: tab.control, clean: false, needsYou: tab.needsYou,
      canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex + 1 < history.entries.length,
      viewerUrl: viewer.tabUrl(tab.id),
    };
  }

  #send<T>(tab: Tab, method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.#cdp) return Promise.reject(new Error('Chrome disconnected'));
    return this.#cdp.send<T>(method, params, tab.session);
  }

  #frame(socket: ViewerSocket, viewer: Viewer, frame: Frame): void {
    if (!viewer.size) return;
    if (viewer.inFlight) { viewer.pending = frame; return; }
    viewer.inFlight = true;
    viewer.pending = undefined;
    socket.send(frame);
  }

  #sendTarget(socket: ViewerSocket, target?: BrowserClickTarget) { socket.send({ type: 'target', box: target?.box ?? null, label: target?.label ?? '' }); }

  #watch(tab: Tab, socket: ViewerSocket): (message: unknown) => void {
    const viewer: Viewer = { inFlight: false };
    tab.viewers.set(socket, viewer);
    this.#sendTarget(socket, tab.target);
    return value => {
      const parsed = viewerMessage.safeParse(value);
      if (!parsed.success) { socket.send({ type: 'error', message: 'Invalid viewer message.' }); return; }
      const message = parsed.data;
      if (message.type === 'watch') {
        const first = viewer.size === undefined;
        viewer.size = { width: Math.min(message.width, 1920), height: Math.min(message.height, 1080) };
        this.#resizeStream(tab);
        if (first && tab.frame) this.#frame(socket, viewer, tab.frame);
      } else if (message.type === 'ack') {
        if (!viewer.inFlight) return;
        viewer.inFlight = false;
        if (viewer.pending) this.#frame(socket, viewer, viewer.pending);
      } else {
        if (tab.control !== 'user') this.setControl(tab.id, 'user');
        if (message.type === 'takeControl') return;
        tab.input = tab.input.then(() => this.#input(tab, socket, message)).catch(error => {
          socket.send({ type: 'error', message: error instanceof Error ? error.message : 'Browser input failed.' });
        });
      }
    };
  }

  #unwatch(tab: Tab, socket: ViewerSocket): void {
    tab.viewers.delete(socket);
    this.#resizeStream(tab);
  }

  #resizeStream(tab: Tab): void {
    let width = 0;
    let height = 0;
    for (const viewer of tab.viewers.values()) {
      if (!viewer.size) continue;
      width = Math.max(width, viewer.size.width);
      height = Math.max(height, viewer.size.height);
    }
    const previous = tab.streamSize;
    if (previous?.width === width && previous.height === height) return;
    if (previous) this.#stream(tab, 'Page.stopScreencast');
    tab.streamSize = width ? { width, height } : undefined;
    if (width) {
      this.#stream(tab, 'Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    } else tab.frame = undefined;
  }

  #stream(tab: Tab, method: string, params?: Record<string, unknown>): void {
    tab.stream = tab.stream.then(async () => {
      if (this.#tabs.has(tab.id)) await this.#send(tab, method, params);
    }).catch(error => this.#viewerError(error, tab));
  }

  #background(action: Promise<unknown>, tab?: Tab): void { void action.catch(error => this.#viewerError(error, tab)); }

  #viewerError(error: unknown, tab?: Tab): void {
    if (!tab || !this.#tabs.has(tab.id)) return;
    const message = error instanceof Error ? error.message : 'The browser viewer failed.';
    for (const socket of tab.viewers.keys()) socket.send({ type: 'error', message });
  }

  async #input(tab: Tab, socket: ViewerSocket, input: ViewerInput): Promise<void> {
    if (!this.#tabs.has(tab.id)) return;
    switch (input.type) {
      case 'mouse': {
        const { type, eventType, ...params } = input;
        await this.#send(tab, 'Input.dispatchMouseEvent', { ...params, type: eventType });
        break;
      }
      case 'key': {
        const { type, eventType, ...params } = input;
        await this.#send(tab, 'Input.dispatchKeyEvent', { ...params, type: eventType });
        break;
      }
      case 'insert': await this.#send(tab, 'Input.insertText', { text: input.text }); break;
      case 'copy': {
        const { result } = await this.#send<{ result: { value?: string } }>(tab, 'Brain.evaluate', {
          expression: 'getSelection().toString()', returnByValue: true,
        });
        socket.send({ type: 'copy', text: result.value ?? '' });
        break;
      }
      case 'drop': await this.#drop(tab, input.files); break;
    }
  }

  async #drop(tab: Tab, files: Extract<ViewerInput, { type: 'drop' }>['files']): Promise<void> {
    const contents = files.map(file => Buffer.from(file.data, 'base64'));
    if (contents.reduce((total, bytes) => total + bytes.length, 0) > maxFileBytes) throw new Error('Files are too large.');
    const { result } = await this.#send<{ result: { objectId?: string } }>(tab, 'Brain.evaluate', {
      expression: 'document.activeElement?.matches("input[type=file]") ? document.activeElement : null',
    });
    const { objectId } = result;
    if (objectId === undefined) throw new Error('Focus a file input before dropping files.');
    let folder: string | undefined;
    try {
      tab.uploadDir ??= await mkdtemp(path.join(tmpdir(), 'byok-browser-upload-'));
      folder = await mkdtemp(path.join(tab.uploadDir, 'drop-'));
      const paths: string[] = [];
      for (const [index, file] of files.entries()) {
        const dir = path.join(folder, String(index));
        await mkdir(dir, { mode: 0o700 });
        const destination = path.join(dir, file.name);
        await writeFile(destination, contents[index]!, { mode: 0o600, flag: 'wx' });
        paths.push(destination);
      }
      await this.#send(tab, 'DOM.setFileInputFiles', { objectId, files: paths });
    } catch (error) {
      if (folder) await rm(folder, { recursive: true, force: true });
      throw error;
    } finally {
      if (this.#tabs.has(tab.id)) await this.#send(tab, 'Brain.releaseObject', { objectId });
    }
  }
}
