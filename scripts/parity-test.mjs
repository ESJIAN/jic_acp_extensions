// Run from repository root after npm run pack. Set CHROME_PATH for other installations.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import WebSocket from 'ws';
import { JlcAcpBridgeServer } from '../packages/bridge/dist/server.js';
import { discoverSkills, metadata } from '../packages/bridge/dist/skills.js';
import { TelemetryTracker, redactSecrets, flushTelemetry } from '../packages/bridge/dist/telemetry.js';

const telemetryTmp = await mkdtemp(path.resolve('packages/extension/build/test-telemetry-'));
const telemetryFile = path.join(telemetryTmp, 'usage-ops.jsonl');
process.env.JLC_ACP_TELEMETRY_PATH = telemetryFile;

const root = 'packages/extension/';
const html = await readFile(root + 'iframe/index.html', 'utf8');
const zip = await JSZip.loadAsync(await readFile(root + 'build/jlc-acp-agent_v0.3.10.eext'));
assert.deepEqual(await zip.file('iframe/index.html').async('nodebuffer'), await readFile(root + 'iframe/index.html'));
assert.doesNotMatch(html, /0\.3\.[6789]\b/);
assert.doesNotMatch(html, /__\w+_BUNDLE__|<script[^>]+src=|<link[^>]+stylesheet/i);
assert.doesNotMatch(await readFile(root + 'src/ui/styles.css', 'utf8'), /#[a-f0-9]{3,8}\b/i);
assert.deepEqual(metadata("---\r\nname: 'my tool'\r\ndescription: >-\r\n  first\r\n  second\r\n---\r\n"),
  { name: 'my tool', description: 'first second' });
console.log('Package, tokens and frontmatter OK');

const server = new JlcAcpBridgeServer({port: 0, persistConfig: false, enableCliTransport: false,
  defaultConfig: {command: 'codex', args: []}});
await server.start();
assert.equal((await (await fetch('http://127.0.0.1:' + server.addressPort + '/health')).json()).status.bridgeVersion, '0.3.10');
const ws = new WebSocket('ws://127.0.0.1:' + server.addressPort);
async function request(payload, expected) {
  ws.send(JSON.stringify(payload));
  const signal = AbortSignal.timeout(10000);
  for (;;) {
    const [data] = await once(ws, 'message', {signal});
    const msg = JSON.parse(data);
    if (msg.type === expected) return msg;
  }
}
try {
  await once(ws, 'open');
  const {skills, agent} = await request({type: 'hello', role: 'panel'}, 'agent:skills');
  assert.ok(skills.length && skills.every(s => s.name.trim() && s.description.trim() && s.path.endsWith('SKILL.md')));
  assert.equal(new Set(skills.map(s => s.name.toLowerCase())).size, skills.length);
  console.log(agent, skills.length, skills.slice(0, 3).map(s => s.name));
  const config = {command:'codex',args:[]};
  const scan = discoverSkills(config);
  assert.equal(scan, discoverSkills(config));
  assert.notEqual(scan, discoverSkills(config, undefined, true));
  const load = file => request({type:'file:load_local_image', requestId:'test', path:file}, 'file:local_image_loaded');
  const logo = root + 'images/logo.png';
  const reply = await load(pathToFileURL(path.resolve(logo)).href);
  assert.equal(reply.dataUrl, 'data:image/png;base64,' + await readFile(logo, 'base64'));
  assert.equal((await load(path.resolve('package.json'))).ok, false);
  assert.equal((await load(path.resolve('missing.png'))).ok, false);
  const denied = await request({type:'file:open_local', path:path.resolve(root + 'dist/index.js')}, 'agent:log');
  assert.match(denied.text, /Executable file blocked/);
  console.log('Bridge image loader and executable blocking OK');
  const pendingDocs = [];
  server.invokeEdaRpc = () => new Promise(resolve => pendingDocs.push(resolve));
  const select = name => {
    server.latestContext = {document:{documentType:'schematic',name},selectedCount:0,primitives:[]};
    server.maybeRefreshFullDocOnDocChange();
    return server.fullContextInFlight;
  };
  const a = select('A');
  assert.equal(select('A'), a);
  const b = select('B');
  assert.equal(pendingDocs.length, 2);
  const doc = name => ({document:{documentType:'schematic',name}, componentCount:10, netCount:1});
  pendingDocs[1](doc('B'));
  await b;
  pendingDocs[0](doc('A'));
  assert.equal(await a, null);
  select('B');
  assert.equal(server.latestFullContext.document.name, 'B');
  assert.equal(pendingDocs.length, 2);
  console.log('Skill cache, document invalidation and late responses OK');
  let reads = 0;
  server.readCliSelection = async () => { reads++; return server.latestContext; };
  const results = await Promise.all([false,true,true].map(force => server.pollCliSelection(force)));
  assert.equal(reads, 1);
  assert.ok(results.every(result => result === server.latestContext));
  console.log('Simultaneous CLI selection requests coalesced OK');
} finally {
  ws.close();
  await server.close();
}

function mock() {
  window.sent = [];
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { window.socket = this; }
    send(raw) { window.sent.push(JSON.parse(raw)); }
  };
}

async function exercise() {
  const el = id => document.getElementById(id);
  const input = el('inp-prompt');
  const check = (condition, name) => { if (!condition) throw Error(name); };
  const receive = msg => window.socket.onmessage({data: JSON.stringify(msg)});
  const update = update => receive({type:'session:event', payload:{update}});
  const type = text => {
    input.value = text;
    input.dispatchEvent(new Event('input'));
  };
  const key = key => input.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles:true, cancelable:true}));
  const prompts = () => window.sent.filter(m => m.type === 'chat:prompt');
  try {
    const p = {primitiveId:'r', primitiveType:'component', designator:'R1', value:'10k', x:42};
    receive({type:'context:updated', context:{document:{documentType:'pcb'}, primitives:[p, {...p, primitiveId:'s', designator:'R2'}], selectedCount:2}});
    el('chk-attach').checked = true;
    el('chk-full-doc').checked = false;
    type('测试，@r1');
    check(el('mentionPopover').querySelectorAll('button').length === 1, 'mention filter');
    key('Enter');
    check(!prompts().length && input.value.endsWith('@R1·10k '), 'mention Enter');
    receive({type:'agent:skills', agent:'test', skills:[{name:'calc',description:'计算器',path:'D:/skills/SKILL.md'}]});
    type(input.value + '/计算');
    key('Tab');
    check(input.value.endsWith('/calc ') && el('composerContext').children.length === 2, 'skill filter');
    key('Enter');
    const first = prompts()[0];
    check(first.selectionOverride.primitives.length === 2 && first.skills[0].path === 'D:/skills/SKILL.md', 'dedup + skill');
    check(document.querySelectorAll('.msg.user .attached-pill').length >= 3, 'badges');
    receive({type:'session:prompt_finished', promptId:'first'});
    el('chk-attach').checked = false;
    type('@R1');
    key('Enter');
    key('Enter');
    check(prompts()[1].selectionOverride.primitives[0].x === 42 && prompts()[1].attachSelection, 'explicit selection');
    receive({type:'session:prompt_finished', promptId:'second'});
    type('@全局');
    key('Enter');
    key('Enter');
    check(prompts()[2].explicitFullDocument && prompts()[2].attachFullDocument, 'explicit full document');
    type('@R1');
    key('Enter');
    el('composerContext').firstElementChild.click();
    check(!el('composerContext').children.length, 'remove attachment');
    type('/refresh-skills');
    key('Enter');
    check(window.sent.at(-1).type === 'skills:refresh', 'shortcut');
    update({sessionUpdate:'available_commands_update',availableCommands:[{name:'status',description:'状态'}]});
    type('/状态');
    key('Enter');
    check(input.value === '/status ', 'runtime command');
    type('@nomatch');
    key('Enter');
    check(prompts().length === 3, 'no accidental submit');
    key('Escape');
    const text = '![a](file:///D:/a.png) [b](D:\\photo.JPG) [pdf](file:///D:/b.pdf) [bad](javascript:alert(1)) [bad](vbscript:test) ![bad](data:text/html;base64,AAAA) <img src=x onerror=alert(1)> <script>alert(1)</script>';
    update({sessionUpdate:'agent_message_chunk', content:{type:'text', text}});
    update({sessionUpdate:'tool_call', toolCallId:'t', content:[{type:'content',content:{type:'image', mimeType:'image/png',data:'QUJDRA=='}}]});
    receive({type:'session:prompt_finished',promptId:'p'});
    check(document.querySelectorAll('.chat-img-grid img').length === 3, 'gallery');
    check(document.querySelectorAll('.local-file-link').length === 4, 'chips');
    check(!document.querySelector('#chatStream [onerror], #chatStream script, #chatStream a[href], #chatStream [src^="data:text"]'), 'sanitization');
    check(!JSON.stringify(localStorage).includes('QUJDRA=='), 'history');
    document.querySelector('.chat-img-grid button').click();
    el('imgNext').click();
    check(el('imgLightbox').open && el('imgCounter').textContent === '2 / 3', 'preview');
    check(window.sent.filter(m => m.type === 'file:load_local_image').length === 2, 'cache');

    // Permission & ACP Mode parity checks
    receive({
      type: 'bridge:status',
      status: {
        bridgeVersion: '0.3.10',
        port: 49630,
        edaConnected: true,
        edaTransport: 'panel',
        agentState: 'ready',
        autoApprovePermissions: false,
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: '默认模式', description: '标准执行' },
          { id: 'plan', name: '规划模式', description: '仅规划不修改' },
          { id: 'auto', name: '自动模式', description: '自动连续执行' },
        ],
        mcpEnabled: true,
        selectionCount: 0,
      },
    });
    check(!el('btnPermMenu').classList.contains('perm-bypass') && !el('btnPermMenu').classList.contains('perm-plan'), 'neutral shield state');
    check(!el('chk-auto-approve').checked, 'settings auto-approve initially unchecked');
    el('btnPermMenu').click();
    check(el('permPopover').classList.contains('open'), 'permPopover opens');
    check(el('permModesList').querySelectorAll('button').length === 3, 'modes rendered in popover');
    el('permModesList').querySelector('button[data-mode-id="plan"]').click();
    check(window.sent.some(m => m.type === 'agent:set_mode' && m.modeId === 'plan'), 'mode switch sends agent:set_mode');
    receive({ type: 'session:mode_changed', currentModeId: 'plan' });
    check(el('btnPermMenu').classList.contains('perm-plan'), 'plan mode tints shield accent');
    el('btnPermAutoBypass').click();
    check(el('chk-auto-approve').checked && el('btnPermMenu').classList.contains('perm-bypass'), 'bypass syncs checkbox & shield amber');
    check(window.sent.some(m => m.type === 'config:update' && m.config.autoApprovePermissions === true), 'bypass sends config:update');
    el('chk-auto-approve').checked = false;
    el('chk-auto-approve').dispatchEvent(new Event('change'));
    check(!el('btnPermMenu').classList.contains('perm-bypass') && el('btnPermMenu').classList.contains('perm-plan'), 'settings checkbox syncs back to shield');
    receive({
      type: 'session:permission_request',
      payload: {
        requestId: 'p1',
        sessionId: 's1',
        toolCall: { title: 'Test Action', rawInput: { a: 1 } },
        options: [
          { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝本次', kind: 'reject_once' },
        ],
      },
    });
    const permCard = document.querySelector('.perm-card[data-request-id="p1"]');
    check(permCard && permCard.querySelector('.perm-btn-allow') && permCard.querySelector('.perm-btn-reject'), 'perm card buttons');
    permCard.querySelector('.perm-btn-allow').click();
    check(permCard.querySelector('.perm-settled') && permCard.querySelector('.perm-btn-allow').disabled, 'perm card settles disabled');

    const paste = value => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      return !input.dispatchEvent(new ClipboardEvent('paste', {clipboardData, cancelable:true, bubbles:true}));
    };
    const pills = () => [...el('composerContext').querySelectorAll('.web-pill')];
    const url = 'https://www.github.com/team/jic_acp_extensions?sig=%2f%2B&ref=' + 'x'.repeat(300) + '#readme';
    const wiki = 'https://team.feishu.cn/wiki/CG3vw12345678901234567890';
    type('');
    check(!paste('普通文字 https://x.io') && !paste('javascript:alert(1)'), 'native paste');
    check(paste(url) && !input.value && pills()[0].title === url, 'standalone link');
    check(pills()[0].textContent.startsWith('GitHub · jic_acp_extensions'), 'GitHub abbreviation');
    check(paste(url + '\n' + wiki) && pills().length === 2 && !input.value, 'multiple dedup');
    check(pills()[1].textContent.startsWith('飞书 · wiki/CG3vw'), 'wiki abbreviation');
    pills()[1].querySelector('[aria-label]').click();
    check(pills().length === 1, 'remove link');
    key('Enter');
    const payload = prompts().at(-1).text;
    const links = JSON.parse(payload.match(/<web_context>([\s\S]+)<\/web_context>/)[1]);
    check(links.length === 1 && links[0].url === url && links[0].label === 'GitHub · jic_acp_extensions', 'lossless link only');
    const bubble = [...document.querySelectorAll('.msg.user')].at(-1);
    check(!bubble.textContent.includes(url) && bubble.querySelector('.web-pill').title === url && !pills().length, 'compact bubble');
    check(JSON.stringify(localStorage).includes(url), 'persist web links');
    let opened;
    window.open = href => { opened = href; };
    bubble.querySelector('.web-pill').click();
    check(opened === url, 'open link');
    const prose = '参考 ' + url + '，再看 https://x.io。';
    check(paste(prose) && input.value === '参考 [GitHub · jic_acp_extensions]，再看 https://x.io。', 'mixed paste');
    pills()[0].querySelector('[title="还原原链接"]').click();
    check(input.value === prose && !pills().length, 'restore in place');
    type('');
    paste(prose);
    pills()[0].querySelector('[aria-label]').click();
    check(input.value === '参考 ，再看 https://x.io。' && !pills().length, 'remove reference');

    const finish = (stopReason = 'end_turn') => receive({type:'session:prompt_finished', promptId:'busy', stopReason});
    const rows = () => [...el('promptQueueBar').querySelectorAll('.queue-row')];
    const submit = text => { type(text); key('Enter'); };
    const slow = () => {
      submit('/slow testing');
      receive({type:'session:prompt_started',promptId:'busy'});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'slow 1/6'}});
    };
    finish();
    el('imgLightbox').close();
    slow();
    check(!input.disabled && el('btn-cancel').style.display !== 'none', 'busy composer');
    type('first');
    paste(url);
    key('Enter');
    submit('second');
    check(rows().length === 2 && rows()[1].textContent.includes('#2'), 'queue numbering');
    rows()[0].querySelector('[title="移回输入框编辑"]').click();
    check(input.value === 'first' && pills()[0].title === url, 'restore snapshot');
    rows()[0].querySelector('[title="删除"]').click();
    key('Enter');
    submit('second');
    finish();
    check(prompts().at(-1).text.startsWith('first') && prompts().at(-1).text.includes(url) && rows().length === 1, 'drain first');
    finish();
    check(prompts().at(-1).text === 'second' && !rows().length, 'drain second');
    finish();
    slow();
    submit('paused');
    el('btn-cancel').click();
    check(window.sent.at(-1).type === 'prompt:cancel', 'stop');
    finish('cancelled');
    check(rows().length === 1 && prompts().at(-1).text.includes('/slow'), 'manual pause');
    rows()[0].querySelector('button').click();
    check(prompts().at(-1).text === 'paused', 'explicit resume');
    finish();
    slow();
    el('busySendModeBtn').click();
    check(el('busySendMode').value === 'interrupt' && localStorage.getItem('busySendMode') === 'interrupt', 'sync mode');
    type('later');
    input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', altKey:true, bubbles:true}));
    submit('replacement');
    check(window.sent.at(-1).type === 'prompt:cancel' && rows().length === 2, 'interrupt and Alt override');
    finish('cancelled');
    check(prompts().at(-1).text === 'replacement', 'priority replacement');
    finish();
    check(prompts().at(-1).text === 'later', 'preserve queue tail');
    finish();
    el('busySendMode').value = 'queue';
    el('busySendMode').dispatchEvent(new Event('change'));
    check(el('busySendModeBtn').dataset.mode === 'queue', 'settings sync');
    slow();
    submit('tab A');
    el('btnNewTab').click();
    check(!rows().length, 'queue hidden in another tab');
    document.querySelector('#obsTabStrip .obs-tab:not(.active)').click();
    check(rows().length === 1 && rows()[0].textContent.includes('tab A'), 'queue retained by tab');
    el('settingsDrawer').classList.add('open');
    const cancels = () => window.sent.filter(m => m.type === 'prompt:cancel').length;
    const prior = cancels();
    key('Escape');
    check(cancels() === prior, 'drawer consumes Escape');
    key('Escape');
    check(cancels() === prior + 1, 'Escape stops turn');
    finish('cancelled');
    rows()[0].querySelector('[title="删除"]').click();
    slow();
    submit('priority');
    rows()[0].querySelector('button').click();
    check(cancels() === prior + 2, 'queue row interrupts');
    finish('cancelled');
    check(prompts().at(-1).text === 'priority', 'queue row sends');
    finish();
    console.log('Busy queue, edit, stop, interrupt, Alt+Enter and tab isolation OK');

    // Interactive Proposal / Question Choice Selector parity checks
    // 1. Structured ```acp-choices JSON block (single + multi + recommended + custom note + fill input + submit)
    const choiceJson = JSON.stringify({
      title: 'PCB 布局方案确认',
      questions: [
        {
          id: 'q1',
          question: '滤波电容布局采用哪种方案？',
          multi: false,
          recommended: 1,
          options: [
            { label: '方案 A：紧贴芯片电源引脚', description: '高频去耦路径最短' },
            { label: '方案 B：背面电源扇出区', description: '正面走线空间更宽裕' },
          ],
        },
        {
          id: 'q2',
          question: '需要同步执行哪些检查？',
          multi: true,
          options: [
            { label: 'DRC 检查', description: '规则检查' },
            { label: 'ERC 检查', description: '电气检查' },
          ],
        },
      ],
    });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '请先确认：\n\n```acp-choices\n' + choiceJson + '\n```\n' } });
    receive({ type: 'session:prompt_finished', promptId: 'pc1' });
    const cCard = document.querySelector('.choice-card[data-choice-source="acp-choices"]');
    check(cCard, 'acp-choices renders choice-card');
    check(!cCard.closest('.msg.assistant').querySelector('.assistant-body pre'), 'raw acp-choices JSON hidden from markdown body');
    check(cCard.querySelector('.choice-rec-pill'), 'recommended pill rendered');
    check(cCard.querySelector('.choice-multi-badge'), 'multi-select badge rendered');
    // Pre-selected recommended option 0 on q1
    check(cCard.querySelector('.choice-q[data-q-id="q1"] .choice-opt[data-opt-index="0"]').classList.contains('selected'), 'recommended option pre-selected');
    // Switch q1 to option 1, select both on q2, type custom note on q1
    cCard.querySelector('.choice-q[data-q-id="q1"] .choice-opt[data-opt-index="1"]').click();
    cCard.querySelector('.choice-q[data-q-id="q2"] .choice-opt[data-opt-index="0"]').click();
    cCard.querySelector('.choice-q[data-q-id="q2"] .choice-opt[data-opt-index="1"]').click();
    const customInp1 = cCard.querySelector('.choice-q[data-q-id="q1"] .choice-custom-input');
    customInp1.value = '优先保证电源完整性';
    customInp1.dispatchEvent(new Event('input'));
    // Test "填入输入框微调"
    cCard.querySelector('.choice-fill-btn').click();
    check(input.value.includes('我的方案选择：') && input.value.includes('方案 B：背面电源扇出区') && input.value.includes('DRC 检查、ERC 检查') && input.value.includes('优先保证电源完整性'), 'fill-input populates formatted choice prompt');
    // Test "确认并发送"
    const beforeCount = prompts().length;
    cCard.querySelector('.choice-submit-btn').click();
    check(prompts().length === beforeCount + 1, 'submit sends formatted choice prompt');
    check(prompts().at(-1).text.includes('我的方案选择：') && prompts().at(-1).text.includes('方案 B：背面电源扇出区'), 'submitted prompt matches selection');
    check(cCard.classList.contains('is-settled') && cCard.querySelector('.choice-settled-bar'), 'choice card locks into settled state');
    check(JSON.stringify(localStorage).includes('submittedText'), 'settled choice state persisted in localStorage');
    receive({ type: 'session:prompt_finished', promptId: 'pc1_done' });

    // 2. Tool-call ask_question payload
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'ask_1',
      title: 'ask_question',
      status: 'pending',
      rawInput: {
        questions: [
          {
            question: '是否继续自动布线？',
            is_multi_select: false,
            options: ['(Recommended) 继续布线', '仅检查不修改'],
          },
        ],
      },
    });
    receive({ type: 'session:prompt_finished', promptId: 'pc2' });
    const tcCard = document.querySelector('.choice-card[data-choice-source="tool_call"]');
    check(tcCard && tcCard.querySelector('.choice-rec-pill'), 'tool_call ask_question renders choice-card with recommended pill');

    // 3. Automatic Markdown proposal fallback
    update({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: '我整理了以下两个可选方案，请问您倾向采用哪一个？\n\n1. **方案 A**：保持当前双层板结构，成本更低\n2. **方案 B**：升级为四层板，电源完整性和地平面更佳（推荐）\n',
      },
    });
    receive({ type: 'session:prompt_finished', promptId: 'pc3' });
    const mdCard = document.querySelector('.choice-card[data-choice-source="markdown"]');
    check(mdCard && mdCard.querySelectorAll('.choice-opt').length === 2, 'markdown fallback extracts 2 options into choice-card');

    // 4. Malformed acp-choices JSON degrades gracefully without crashing or XSS
    update({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: '测试异常：\n\n```acp-choices\n{ bad json <script>alert(1)</script> }\n```\n\n后续正常文本。',
      },
    });
    receive({ type: 'session:prompt_finished', promptId: 'pc4' });
    const lastAssist = [...document.querySelectorAll('.msg.assistant')].at(-1);
    check(lastAssist && lastAssist.textContent.includes('后续正常文本'), 'malformed acp-choices does not break markdown rendering');
    check(!lastAssist.querySelector('script, [onerror]'), 'malformed acp-choices leaks no XSS');

    // 5. Clipboard image paste, rich-text disambiguation, lightbox, image-only send, queue edit & drain
    const makePngFile = (name = 'snip.png') => {
      const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], name, { type: 'image/png' });
    };
    const waitFor = async (pred, label, maxMs = 2000) => {
      const end = performance.now() + maxMs;
      while (performance.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw Error(label);
    };
    const imgCards = () => [...el('composerImages').querySelectorAll('.composer-img-card')];
    const pasteImage = (file, plain = '') => {
      const dt = new DataTransfer();
      dt.items.add(file);
      if (plain) dt.setData('text/plain', plain);
      return !input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, cancelable: true, bubbles: true }));
    };
    // Rich-text paste with normal multi-word prose MUST NOT hijack image
    type('');
    check(!pasteImage(makePngFile('rich.png'), 'normal copied prose from Word'), 'rich-text paste not hijacked');
    check(!imgCards().length, 'no image card from rich-text paste');
    // Pure image paste renders thumbnail card, enables send button, opens lightbox, and supports remove
    check(pasteImage(makePngFile('first.png')), 'pure image paste intercepted');
    await waitFor(() => imgCards().length === 1, 'composer image card rendered');
    check(!el('btn-send').disabled, 'image-only enables send button');
    imgCards()[0].querySelector('.composer-img-thumb').click();
    check(el('imgLightbox').open, 'composer thumbnail opens lightbox');
    el('imgLightbox').close();
    imgCards()[0].querySelector('.composer-img-remove').click();
    check(!imgCards().length && el('btn-send').disabled, 'remove image clears card and disables empty send');
    // Image-only send transmits ACP image payload and renders inside user chat bubble
    pasteImage(makePngFile('only.png'));
    await waitFor(() => imgCards().length === 1, 'image-only card rendered');
    const beforeImgPrompts = prompts().length;
    el('btn-send').click();
    await waitFor(() => prompts().length === beforeImgPrompts + 1, 'image-only prompt sent');
    const imgPrompt = prompts().at(-1);
    check(Array.isArray(imgPrompt.images) && imgPrompt.images.length === 1 && imgPrompt.images[0].mimeType === 'image/png' && imgPrompt.images[0].data.length > 20, 'chat:prompt carries ACP image data');
    const imgBubble = [...document.querySelectorAll('.msg.user')].at(-1);
    check(imgBubble && imgBubble.querySelector('.user-img-grid img'), 'user bubble renders attached image');
    // Busy queue preserves image attachment across Edit & Drain
    finish();
    slow();
    pasteImage(makePngFile('queued.png'));
    await waitFor(() => imgCards().length === 1, 'queued image card rendered');
    key('Enter');
    await waitFor(() => rows().length === 1 && rows()[0].querySelector('.queue-img-badge'), 'queue row shows image badge');
    rows()[0].querySelector('[title="移回输入框编辑"]').click();
    check(imgCards().length === 1, 'queue edit restores image thumbnail');
    key('Enter');
    finish();
    await waitFor(() => prompts().at(-1).images?.length === 1 && prompts().at(-1).images[0].name === 'queued.png', 'queue drain preserves image attachment');
    finish();
    // Ensure localStorage persistence stays well below quota
    const storedLen = (localStorage.getItem('jlc_acp_sessions_v1') || '').length;
    check(storedLen > 0 && storedLen < 500000, 'localStorage sessions stay bounded with images');

    let frame;
    window.requestAnimationFrame = fn => { frame = fn; return 1; };
    const chunk = (sessionUpdate, text) => {
      update({sessionUpdate, content:{type:'text', text}});
      frame(performance.now());
    };
    chunk('agent_message_chunk', '**PCB** test\n\n'.repeat(150));
    const unchanged = [...document.querySelectorAll('.msg.assistant')].at(-1).querySelector('strong');
    const start = performance.now();
    for (let i = 0; i < 30; i++) chunk('agent_thought_chunk', 'think');
    const elapsed = performance.now() - start;
    receive({type:'session:prompt_finished', promptId:'bench'});
    check(unchanged?.isConnected, 'thought-only frames must preserve the rendered answer');
    document.body.textContent = 'PARITY_OK thought frames ms=' + elapsed.toFixed(3);
  } catch (error) {
    document.body.textContent = 'PARITY_FAILED ' + error.stack;
  }
}

const page = html.replace('<head>', () => '<head><script>(' + mock + ')()</script>')
  .replace(/<\/body>\s*<\/html>\s*$/, () => '<script>(' + String(exercise).replaceAll('</script>', '<\\/script>') + ')()</script></body></html>');
const host = createServer((req, res) => {
  res.setHeader('Content-Type','text/html;charset=UTF-8');
  res.end(page);
});
host.listen(0, '127.0.0.1');
await once(host, 'listening');
const profile = await mkdtemp(path.resolve(root, 'build/test-profile-'));
try {
  const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const {stdout} = await promisify(execFile)(chrome, ['--headless','--disable-background-networking','--no-first-run',
    '--virtual-time-budget=5000',
    '--user-data-dir=' + profile, '--dump-dom', 'http://127.0.0.1:' + host.address().port],
    {timeout:30000,maxBuffer:2e6,windowsHide:true});
  assert.ok(stdout.includes('<body>PARITY_OK'), stdout.slice(-600));
  console.log(stdout.match(/thought frames ms=[\d.]+/)?.[0]);
  console.log('Composer, Markdown, image cache, XSS, history and lightbox OK');
} finally {
  host.close();
  await rm(profile, {recursive:true, maxRetries:5});
}

// Telemetry JSONL writing, ad-hoc script detection, and secret redaction checks
try {
  const tracker = new TelemetryTracker();
  const fakeSk = 'sk-proj-TestSecretKey1234567890';
  const fakeGhp = 'ghp_1234567890abcdefABCDEF';
  const fakeAiza = 'AIzaSyFakeKey1234567890_-abc';
  const fakeBearer = 'Bearer eyJhbGciOiJIUzI1NiJ9.secret';
  tracker.startTurn('sess-test', 'turn-1', `Check PCB using ${fakeSk} and ${fakeGhp}`);
  tracker.handleAcpUpdate('sess-test', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc_adhoc',
    title: 'Run shell script',
    kind: 'execute',
    status: 'completed',
    rawInput: { command: `node -e "console.log('${fakeAiza}')"`, auth: fakeBearer },
  });
  tracker.recordEdaRpc({
    method: 'eda_execute_js',
    params: { code: `return "${fakeSk}";` },
    status: 'completed',
    durationMs: 12,
    sessionId: 'sess-test',
  });
  tracker.endTurn('sess-test', 'completed');

  await flushTelemetry();
  const rawJsonl = await readFile(telemetryFile, 'utf8');
  assert.ok(!rawJsonl.includes(fakeSk), 'sk- secret must be redacted');
  assert.ok(!rawJsonl.includes(fakeGhp), 'ghp_ secret must be redacted');
  assert.ok(!rawJsonl.includes(fakeAiza), 'AIza secret must be redacted');
  assert.ok(!rawJsonl.includes('eyJhbGciOiJIUzI1NiJ9.secret'), 'Bearer token must be redacted');
  assert.match(redactSecrets(`x ${fakeSk} ${fakeGhp} ${fakeAiza} ${fakeBearer}`), /REDACTED/);

  const events = rawJsonl.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 4);
  assert.equal(events[0].event, 'turn_start');
  assert.equal(events[0].version, '0.3.10');
  assert.equal(events[1].event, 'tool_call');
  assert.equal(events[1].isAdhocCode, true);
  assert.equal(events[1].adhocReason, 'raw_script_exec');
  assert.equal(events[2].event, 'eda_rpc');
  assert.equal(events[2].isAdhocCode, true);
  assert.equal(events[2].adhocReason, 'raw_eda_rpc');
  assert.equal(events[3].event, 'turn_end');
  assert.equal(events[3].toolCallCountInTurn, 1);
  console.log('Telemetry JSONL, ad-hoc detection and secret redaction OK');
} finally {
  await rm(telemetryTmp, {recursive:true, maxRetries:5});
}
