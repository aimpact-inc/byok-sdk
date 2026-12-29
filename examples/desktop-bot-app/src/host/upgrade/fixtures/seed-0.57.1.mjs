// Makes the stores of a user of 0.57.1 with the code of 0.57.1. README.md says how to run it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteLocalTaskJournal } from '@byok-sdk/client';
import { botLedgerOptions } from '@byok-sdk/bot-collaboration';
import { createByokServer } from '@byok-sdk/server';
import { HostLedger } from '@byok-sdk/server/execution-core';
import { FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY, financeReportExtensions } from './src/host/genui/finance-assembly.ts';
import { composeReport, patchReport } from './src/host/reports/service.ts';
import { HostStore } from './src/host/store/store.ts';
import { writeRenderedWidget } from './src/host/widgets/service.ts';
import { GOLDEN } from './src/widgets/fixtures.ts';

const out = path.resolve(process.argv[2]);
const at = file => path.join(out, file);
rmSync(out, { recursive: true, force: true });
mkdirSync(at('host'), { recursive: true });
mkdirSync(at('sdk'), { recursive: true });

let clock = 1_700_000_000_000;
const store = HostStore.open(at('host/store.sqlite'), () => clock += 1000);
const must = result => {
  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  return result.value;
};
const caller = (botId, turn, threadId, source = 'bot') => ({ activeTurn: () => ({ id: turn, botId, threadId, source }), inputRoot: () => undefined });
const golden = name => GOLDEN.find(fixture => fixture.name === name);
const widget = (who, name) => must(writeRenderedWidget(store, who, golden(name).args, golden(name).payload, {
  runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY],
})).id;
const report = (who, title) => {
  const id = widget(who, 'w01');
  return must(composeReport({
    schemaVersion: 'dynamic_report.v2', root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: ['section'] },
      { id: 'section', type: 'section', props: { heading: 'Summary' }, children: ['text', 'compare'] },
      { id: 'text', type: 'narrative', props: { markdown: 'Quarterly numbers.', citations: ['s_compare'] } },
      { id: 'compare', type: 'data_block', props: { emphasis: 'primary', sourceId: 's_compare' } },
    ],
    sources: [{ sourceId: 's_compare', kind: 'metric_compare', binding: { widgetId: id } }],
  }, who, financeReportExtensions(store))).id;
};
const say = (action, bot, thread, turn) => {
  store.recordInput(action, bot, thread, `question ${action}`);
  if (turn !== undefined) store.bindInput(action, turn);
};
const end = (turn, bot, thread) => store.recordTurn(
  { id: turn, root: turn, botId: bot, owner: bot, threadId: thread, source: 'user', request: `question ${turn}`, status: 'succeeded', conclusion: 'succeeded' },
  { taskId: `task-${turn}`, text: `answer ${turn}` },
);
const page = (who, title) => must(store.createPage(who, { title, bytes: 1234 }, () => () => {})).pageId;

store.syncDefaultToolsets(['notes'], ['notes', 'calendar']);
const bot = (id, name, more) => ({ id, name, role: `${name} role`, persona: `${name} persona`, model: 'claude:default', ...more });
const admit = () => {};
store.saveBot(bot('main', 'Ada'), admit);
store.saveBot(bot('writer', 'Writer', { preset: 'writer', toolsets: ['notes', 'calendar'], skills: ['briefs'], dreaming: false }), admit);
store.saveBot(bot('retired', 'Retired'), admit);

// The main chat of a Bot: a report in two revisions, one that he has not read, a page in two versions, and buttons.
say('i1', 'main', 'thread-main', 't1');
const r1 = report(caller('main', 't1', 'thread-main', 'user'), 'Results');
end('t1', 'main', 'thread-main');
say('i2', 'main', 'thread-main', 't2');
must(patchReport({ reportId: r1, baseRev: 1, ops: [{ op: 'update_element', elementId: 'root', props: { title: 'Results, corrected' } }] }, caller('main', 't2', 'thread-main', 'user'), financeReportExtensions(store)));
const pressed = widget(caller('main', 't2', 'thread-main', 'user'), 'w18');
const waiting = widget(caller('main', 't2', 'thread-main', 'user'), 'w18');
const press = (id, key) => {
  const [action] = Object.keys(store.widgets('main').find(row => row.id === id).actions);
  store.recordWidgetAction({ botId: 'main', widgetId: id, action, actionKey: key, values: {} });
};
press(pressed, 'press-1');
store.bindInput('press-1', 't3');
press(waiting, 'press-2');
store.recordClear('clear-1', 'main', 'thread-main');
say('i3', 'main', 'thread-main');
say('i4', 'main', 'thread-closed');
store.refuseInput('i4', 'thread_closed');
const p1 = page(caller('main', 't2', 'thread-main', 'user'), 'Calculator');
must(store.updatePage(caller('main', 't4', 'thread-main'), { pageId: p1, baseVersion: 1, note: 'bigger buttons' }, () => ({ ok: true, value: { bytes: 2345, write: () => () => {} } })));

// Another thread of another Bot, and artifacts from before anybody said something there.
say('i5', 'writer', 'thread-work', 't5');
report(caller('writer', 't5', 'thread-work', 'user'), 'Draft');
page(caller('retired', 't6', 'thread-retired'), 'Old page');
widget(caller('retired', 't6', 'thread-retired'), 'w18');
store.recordShots({ botId: 'main', turnId: 't1', cardId: 'card-1' }, [{ step: 0, png: Buffer.from('not a picture'), width: 2, height: 1 }]);

store.saveGroup({ id: 'news', name: 'News', announcement: 'Short answers.' });
store.saveGroup({ id: 'done', name: 'Done', announcement: '' });
store.archiveGroup('done');
const { topicId } = store.recordTopicPost({ groupId: 'news', title: 'Rates', actionId: 'post-1', author: 'user', text: '@Writer rates? #eu', mentions: ['writer'], targets: ['writer'], tags: ['eu'] });
store.recordTopicPost({ topicId, actionId: 'post-2', author: 'writer', text: '@Ada please check', mentions: ['main'], targets: ['main'], tags: [], refSeq: 1 });
store.joinTopic(topicId, 'writer', 'user');
store.recordTopicInput('i5', topicId, 'writer');
store.recordTopicForward('t7', topicId, 'main', 'call', 'post-2');
store.recordTopicDecision({ id: 'q1', topicId, botId: 'writer', kind: 'choice', question: 'Which?', answer: 'Euro', by: 'owner', at: clock });
store.recordTopicFiles(topicId, ['/tmp/rates.csv']);
store.recordHiddenRoot('hidden-1', 'main', 'conflict_check');
store.setConflictCheckAt(clock);
store.setConflictCheckAt(clock, [topicId]);

store.addResource('writer', { id: 'res-1', kind: 'folder', name: 'Notes', path: '/Users/me/Notes', access: 'write' });
store.addResource('writer', { id: 'res-2', kind: 'file', name: 'brief.pdf', path: '/Users/me/brief.pdf', access: 'read' });
for (const provider of ['google', 'microsoft']) {
  store.oauthAccounts(provider).set({ subject: `${provider}-1`, email: `me@${provider}.example`, scopes: 'files', locale: 'en' });
}
store.setBotConnector('writer', 'google_drive', true);
store.setBotConnector('main', 'notion', true);
store.setDriveFolder('writer', 'folder-1');
store.setOneDriveRoot('https://onedrive.example/root');
store.setOneDriveFolder('writer', 'item-1');
store.recordArtifactSave('drive', 'main', { key: 'r1', kind: 'report_pdf', id: 'file-1', url: 'https://drive.example/1', savedAt: clock, rev: 2 });
store.recordArtifactSave('onedrive', 'main', { key: 'g1', kind: 'page_html', id: 'file-2', url: 'https://onedrive.example/2', savedAt: clock, rev: 1 });
store.putCliArtifactSave('feishu', 'account-1', { artifactId: 'r1', format: 'pdf' }, { id: 'remote-1', url: null, rev: 2 });
store.setNotionLocale('en');
store.setNotionRoot('page-root');
store.setNotionBotPage('main', 'page-main');
store.setNotionSaved({ botId: 'main', artifactKey: 'r1', kind: 'report' }, { pageId: 'page-r1', url: 'https://notion.example/r1', rev: 1 });
store.setWechatAccount();
store.updateWechatPoll({ contextToken: 'context-1', cursor: 'cursor-1' });
store.addInboundMcpKey({ keyId: 'key-1', name: 'Editor', salt: 'salt', digest: 'digest', scopes: ['bots:read'], createdAt: clock });
store.recordInboundMcpCall({ at: clock, keyId: 'key-1', keyName: 'Editor', transport: 'http', method: 'initialize', toolName: null, scope: null, outcome: 'ok', httpStatus: 200, durationMs: 3 });
store.setInboundMcpEnabled(true);
store.registerRemotePhone({ phoneId: 'phone-1', signPubHex: 'ab'.repeat(32), label: 'My phone', trustMode: 'qr-pinned', pairedAt: clock });
store.touchRemotePhoneSeen('phone-1', clock);
store.setMobileRemoteEnabled(true);
store.addStandingRule({ botId: null, action: 'send_mail' });
store.setRoutineGrant({
  botId: 'main', routineId: 'routine-1', extensionId: 'news', operationId: 'read', definitionVersion: 1, bindingDigest: 'digest',
  scopeSummary: 'news', effect: 'read', status: 'granted', expectedRevision: 0,
});
store.archiveBot('retired');
store.close();

// The Host with this computer paired to it. Nothing listens on a port.
const productId = 'com.example.upgrade';
const server = createByokServer({ productId, storage: { kind: 'sqlite', path: at('host/server.sqlite') } });
const { code } = await server.pairing.createPairingCode({ productId });
const devicePublicKey = 'A'.repeat(43);
const paired = await server.hono.fetch(new Request('http://127.0.0.1/byok/pair', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ pairingCode: code, deviceName: 'Upgrade', devicePublicKey, machineId: 'c'.repeat(64), expectedDeviceDigest: null }),
}));
if (!paired.ok) throw new Error(await paired.text());
const { deviceId, tenantId } = await paired.json();
await server.close();
new HostLedger(at('host/k8.sqlite'), productId, botLedgerOptions).close();

await new SqliteLocalTaskJournal({ storeDir: at('sdk') }).close();
writeFileSync(at('sdk/device.json'), JSON.stringify({ deviceId, tenantId, devicePublicKey }));
writeFileSync(at('sdk/cursor-0123456789abcdef0123456789abcdef.json'), '{"cursor":42}');

for (const file of ['host/store.sqlite', 'host/server.sqlite', 'host/k8.sqlite', 'sdk/daemon.db']) {
  const db = new DatabaseSync(at(file));
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA page_size = 512; VACUUM; PRAGMA journal_mode = WAL;');
  db.close();
}
