// Claude Code Desktop 本地回归检查。请仅在自己的可信项目上运行。
// 在项目根目录使用 npm test，检查 Windows 发行目录时运行 npm test -- --check-package。
// 不启动 Electron、Claude、MCP 传输或系统浏览器。输入使用合成数据，--check-package 额外只读核对项目现有发行包。
// 代码依赖现有模块接口，若目录或内部组件改名，请更新测试适配器。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const assert = require('node:assert/strict');
const root = path.resolve(process.argv[2] || process.cwd());
if (!fs.existsSync(path.join(root, 'electron', 'claudeBridge.ts'))) {
  console.error('请传入包含 electron/claudeBridge.ts 的项目目录。');
  process.exit(2);
}
const local = createRequire(path.join(root, 'package.json'));
const ts = local('typescript');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-fixture-'));
const read = name => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
const fakeOS = { ...os, tmpdir: () => tmp, homedir: () => tmp };
const fakeElectron = { app: { getPath: () => tmp, isPackaged: false } };
const noSpawn = () => { throw Error('测试不允许调用真实子进程'); };
const fakeProcess = { platform: process.platform, execPath: process.execPath, env: {} };
// 测完一个隔离实例就取消它尚未触发的后台计时器，避免锁文件测试在后续用例中继续重试。
const fixtureTimers=new Set();
function fixtureTimeout(fn,ms,...args){
  const t=setTimeout(()=>{fixtureTimers.delete(t);fn(...args);},ms);
  fixtureTimers.add(t);
  return t;
}
function load(source, stub = {}) {
  const code = ts.transpileModule(source, { compilerOptions: {
    esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
  }}).outputText;
  const exports = {};
  const deps = {
    'node:os': fakeOS, os: fakeOS, electron: fakeElectron,
    'node:child_process': { spawn: noSpawn, spawnSync: noSpawn, execFileSync: noSpawn },
    'child_process': { spawn: noSpawn, spawnSync: noSpawn, execFileSync: noSpawn },
    ...stub
  };
  // 只把明确提供的旧版同步测试替身转换为异步子进程事件。其余调用继续拒绝真实进程。
  const procStub=deps['node:child_process'];
  if(procStub.spawn===noSpawn && procStub.spawnSync && procStub.spawnSync!==noSpawn){
    deps['node:child_process']={...procStub,spawn:(...args)=>{
      const result=procStub.spawnSync(...args);
      const c=childStub();
      queueMicrotask(()=>{
        if(result.error)c.emit('error',result.error);
        if(result.stdout)c.stdout.write(result.stdout);
        if(result.stderr)c.stderr.write(result.stderr);
        c.stdout.end();c.stderr.end();
        c.emit('close',result.status);
      });
      return c;
    }};
  }
  new Function('require', 'exports', '__dirname', 'process', 'setTimeout', 'console', code)(
    id => Object.hasOwn(deps, id) ? deps[id] : local(id), exports, tmp, fakeProcess, fixtureTimeout, Object.create(console)
  );

  return exports;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const doc = load(read('electron/docExport.ts'));
const { applyClaudeEvent } = load(read('src/utils/streamReducer.ts'));
const ui = read('src/App.tsx');
const handlers = {};
class TestMcpServer {
  registerTool(name, spec, handler) { handlers[name] = handler; }
}
const source = read('electron/mcpServer.ts');
const startMain = source.indexOf('async function main()');
assert(startMain > 0, 'MCP 入口已变更，请更新隔离适配器');
load(source.slice(0, startMain), {
  './docExport': doc,
  '@modelcontextprotocol/sdk/server/mcp.js': { McpServer: TestMcpServer }
});
const readText = async (file_path, options = {}) =>
  (await handlers.read_document({file_path, ...options})).content[0].text;
const childStub = () => Object.assign(new EventEmitter(), {
  stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
});
let lastLaunch, child, spawned = 0, lookups = 0;
const bridge = load(read('electron/claudeBridge.ts'), {
  'node:child_process': {
    spawn: (_bin,args,options) => { lastLaunch={args,env:options.env}; spawned++; child = childStub(); return child; },
    execFileSync: () => { lookups++; return 'fake version'; }
  }
});
const request = {sessionId:'test', messageId:'msg', cwd:tmp, prompt:'test', permissionMode:'plan'};
const good = { type:'result', subtype:'success', is_error:false, result:'ok' };
function simulate(records, code = 0, stop = false) {
  const events = [];
  const r = bridge.startClaudeRun(request, process.execPath, e => events.push(e));
  assert(r.ok, '测试启动失败');
  for (const entry of records) child.stdout.write(JSON.stringify(entry) + '\n');
  if (stop) bridge.abortAllRuns();
  child.stdout.end();
  child.emit('close', code);
  const exit = events.at(-1);
  assert.equal(exit.kind, 'exit');
  return exit;
}
test('目录丢失时拒绝启动', () => {
  const before = spawned;
  const r = bridge.startClaudeRun({...request, cwd:path.join(tmp,'absent')}, process.execPath, ()=>{});
  assert(!r.ok && before === spawned, '失效目录仍然派发');
});
test('同一 CLI 连续检测三次只启动一次版本查询', () => {
  for (let i=0; i<3; i++) bridge.detectClaudeBinary(process.execPath);
  assert.equal(lookups, 1);
});
test('正常完成可推进，缺 result、异常退出或 API 失败均不得推进', () => {
  assert.equal(simulate([good]).turnSucceeded, true);
  for (const [items,code] of [[[],0],[[],null],[[good],1],[[{...good,is_error:true}],0]]) {
    assert.equal(simulate(items,code).turnSucceeded, false);
  }
});
test('result 与 close 之间急停，不能判成功', () => {
  const ev = simulate([good],0,true);
  assert(ev.aborted && !ev.turnSucceeded, '急停状态已丢失');
});
test('等待用户决定的工具不能触发自动出队', () => {
  assert(!simulate([{...good, stop_reason:'tool_deferred'}]).turnSucceeded, '等待审批被判为完成');
});
test('错误 result 不得将无回执工具标成 done', () => {
  let state = [{id:'s',messages:[{id:'a',status:'streaming',
    blocks:[{key:'1',type:'tool_use',status:'running',toolUseId:'t'}]}]}];
  for (const ev of [{kind:'result',isError:true},{kind:'exit',turnSucceeded:false,code:1,aborted:false}]) {
    state = applyClaudeEvent(state,{...ev,sessionId:'s',messageId:'a'});
  }
  const m = state[0].messages[0];
  assert(m.status==='error' && m.blocks[0].status!=='done', '任务报错，工具却显示成功');
});
test('同绝对路径连续写 Excel 保留两份', async () => {
  const file = path.join(tmp, 'series.xlsx');
  const save = v => doc.exportExcelFile('a',[{name:'Data',rows:[[v]]}],file);
  const a = save('version-one'), b = save('version-two');
  assert(a.ok && b.ok && a.path!==b.path, '同名文件发生覆盖');
  assert((await readText(a.path)).includes('version-one') && (await readText(b.path)).includes('version-two'));
});
for (const ext of ['docx','pptx']) {
  test('同绝对路径并发导出两份 '+ext+' 不覆盖', async () => {
    const file = path.join(tmp,'race.'+ext);
    const out = await Promise.all(['verA','verB'].map(v => ext==='docx'
      ? doc.exportDocxFile(v,v,file)
      : doc.exportPptxFile(v,[{title:v,bullets:[v]}],'',file)));
    assert(out.every(r=>r.ok), '存在导出失败的任务');
    assert.equal(new Set(out.map(r=>r.path)).size,2,'两次都报成功，却共用一个路径');
    for (const [i,r] of out.entries()) assert((await readText(r.path)).includes(['verA','verB'][i]));
  });
}
test('PDF 生成进程失败时不复用旧文件', async () => {
  const fake = load(read('electron/docExport.ts'),{
    'node:child_process': {spawn:()=>{const c=childStub();setImmediate(()=>c.emit('close',1));return c;}},
    'node:fs': {...fs,existsSync:f=>String(f).endsWith('msedge.exe')||fs.existsSync(f)}
  });
  const f=path.join(tmp,'old.pdf');
  fs.writeFileSync(f,'prior');
  const res=await fake.exportPdfFile('check','example',f);
  assert(!res.ok && fs.readFileSync(f,'utf8')==='prior');
});
test('Excel 第41列可见，第61列要么可见要么明确告知截断', async () => {
  for (const n of [41,61]) {
    const f=path.join(tmp,'wide'+n+'.xlsx');
    const r=doc.exportExcelFile('test',[{name:'Data',rows:[[...Array(n-1).fill('cell'),'LAST_VALUE']]}],f);
    assert(r.ok);
    const text=await readText(r.path);
    assert(text.includes('LAST_VALUE') || (n===61 && text.includes('部分截断')));
  }
});
test('指定不存在的工作表时不返回别的表格内容', async () => {
  const f=path.join(tmp,'sheet.xlsx');
  const r=doc.exportExcelFile('test',[{name:'Alpha',rows:[['ALPHA_ONLY']]}],f);
  assert(r.ok);
  const text=await readText(r.path,{sheet_name:'Beta'});
  assert(!text.includes('ALPHA_ONLY'),'指定 Beta 却返回了 Alpha 数据');
});
test('125 行 Word 表格不得静默丢失尾行', async () => {
  const f=path.join(tmp,'large-table.docx');
  const md='| Row |\n|---|\n'+Array.from({length:125},(_,i)=>'| VALUE_'+(i+1)+' |').join('\n');
  const r=await doc.exportDocxFile('table',md,f);
  assert(r.ok);
  const raw=(await local('mammoth').extractRawText({path:r.path})).value;
  assert(raw.includes('VALUE_125'),'生成的测试表格不完整');
  const text=await readText(r.path);
  assert(text.includes('VALUE_125') || /部分读取|截断|省略/.test(text),'第125行缺失且没有截断提示');
});
test('空工作簿被拒绝时 MCP 返回错误标志', async () => {
  const out=await handlers.export_excel({sheets:[],title:'empty',output_path:path.join(tmp,'empty.xlsx')});
  assert(out.isError===true,'只有文本错误，缺少 isError');
});
test('旧图进入回收区后按入站时间保留', () => {
  const store=load(read('electron/store.ts'));
  const dir=path.join(tmp,'claude-code-desktop','pasted-images');
  fs.mkdirSync(dir,{recursive:true});
  const f=path.join(dir,'synthetic.png');
  fs.writeFileSync(f,'mock');
  const d=new Date(Date.now()-10*86400000);fs.utimesSync(f,d,d);
  store.cleanupUnusedMediaCache([],[]);
  store.autoPruneOldTempCaptures(3);
  assert(fs.readdirSync(path.join(tmp,'claude-code-desktop','.trash')).length===1);
});
test('草稿附件数量不变时也必须保存新附件', async () => {
  const store=load(read('electron/store.ts'));
  const save = id => new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error('保存未返回')),3000);
    store.setSaveErrorHandler(e=>{clearTimeout(deadline);if(e) reject(Error(e));else resolve();});
    store.saveSessions([{id:'draft',title:'test',messages:[],updatedAt:7,
      draftText:'note',draftAttachments:[{id,path:id+'.png'}]}]);
  });
  await save('A');await save('B');
  assert.equal(store.loadSessions()[0].draftAttachments[0].id,'B','重读后仍然是旧附件');
});
test('历史摘要优先保留最近一问一答', () => {
  const fn = ui.slice(ui.indexOf('function buildHistoryRecapForBranch'),ui.indexOf('function formatBytes'));
  const history=load(fn.replace('function buildHistory','export function buildHistory'));
  const text=history.buildHistoryRecapForBranch(Array.from({length:10},(_,i)=>i%2
    ?{role:'assistant',blocks:[{type:'text',text:'response-'+i+'x'.repeat(1630)}]}
    :{role:'user',text:'prompt-'+i+'y'.repeat(1430)}));
  assert(text.includes('prompt-8') && text.includes('response-9'));
});

// 只调用原组件中的状态处理函数。模拟同步 hooks、发消息的 IPC 和托盘事件，不能替代真机端到端测试。
function simulateUI(priv=false,defaultModel='') {
  let hooks=[], cursor=0, emit, action, release;
  const sent=[];
  const useState=init=>{
    const id=cursor++;
    if (!(id in hooks)) hooks[id]=typeof init==='function'?init():init;
    return [hooks[id],(value)=>{hooks[id]=typeof value==='function'?value(hooks[id]):value;}];
  };
  const useRef=v=>useState({current:v})[0];
  const useEffect=f=>{
    if (f.toString().includes('desktopAPI.onMainAction') || f.toString().includes('desktopAPI.onClaudeEvent')) f();
  };
  const window={setTimeout,desktopAPI:{
    onClaudeEvent:f=>emit=f, onMainAction:f=>action=f,
    cleanupPrivateSessionMedia:async()=>{},abortSession:async()=>{},
    captureScreenAttachment:(_,sid)=>new Promise(resolve=>{
      release=()=>resolve({id:'img',path:'private/'+sid+'/demo.png',kind:'image'});
    }),
    sendMessage:async data=>{sent.push(data);return {ok:true};}
  }};
  const from=ui.indexOf('function uid()'),to=ui.indexOf('  if (!ready || !activeSession) {');
  assert(from>0 && to>from,'App 结构已变，请更新模拟组件适配器');
  const body=ui.slice(from,to).replace(/interface MessageItemProps[\s\S]*?(?=export function App\()/,'').replace(/icon: \w+,/g,'icon: null,');
  const app=load(
    "const {window,useState,useCallback,useMemo,useRef,useEffect,useLayoutEffect,flushSync,applyClaudeEvent}=require('mock');\n"+body+
    '\nreturn {sessions,activeSession,setSessions,setSettings,setActiveSessionId,input,setInput,attachments,setAttachments,'+
    'handleCaptureScreen,handleSelectSession,handleDeleteSession,handleSend,handleCycleModel,queuedBySession,handleSendQueuedNow,handlePickFiles,applyWorkspaceFolder,handleAbort,handleResumeQueue,queueStateBySession,runningSessions,handleToggleTrustWorkspace,handleNewSession,handleEditQueuedItem,handleFilesIntake,handleRetryAssistantMessage,executeSlashCommand,handleCommitEditUserMessage,setEditingMsgText,handleToggleTheme,handleToggleFavoriteWorkspace,handleSaveSettings,settings,saveErrorNotice,setSettingsOpen,extraReferencedPaths};}',
    {mock:{window,useState,useCallback:f=>f,useMemo:f=>f(),useRef,useEffect,useLayoutEffect:()=>{},flushSync:fn=>fn(),applyClaudeEvent}});
  const render=()=>{cursor=0;return app.App();};
  const a=render();
  const base={cwd:tmp,model:defaultModel,permissionMode:'plan',messages:[{id:'m',role:'user',text:'old'}]};
  a.setSettings(s=>({...s,defaultModel}));
  a.setSessions([{...base,id:'A',ephemeral:priv},{...base,id:'B'}]);
  a.setActiveSessionId('A');render();
  const finish=(success=true,aborted=false,claudeSessionId=undefined)=>{
    const {runId,sessionId,messageId}=sent.at(-1);
    emit({runId,sessionId,messageId,kind:'result',isError:!success,claudeSessionId});render();
    emit({runId,sessionId,messageId,kind:'exit',aborted,code:success?0:1,turnSucceeded:success});render();
  };
  const earlyExit=()=>{const {runId,sessionId,messageId}=sent.at(-1);
    emit({runId,sessionId,messageId,kind:'exit',code:1,aborted:false,turnSucceeded:false});render();};
  return {api:window.desktopAPI,sent,render,finish,emit,earlyExit,releaseImage:()=>release(),stop:()=>action({kind:'emergency_stop_all'}),
          send:async text=>{await render().handleSend(text);render();}};
}
test('删除私密会话后不把输入内容带入普通会话', () => {
  const h=simulateUI(true), a=h.render();
  a.setInput('private-note');a.setAttachments([{id:'1',path:'fake.png'}]);
  h.render().handleDeleteSession('A');
  const b=h.render();
  assert(b.activeSession.id==='B' && !b.input && !b.attachments.length);
});
test('默认 Pro 切换到 Flash 后实际发出 Flash', async () => {
  const h=simulateUI(false,'deepseek-v4-pro[1m]');
  h.render().handleCycleModel();await h.send('test');
  assert.equal(h.sent[0].model,'deepseek-flash[1m]');
});
test('正常出队一次，保留稍后输入的草稿',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('second');
  h.render().setInput('draft-C');h.render().handleSelectSession('B');h.render();
  h.finish(); await delay(70);
  assert.deepEqual(h.sent.map(e=>e.prompt),['first','second']);
  assert.equal(h.render().sessions.find(s=>s.id==='A').draftText,'draft-C');
});
test('失败后不立即自动发送下一条',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('old');
  h.finish(false);await delay(70);
  assert(h.sent.length===1 && h.render().queuedBySession.A?.length===1);
});
for (const stop of [true,false]) {
  test((stop?'全局急停':'前序任务失败')+'后，普通追问成功不能自动复活旧队列',async()=>{
    const h=simulateUI();
    await h.send('first');await h.send('old');
    if(stop)h.stop();
    h.finish(false,stop);await delay(70);
    await h.send('question');
    if(h.sent.length>1)h.finish();
    await delay(70);
    assert(!h.sent.some(x=>x.prompt==='old'),'未恢复队列，却发出了 old');
  });
}
test('已预约但未派发的消息遵守急停', async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('old');
  h.finish();h.stop();await delay(70);
  assert.equal(h.sent.length,1,'急停后仍有任务派发');
});
test('默认 Flash 队列项不跟随之后的 Pro 切换',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('old');
  h.render().handleCycleModel();h.render();h.finish();await delay(70);
  assert(h.sent.length<2 || !/deepseek-v4-pro/.test(h.sent[1].model),'已入队的项目变成 Pro');
});
test('私密截图完成前切到普通会话，结果不串入普通输入框',async()=>{
  const h=simulateUI(true);
  const pending=h.render().handleCaptureScreen();
  h.render().handleSelectSession('B');h.render();h.releaseImage();await pending;
  const b=h.render();
  assert(b.activeSession.id==='B' && b.attachments.length===0,'私密截图附到了普通会话');
});
test('连续抢占时两条消息均有去向',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('B');await h.send('C');
  for(const key of ['B','C']){
    const ui=h.render(),item=ui.queuedBySession.A?.find(q=>q.text===key);
    if(item)ui.handleSendQueuedNow('A',item);
  }
  h.render();h.finish(false,true);await delay(70);
  const kept=[...h.sent.map(x=>x.prompt),...(h.render().queuedBySession.A||[]).map(q=>q.text)];
  assert(kept.includes('B')&&kept.includes('C'),'至少一条抢占消息消失');
});


// 第四次复查。前 27 项保留旧版断言，新增项包括故障复现、对照和标有【策略】的建议验收条件。
const selectNow=(h,key)=>{
  const a=h.render(),q=a.queuedBySession.A?.find(x=>x.text===key);
  assert(q,'用例准备失败，队列不存在 '+key);
  a.handleSendQueuedNow('A',q);h.render();
};
test('手动恢复冻结队列只发出一次',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('B');
  h.finish(false);await delay(45);
  assert.equal(h.sent.length,1);
  h.render().handleResumeQueue('A');await delay(50);
  assert.deepEqual(h.sent.map(x=>x.prompt),['first','B']);
});
test('启动被拒后，普通追问不能自动带出剩余任务',async()=>{
  const h=simulateUI();
  h.api.sendMessage=async d=>{
    h.sent.push(d);
    return d.prompt==='B'?{ok:false,error:'工作目录不可用'}:{ok:true};
  };
  await h.send('A');await h.send('B');await h.send('C');
  h.finish();await delay(60);
  const r=h.render();
  assert.deepEqual(h.sent.map(x=>x.prompt),['A','B']);
  assert.equal(r.sessions[0].messages.at(-1).status,'error');
  await h.send('D');h.finish();await delay(60);
  assert(!h.sent.some(d=>d.prompt==='C'),'未点恢复，派发尝试顺序为 '+h.sent.map(d=>d.prompt).join(' → '));
});
test('IPC 拒绝 Promise 且未启动时必须结束忙碌状态',async()=>{
  const h=simulateUI();
  h.api.sendMessage=async()=>{throw Error('mock IPC rejected');};
  try{await h.send('first');}catch(e){if(!String(e).includes('mock IPC rejected'))throw e;}
  const a=h.render();
  assert(!a.runningSessions.has('A') && a.sessions[0].messages.at(-1).status!=='streaming',
    '无对应子进程，仍显示运行中');
});
test('插队后旧进程还未退出就全局急停，要保留待发项',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('B');selectNow(h,'B');
  h.stop();h.render();h.finish(false,true);await delay(60);
  const a=h.render();
  assert.equal(h.sent.length,1,'急停后仍发送了 B');
  assert(a.queuedBySession.A?.some(q=>q.text==='B'),'B 未发送，队列也找不到 B');
});
test('插队已预约，20ms 内全局急停，要保留待发项',async()=>{
  const h=simulateUI();
  await h.send('first');await h.send('B');selectNow(h,'B');
  h.finish(false,true);h.stop();await delay(60);
  assert.equal(h.sent.length,1,'急停后仍发送了 B');
  assert(h.render().queuedBySession.A?.some(q=>q.text==='B'),'B 在预约与派发之间丢失');
});
test('暂停 A 不影响已预约的 B 会话下一条',async()=>{
  const h=simulateUI();
  await h.send('A1');await h.send('A2');
  h.render().handleSelectSession('B');h.render();
  await h.send('B1');await h.send('B2');
  assert.equal(h.sent.at(-1).sessionId,'B');
  h.render().handleSelectSession('A');h.render();
  h.finish();h.render().handleAbort();await delay(60);
  const a=h.render();
  assert.equal(a.queueStateBySession.A,'paused');
  assert(h.sent.some(x=>x.sessionId==='B' && x.prompt==='B2'),'无关会话 B2 被撤销，仍留在活跃队列');
});
test('【策略】仅指定 C 插队，原先依赖被中止任务的 B 保持暂停',async()=>{
  const h=simulateUI();
  await h.send('A');await h.send('B');await h.send('C');selectNow(h,'C');
  h.finish(false,true);await delay(60);h.render();
  assert.equal(h.sent.at(-1).prompt,'C','插队未生效');
  h.finish();await delay(60);
  assert(!h.sent.some(x=>x.prompt==='B'),'A 中止，C 完成后 B 自动执行');
});
test('私密截图跨会话完成时仍保存在原草稿',async()=>{
  const h=simulateUI(true);
  const pending=h.render().handleCaptureScreen();
  h.render().handleSelectSession('B');h.render();h.releaseImage();await pending;
  const a=h.render();
  assert.equal(a.sessions.find(s=>s.id==='A').draftAttachments?.[0]?.id,'img');
  assert.equal(a.attachments.length,0);
});
test('私密选文件后在检查路径时切换会话，不得串到普通会话',async()=>{
  const h=simulateUI(true);
  let reply;
  h.api.pickFiles=async()=>['private-test.png'];
  h.api.inspectPaths=()=>new Promise(r=>{reply=r;});
  const pending=h.render().handlePickFiles();await delay(0);
  assert.equal(typeof reply,'function');
  h.render().handleSelectSession('B');h.render();
  reply([{id:'x',path:'private-test.png',kind:'image'}]);await pending;
  const b=h.render();
  assert.equal(b.activeSession.id,'B');
  assert(!b.attachments.length,'私密附件进入普通会话输入框');
});
test('【策略】私密会话切换目录不写全局最近记录',async()=>{
  const h=simulateUI(true), dir=path.join(tmp,'private-path');
  fs.mkdirSync(dir,{recursive:true});
  let saved;
  h.api.saveSettings=async s=>(saved=s);
  await h.render().applyWorkspaceFolder(dir);
  assert.equal(h.render().activeSession.cwd,dir);
  assert(!saved?.recentWorkspaces?.includes(dir),'私密目录写进全局 recentWorkspaces');
});
test('【策略】换到不同项目目录时不直接续接旧项目的 CLI ID',async()=>{
  const h=simulateUI(),dir=path.join(tmp,'different-project');
  fs.mkdirSync(dir,{recursive:true});
  h.api.saveSettings=async x=>x;
  h.render().setSessions(prev=>prev.map(s=>s.id==='A'?{...s,claudeSessionId:'old-id'}:s));
  await h.render().applyWorkspaceFolder(dir);h.render();
  await h.send('check');
  assert(!h.sent.some(x=>x.claudeSessionId==='old-id' && x.cwd===dir),'新 cwd 和旧 sessionId 同时发送');
});

const fsp=require('node:fs/promises');
const storeFor=(dir,stub={})=>load(read('electron/store.ts'),{
  electron:{app:{getPath:()=>dir,isPackaged:false}},
  'node:fs/promises':{...fsp,...stub}
});
const saveFixture=(store,items)=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('保存未返回')),3500);
  store.setSaveErrorHandler(e=>{clearTimeout(timer);resolve(e);});
  store.saveSessions(items);
});
const fixtureSession=(dir,title='test')=>({id:'test-id',cwd:dir,title,messages:[],updatedAt:1});
for(const lock of [false,true]){
  test((lock?'删除遭遇 EBUSY ':'正常删除')+'后不可静默恢复已删会话',async()=>{
    const dir=path.join(tmp,lock?'locked':'unlocked');
    let attempts=0;
    const s=storeFor(dir,{unlink:async f=>{
      attempts++;
      if(lock)throw Object.assign(Error('locked'),{code:'EBUSY'});
      return fsp.unlink(f);
    }});
    assert.equal(await saveFixture(s,[fixtureSession(dir)]),null);
    assert.equal(storeFor(dir).loadSessions().length,1);
    const err=await saveFixture(s,[]);
    assert(attempts>0,'未触发删除');
    const loaded=storeFor(dir).loadSessions();
    assert(err || loaded.length===0,'删除没有报错，重载后会话重新出现');
  });
}
test('退出同步刷新必须覆盖已经开始但尚未落盘的快照',async()=>{
  const dir=path.join(tmp,'in-flight');
  let release,entered=false;
  const gate=new Promise(r=>{release=r;});
  const s=storeFor(dir,{writeFile:async(...args)=>{entered=true;await gate;return fsp.writeFile(...args);}});
  const done=saveFixture(s,[fixtureSession(dir,'latest')]);
  let atFlush;
  try{
    assert(entered,'未触发异步写入');
    s.flushPendingSessionsSync();
    atFlush=storeFor(dir).loadSessions().some(x=>x.title==='latest');
  }finally{release();await done;}
  assert(storeFor(dir).loadSessions().some(x=>x.title==='latest'),'模拟写入释放后也未写入');
  assert(atFlush,'flush 返回时最新记录仍未落盘，放行异步写才出现');
});
test('Excel 第 61 列可以从指定列续读',async()=>{
  const file=path.join(tmp,'col61.xlsx');
  const r=doc.exportExcelFile('large',[{name:'Data',rows:[[...Array(60).fill('earlier'),'COL61']]}],file);
  assert(r.ok);
  const s=await readText(r.path,{start_col:61,max_cols:1});
  assert(s.includes('COL61') && !s.includes('earlier'));
});
test('Excel 空行后按物理行号准确读取第 3 行',async()=>{
  const file=path.join(tmp,'physical.xlsx');
  const r=doc.exportExcelFile('gap',[{name:'Data',rows:[['HEADER'],[],['ALPHA'],['BETA']]}],file);
  assert(r.ok);
  const x=local('xlsx'),wb=x.readFile(r.path),ws=wb.Sheets[wb.SheetNames[0]];
  assert.equal(ws.A3.v,'ALPHA');assert.equal(ws.A4.v,'BETA');
  const s=await readText(r.path,{start_row:3,max_rows:1});
  assert(s.includes('ALPHA') && !s.includes('BETA'),'实际 A3 是 ALPHA，读回 '+(s.includes('BETA')?'A4 的 BETA':'错误内容'));
});
test('Excel 有效区域从 D5 开始时准确读取 D5',async()=>{
  const file=path.join(tmp,'offset.xlsx'),x=local('xlsx'),wb=x.utils.book_new();
  x.utils.book_append_sheet(wb,{'!ref':'D5:E5',D5:{t:'s',v:'D5_CHECK'},E5:{t:'s',v:'OTHER'}},'Data');
  x.writeFile(wb,file);
  assert.equal(x.readFile(file).Sheets.Data.D5.v,'D5_CHECK');
  const s=await readText(file,{start_row:5,start_col:4,max_rows:1,max_cols:1});
  assert(s.includes('D5_CHECK') && !s.includes('OTHER'),'D5 遗漏，'+(s.match(/当前范围：[^\n）]+/)?.[0]||'范围有误'));
});
for(const ext of ['docx','pptx']){
  test('损坏的 '+ext+' 需要返回 MCP isError',async()=>{
    const file=path.join(tmp,'corrupt.'+ext);
    fs.writeFileSync(file,'fixture bad zip');
    const r=await handlers.read_document({file_path:file});
    assert.equal(r.isError,true,'isError='+r.isError+'，正文为 '+r.content[0].text.slice(0,16));
  });
}
test('成功的对话终态不得把未收到回执的工具改为已完成',()=>{
  let state=[{id:'s',messages:[{id:'a',status:'streaming',blocks:[
    {key:'1',type:'tool_use',status:'running',toolUseId:'t',name:'export_excel'}
  ]}]}];
  for(const ev of [{kind:'result',isError:false},{kind:'exit',turnSucceeded:true,code:0,aborted:false}]){
    state=applyClaudeEvent(state,{...ev,sessionId:'s',messageId:'a'});
  }
  assert.notEqual(state[0].messages[0].blocks[0].status,'done','缺回执却显示 done');
});
const toolUse={type:'assistant',message:{id:'a',content:[{type:'tool_use',id:'t',name:'mcp__desktop-toolkit__export_excel',input:{}}]}};
const receipt=error=>({type:'user',message:{content:[{type:'tool_result',tool_use_id:'t',is_error:error,content:error?'导出失败':'output.xlsx'}]}});
test('成功导出并正常退出允许继续',()=>{
  assert.equal(simulate([toolUse,receipt(false),good]).turnSucceeded,true);
});
test('【策略】唯一一次导出明确失败，未重试时不应自动推进后续任务',()=>{
  const out=simulate([toolUse,receipt(true),{...good,result:'未能生成所需文件'}]);
  assert(!out.turnSucceeded,'工具返回 is_error=true，进程退出时 turnSucceeded=true');
});
test('【策略】不完整的 result 对象不应单独作为成功依据',()=>{
  assert(!simulate([{type:'result'}]).turnSucceeded,'只有 type 的 result 被判为成功');
});


// 第五次复查。前 50 项沿用第四次的断言。所有新路径、文档、图片和进程都在夹具内生成或模拟。
async function switchProject(h,label){
  const dir=path.join(tmp,'workspace-'+label);
  fs.mkdirSync(dir,{recursive:true});
  h.api.saveSettings=async s=>s;
  await h.render().applyWorkspaceFolder(dir);
  h.render();
  return dir;
}
test('运行中换目录，迟到的旧终态不得污染新项目',async()=>{
  const h=simulateUI();
  await h.send('original');
  const next=await switchProject(h,'running');
  h.finish(true,false,'old-cli-id'); await h.send('new-project');
  assert(!h.sent.some(x=>x.cwd===next && x.claudeSessionId==='old-cli-id'),
    '新 cwd 收到了旧任务完成时写回的 old-cli-id');
});
test('旧队列手动恢复，不能搭配新项目 CLI ID',async()=>{
  const h=simulateUI();
  await h.send('original');await h.send('queued-in-A');
  h.finish(false);await delay(45);
  const next=await switchProject(h,'resumed');
  await h.send('in-X');
  assert.equal(h.sent.at(-1).cwd,next);
  h.finish(true,false,'new-cli-id');await delay(40);
  h.render().handleResumeQueue('A');await delay(30);
  assert(!h.sent.some(x=>x.cwd===tmp && x.claudeSessionId==='new-cli-id'),
    '恢复旧目录 A 的队列时携带了目录 X 的 new-cli-id');
});
test('换目录产生的暂停也必须覆盖原任务的插队标记',async()=>{
  const h=simulateUI();
  await h.send('original');await h.send('queued-in-A');selectNow(h,'queued-in-A');
  await switchProject(h,'preempt');
  assert.equal(h.render().queueStateBySession.A,'paused');
  h.finish(false,true);await delay(65);
  assert(!h.sent.some(x=>x.prompt==='queued-in-A'),'已标为 paused，旧目录插队项仍自动派发');
});
test('启动被拒后不能由下一次追问激活残留插队项',async()=>{
  const h=simulateUI();
  let respond;
  h.api.sendMessage=async d=>{
    h.sent.push(d);
    if(d.prompt==='A')return new Promise(r=>{respond=r;});
    return {ok:true};
  };
  const pending=h.send('A');h.render();
  await h.send('B');selectNow(h,'B');
  respond({ok:false,error:'mock launch refused'});await pending;
  assert.equal(h.render().queueStateBySession.A,'failed');
  await h.send('D');h.finish();await delay(65);
  assert(!h.sent.some(x=>x.prompt==='B'),'队列 failed 且未点恢复，仍派发 '+h.sent.map(x=>x.prompt).join(' → '));
});
test('对照：未插队时，切目录能暂停普通待发项',async()=>{
  const h=simulateUI();
  await h.send('original');await h.send('queued-in-A');
  await switchProject(h,'normal');h.finish();await delay(65);
  assert(!h.sent.some(x=>x.prompt==='queued-in-A'));
  assert(h.render().queuedBySession.A?.some(x=>x.text==='queued-in-A'));
});
test('【策略】私密会话换目录后不自动带出旧项目历史摘要',async()=>{
  const h=simulateUI(true);
  h.render().setSessions(xs=>xs.map(s=>s.id==='A'?{...s,messages:[{id:'x',role:'user',text:'PRIOR_WORKSPACE_MARKER'}]}:s));h.render();
  const next=await switchProject(h,'private');
  await h.send('new-project');
  assert(!h.sent.some(x=>x.cwd===next && x.prompt.includes('PRIOR_WORKSPACE_MARKER')),
    '发送给新项目的 prompt 仍含旧项目文本');
});

const exportCall=(id,file)=>({type:'assistant',message:{id:'msg-'+id,content:[
  {type:'tool_use',id,name:'mcp__desktop-toolkit__export_excel',
    input:{title:file,output_path:path.join(tmp,file),sheets:[{name:'Data',rows:[[file]]}]}}
]}});
const exportResult=(id,file,error=false)=>({type:'user',message:{content:[
  {type:'tool_result',tool_use_id:id,is_error:error,content:error?'导出失败 '+file:'文件已生成 '+path.join(tmp,file)}
]}});
const attempt=(id,file,error)=>[exportCall(id,file),exportResult(id,file,error)];
test('导出 A 失败后，导出 B 成功不能抵消 A 的失败',()=>{
  const r=simulate([...attempt('a','A.xlsx',true),...attempt('b','B.xlsx',false),good]);
  assert(!r.turnSucceeded,'A.xlsx 未生成，B.xlsx 成功后 turnSucceeded=true');
});
test('对照：同一目标导出失败后明确重试成功，可以继续',()=>{
  const r=simulate([...attempt('a','A.xlsx',true),...attempt('b','A.xlsx',false),good]);
  assert(r.turnSucceeded);
});
test('导出未收到回执，不能自动推进依赖导出的队列',()=>{
  const r=simulate([exportCall('a','A.xlsx'),good]);
  assert(!r.turnSucceeded,'未确认导出仍 turnSucceeded=true');
});
test('对照：两份不同目标各自成功可以继续',()=>{
  assert(simulate([...attempt('a','A.xlsx',false),...attempt('b','B.xlsx',false),good]).turnSucceeded);
});
test('【协议健壮性】不完整的第二条 result 不能抹掉前面的失败',()=>{
  const r=simulate([{...good,subtype:'error_during_execution',is_error:true},{type:'result'}]);
  assert(!r.turnSucceeded,'合成异常双终态覆盖了真实失败状态');
});

const xlsxReadCell=async (label,cell)=>{
  const x=local('xlsx'),wb=x.utils.book_new(),file=path.join(tmp,label+'.xlsx');
  x.utils.book_append_sheet(wb,{'!ref':'A1:A1',A1:cell},'Sheet1');x.writeFile(wb,file);
  const saved=x.readFile(file,{sheetStubs:true}).Sheets.Sheet1.A1;
  assert(saved && saved.v===cell.v,'测试夹具没有保留源单元格');
  const s=await readText(file,{start_row:1,start_col:1,max_rows:1,max_cols:1});
  return {s,saved};
};
test('Excel 隐藏数字格式不能将有值单元格报告为空白',async()=>{
  const {s,saved}=await xlsxReadCell('hidden',{t:'n',v:98765,z:';;;'});
  assert.equal(saved.w,'');
  assert(!s.includes('全为空白') && /98765|隐藏|含值/.test(s),'A1 原值为 98765，工具声称该区域为空白');
});
for(const [label,value,fmt] of [['decimal',123.4567,'0.00'],['percentage',0.000035,'0%']]){
  test('【数值保真】Excel 计算输入保留原值 '+value,async()=>{
    const {s,saved}=await xlsxReadCell(label,{t:'n',v:value,z:fmt});
    assert(s.includes(String(value)),'原值 '+value+' 仅显示为 '+saved.w);
  });
}
test('对照：普通原始值和物理坐标返回正常',async()=>{
  const {s}=await xlsxReadCell('general',{t:'n',v:4321});
  assert(s.includes('R1: 4321'));
});

const simulatedStore=(dir,asyncOverrides={},syncOverrides={})=>load(read('electron/store.ts'),{
  electron:{app:{getPath:()=>dir,isPackaged:false}},
  'node:fs':{...fs,...syncOverrides},'node:fs/promises':{...fsp,...asyncOverrides}
});
const delayedCommit=async (name,step,fn,syncOverrides={})=>{
  const dir=path.join(tmp,'delayed-'+name);
  let release,signal;
  const pending=new Promise(r=>{release=r;});
  const entered=new Promise(r=>{signal=r;});
  const s=simulatedStore(dir,{[step]:async(...a)=>{
    if(String(a[0]).includes('test-id.json')){
      signal();await pending;
    }
    return fsp[step](...a);
  }},syncOverrides);
  const done=saveFixture(s,[fixtureSession(dir,'older')]);
  let deadline;
  const readTitle=()=>storeFor(dir).loadSessions().find(x=>x.id==='test-id')?.title;
  try{
    await Promise.race([entered,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('未拦截目标写入')),2000);})]);
    s.saveSessions([fixtureSession(dir,'latest')]);
    await fn({s,release,done,readTitle});
  }finally{
    clearTimeout(deadline);release();await done;
  }
};
test('对照：旧临时文件尚未写完时，单次刷新保留新版',async()=>{
  await delayedCommit('single','writeFile',async({s,release,done,readTitle})=>{
    s.flushPendingSessionsSync();release();await done;
    assert.equal(readTitle(),'latest');
  });
});
test('旧版 rename 已提交但延迟完成，不应覆盖刷新后的新版',async()=>{
  await delayedCommit('rename','rename',async({s,release,done,readTitle})=>{
    s.flushPendingSessionsSync();
    assert.equal(readTitle(),'latest','刷新未先保存新版');
    release();await done;
    assert.equal(readTitle(),'latest','刷新读到 latest，放行旧 rename 后读回 older');
  });
});
test('退出刷新重复调用应保持最后一次提交的版本',async()=>{
  await delayedCommit('double','writeFile',async({s,release,done,readTitle})=>{
    s.flushPendingSessionsSync();assert.equal(readTitle(),'latest');
    s.flushPendingSessionsSync();release();await done;
    assert.equal(readTitle(),'latest','连续两次 flush 后新版退回旧版');
  });
});
test('刷新遇到 ENOSPC，空间恢复后仍可重试最新快照',async()=>{
  let full=true,attempted=0;
  await delayedCommit('full','writeFile',async({s,release,done,readTitle})=>{
    try{s.flushPendingSessionsSync();}catch(e){if(e.code!=='ENOSPC')throw e;}
    full=false;release();const err=await done;s.flushPendingSessionsSync();
    assert(attempted>0,'未模拟到磁盘写入失败');
    assert.equal(readTitle(),'latest','磁盘恢复后重试没有新版，异步回调为 '+String(err));
  },{writeFileSync:(...args)=>{
    if(full){attempted++;throw Object.assign(Error('fixture disk full'),{code:'ENOSPC'});}
    return fs.writeFileSync(...args);
  }});
});
test('【叠加故障】删除持续受阻且索引损坏，重建也不应复活会话',async()=>{
  const dir=path.join(tmp,'recover-delete');
  const locked=()=>{throw Object.assign(Error('fixture locked'),{code:'EBUSY'});};
  const s=simulatedStore(dir,{unlink:async()=>locked()},{unlinkSync:locked});
  assert.equal(await saveFixture(s,[fixtureSession(dir,'deleted')]),null);
  const error=await saveFixture(s,[]);
  assert(error,'未观察到删除失败');
  const reload=()=>simulatedStore(dir,{}, {unlinkSync:locked}).loadSessions();
  assert.equal(reload().length,0,'完整索引时就发生恢复');
  const index=path.join(dir,'claude-code-desktop','sessions-index.json');
  fs.writeFileSync(index,'{broken');
  assert(!reload().some(x=>x.title==='deleted'),'完整索引会排除已删会话，损坏后扫描又恢复');
});

function inspectLaunch(params){
  const r=bridge.startClaudeRun({...request,...params},process.execPath,()=>{});
  assert(r.ok,'测试桥接拒绝请求');
  const {args,env}=lastLaunch;
  child.stdout.write(JSON.stringify(good)+'\n');child.stdout.end();child.emit('close',0);
  return {args,env};
}
test('主进程判定未信任后，全自动参数会被限制为 acceptEdits',()=>{
  const {args}=inspectLaunch({permissionMode:'bypassPermissions',trustedWorkspace:false});
  assert(!args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--permission-mode')+1],'acceptEdits');
});
test('【策略】入队时处于受限目录，只点信任工作区不应让旧队列升为全自动',async()=>{
  const h=simulateUI();h.api.saveSettings=async s=>s;
  h.render().setSessions(xs=>xs.map(s=>({...s,permissionMode:'bypassPermissions'})));h.render();
  await h.send('A');await h.send('B');
  const before=inspectLaunch(h.sent[0]);
  assert(!before.args.includes('--dangerously-skip-permissions'));
  await h.render().handleToggleTrustWorkspace(tmp);h.render();
  h.finish();await delay(60);
  const next=h.sent.find(x=>x.prompt==='B');
  if(!next){assert(h.render().queuedBySession.A?.some(x=>x.text==='B'),'未派发也未保留旧任务');return;}
  const after=inspectLaunch(next);
  assert(!after.args.includes('--dangerously-skip-permissions'),'旧队列从 acceptEdits 升为 bypassPermissions，用户未再切换权限');
});
test('私密会话进入新建普通会话，私密路径不写入普通历史',async()=>{
  const h=simulateUI(true);
  const target=await switchProject(h,'sensitive');
  h.render().handleNewSession();
  const a=h.render();
  assert(!a.activeSession.ephemeral,'未进入普通模式');
  const dir=path.join(tmp,'new-public');
  const s=storeFor(dir);
  assert.equal(await saveFixture(s,a.sessions),null);
  assert(!storeFor(dir).loadSessions().some(x=>x.cwd===target),'新普通会话继承私密 cwd，持久化后能查到原路径');
});
test('从空白私密会话点击普通新建必须回到普通模式',()=>{
  const h=simulateUI(true);
  h.render().setSessions(xs=>xs.map(s=>({...s,messages:[]})));
  h.render().handleNewSession();
  assert(!h.render().activeSession.ephemeral,'空白私密会话直接被复用');
});

async function privateImageFixture(tool,mode){
  const {env}=inspectLaunch({sessionId:'private-fixture-'+tool+'-'+mode,ephemeral:true});
  const priv=env.CLAUDE_DESKTOP_PRIVATE_DIR;
  assert(priv && priv.startsWith(tmp+path.sep),'私密目录未指向隔离测试区');
  let file;
  const mimics={};
  class FakeServer{registerTool(name,spec,fn){mimics[name]=fn;}}
  const spawnSync=(binary,args,opts)=>{
    if(mode==='process-error' || opts.env.DESKTOP_DST_IMG)return {status:1,stdout:'',stderr:'fixture failed'};
    file=opts.env.DESKTOP_CAPTURE_PATH||opts.env.DESKTOP_CLIP_IMG;
    assert.equal(path.dirname(file),priv);
    fs.writeFileSync(file,mode==='convert-error'?Buffer.alloc(5*1024*1024):Buffer.from('mock picture'));
    return {status:0,stdout:tool==='capture_screen'?'400x300':'KIND:IMAGE\n400x300',stderr:''};
  };
  const saveEnv=fakeProcess.env;
  try{
    fakeProcess.env=env;
    load(source.slice(0,startMain),{
      './docExport':doc,
      '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:FakeServer},
      'node:child_process':{spawnSync,spawn:noSpawn,execFileSync:noSpawn},
      'node:fs':{...fs,unlinkSync:p=>{
        if(p===file && mode==='busy')throw Object.assign(Error('fixture lock'),{code:'EBUSY'});
        return fs.unlinkSync(p);
      }}
    });
    const out=await mimics[tool]({});
    return {text:out.content[0].text,image:out.content.some(b=>b.type==='image'),err:!!out.isError,
      exists:!!(file&&fs.existsSync(file))};
  }finally{fakeProcess.env=saveEnv;}
}
for(const tool of ['capture_screen','read_clipboard']){
  test('对照：私密 '+tool+' 正常返回图像块并清理',async()=>{
    const r=await privateImageFixture(tool,'normal');
    assert(r.image && !r.exists && !r.err,'未正常返回或未清理');
  });
  test('私密 '+tool+' 擦除受阻不能声称已擦除',async()=>{
    const r=await privateImageFixture(tool,'busy');
    assert(!r.exists || !/即时擦除|已擦除|已删除/.test(r.text),'EBUSY 后临时文件仍在，回执却声称已擦除');
  });
  test('私密 '+tool+' 大图转换失败必须如实报告并清理',async()=>{
    const r=await privateImageFixture(tool,'convert-error');
    assert((r.image||r.err)&&!r.exists,'有图像块='+r.image+'，错误标志='+r.err+'，临时文件仍存在='+r.exists);
  });
}
test('剪贴板读取进程异常退出不能等同于剪贴板为空',async()=>{
  const r=await privateImageFixture('read_clipboard','process-error');
  assert(r.err,'子进程退出码 1，回执为 '+r.text);
});

async function pptFixture(){
  const r=await doc.exportPptxFile('Cover',[{title:'First slide',bullets:['MARK_A']},
    {title:'Second slide',bullets:['MARK_B']}],'',path.join(tmp,'slide-fixture.pptx'));
  assert(r.ok,'未生成测试文档');
  return r.path;
}
test('PPT 调换页序后，按实际播放顺序读取第 2 页',async()=>{
  const file=await pptFixture();
  const normal=await readText(file,{start_page:2,end_page:2});
  assert(normal.includes('MARK_A') && !normal.includes('MARK_B'),'未重排的夹具不符合预期');
  const zip=await local('jszip').loadAsync(fs.readFileSync(file));
  const pres='ppt/presentation.xml',before=await zip.file(pres).async('string');
  const ids=before.match(/<p:sldId\b[^>]*\/>/g)||[];
  assert.equal(ids.length,3,'预期 3 张幻灯片');
  const after=before.replace(ids[1],'__SWAP__').replace(ids[2],ids[1]).replace('__SWAP__',ids[2]);
  const rid=ids[2].match(/r:id="([^"]+)"/)[1];
  const rels=await zip.file('ppt/_rels/presentation.xml.rels').async('string');
  assert((rels.match(/<Relationship\b[^>]*>/g)||[]).some(v=>v.includes('Id="'+rid+'"')&&v.includes('slides/slide3.xml')));
  assert.equal(after.match(/<p:sldId\b[^>]*\/>/g)[1],ids[2]);
  zip.file(pres,after);
  const swapped=path.join(tmp,'reordered.pptx');
  fs.writeFileSync(swapped,await zip.generateAsync({type:'nodebuffer'}));
  const page=await readText(swapped,{start_page:2,end_page:2});
  assert(page.includes('MARK_B')&&!page.includes('MARK_A'),'第 2 页指向 slide3.xml 的 MARK_B，工具返回 '+(page.includes('MARK_A')?'MARK_A':'其他内容'));
});
test('PPT 请求超出末页时不应出现倒置范围',async()=>{
  const file=await pptFixture();
  const out=await handlers.read_document({file_path:file,start_page:4,end_page:4});
  assert(out.isError || !/第 4[–-]3 页/.test(out.content[0].text),'三页 PPT 读第 4 页，回执为第 4–3 页');
});


// 用项目的 react-dom 调度真实的状态更新，根节点不渲染视图，仅保留流事件订阅和组件状态。
// 两个用例的区别是同一组事件是否分批提交。没有拉起 Electron。
async function reactQueueProbe(batched,finalTest=false){
  const React=local('react'),{createRoot}=local('react-dom/client'),{flushSync}=local('react-dom');
  const priorWindow=globalThis.window;
  const hostDoc={nodeType:9,addEventListener(){},removeEventListener(){},activeElement:null,body:null};
  const host={nodeType:1,nodeName:'DIV',tagName:'DIV',namespaceURI:'http://www.w3.org/1999/xhtml',
    ownerDocument:hostDoc,addEventListener(){},removeEventListener(){},textContent:''};
  const sent=[];
  let api,emit,readFinal;
  const fakeWindow={requestAnimationFrame:()=>77,cancelAnimationFrame(){},document:hostDoc,HTMLIFrameElement:class {},setTimeout,clearTimeout,desktopAPI:{
    onFinalSnapshot:f=>{readFinal=f;return ()=>{};},
    onClaudeEvent:f=>{emit=f;return ()=>{};},
    saveSettings:async s=>s,
    sendMessage:async d=>{sent.push(d);return {ok:true};}
  }};
  hostDoc.defaultView=fakeWindow;
  const from=ui.indexOf('function uid()'),to=ui.indexOf('  if (!ready || !activeSession) {');
  const body=ui.slice(from,to).replace(/interface MessageItemProps[\s\S]*?(?=export function App\()/,'').replace(/icon: \w+,/g,'icon: null,');
  const stubs={...React,flushSync,useLayoutEffect:()=>{},window:fakeWindow,applyClaudeEvent,
    useEffect:f=>{if(f.toString().includes('desktopAPI.onClaudeEvent')||f.toString().includes('desktopAPI.onFinalSnapshot'))f();}};
  const comp=load("const {window,useState,useCallback,useMemo,useRef,useEffect,useLayoutEffect,flushSync,applyClaudeEvent}=require('mock');\n"+body+
    "\nreturn {activeSession,setSessions,setActiveSessionId,handleSend,applyWorkspaceFolder,setReady,setInput,setQuoteText};}",{mock:stubs});
  function Probe(){api=comp.App();return null;}
  let rootHandle;
  try{
    globalThis.window=fakeWindow;
    rootHandle=createRoot(host);
    flushSync(()=>rootHandle.render(React.createElement(Probe)));
    const dir=path.join(tmp,'react-switch-'+batched);
    fs.mkdirSync(dir,{recursive:true});
    flushSync(()=>{
      api.setSessions([{id:'A',cwd:tmp,permissionMode:'plan',messages:[{id:'m',role:'user',text:'old'}]}]);
      api.setActiveSessionId('A');
    });
    let requestTask;
    flushSync(()=>{requestTask=api.handleSend('previous');});await requestTask;
    assert.equal(sent.length,1);
    if(finalTest){
      const {runId,sessionId,messageId}=sent[0];
      flushSync(()=>{api.setReady(true);api.setInput('last draft');api.setQuoteText('quoted');
        api.setSessions(xs=>[...xs,{id:'private',ephemeral:true,messages:[]}]);
        emit({runId,sessionId,messageId,kind:'block_start',blockType:'text',blockKey:'block'});
      });
      for(const text of ['first','last']){
        emit({runId,sessionId,messageId,kind:'block_delta',deltaType:'text_delta',blockKey:'block',text});
      }
      const snapshot=readFinal();
      assert.equal(snapshot.length,1);
      assert.equal(snapshot[0].draftText,'last draft');
      assert.equal(snapshot[0].draftQuote,'quoted');
      assert.equal(snapshot[0].messages.at(-1).blocks[0].text,'firstlast');
      return;
    }
    flushSync(()=>{requestTask=api.applyWorkspaceFolder(dir);});await requestTask;
    assert.equal(api.activeSession.cwd,dir);
    const {runId,sessionId,messageId}=sent[0];
    const batch=[{kind:'step_start',stepIndex:1},{kind:'result',isError:false,claudeSessionId:'previous-project'},
      {kind:'exit',turnSucceeded:true,aborted:false,code:0}];
    const deliver=event=>emit({...event,runId,sessionId,messageId});
    if(batched)flushSync(()=>batch.forEach(deliver));else for(const event of batch)flushSync(()=>deliver(event));
    const seenID=api.activeSession.claudeSessionId;
    flushSync(()=>{requestTask=api.handleSend('following');});await requestTask;
    assert.equal(sent[1]?.cwd,dir);
    assert(!seenID && !sent[1]?.claudeSessionId,'同批提交结束后新目录的请求携带 '+sent[1]?.claudeSessionId);
  }finally{
    if(rootHandle)rootHandle.unmount();await delay(5);
    if(priorWindow===undefined)delete globalThis.window;else globalThis.window=priorWindow;
  }
}
for(const batched of [false,true]){
  test('React 真实状态更新，换目录后'+(batched?'同批':'分批')+'处理旧任务终态',()=>reactQueueProbe(batched));
}


for(const priv of [true,false]){
 test((priv?'私密':'普通')+'切换目录后重试首条新消息',async()=>{
    const h=simulateUI(priv);
    await h.send('PROJECT_A_SECRET');h.finish();
    const dest=await switchProject(h,priv?'private-new':'normal-new');
    await h.send('NEW_MESSAGE');h.finish();
    assert.equal(h.sent.at(-1).prompt,'NEW_MESSAGE');
    h.render().handleRetryAssistantMessage(h.sent.at(-1).messageId);
    await delay(55);
    assert.equal(h.sent.length,3);
    assert.equal(h.sent.at(-1).cwd,dest);
    assert(!h.sent.at(-1).prompt.includes('PROJECT_A_SECRET'),'新目录重试混入了旧目录摘要');
 });
}
test('私密旧队列恢复只应使用原目录历史',async()=>{
  const h=simulateUI(true);
  await h.send('original');await h.send('old item');h.finish(false);
  await switchProject(h,'new');
  await h.send('PROJECT_X_SECRET');h.finish();await delay(45);
  h.render().handleResumeQueue('A');await delay(45);
  assert.equal(h.sent.at(-1).cwd,tmp);
  assert(!h.sent.at(-1).prompt.includes('PROJECT_X_SECRET'),'派往旧目录的队列文本含新目录的私密摘要');
});
test('冻结时手动插队不能只中止当前运行却不发目标项',async()=>{
  const h=simulateUI();
  let count=0;
  h.api.abortSession=async()=>count++;
  await h.send('A');await h.send('B');h.finish(false);
  await h.send('D');selectNow(h,'B');h.finish(false,true);await delay(50);
  assert(!count||h.sent.some(x=>x.prompt==='B'),'点击立即发送后，中止当前 D，却没有发出 B');
});

test('点击重试后在 20ms 内按全局急停',async()=>{
  const h=simulateUI();await h.send('do task');h.finish();
  const orig=h.sent.at(-1).messageId;
  h.render().handleRetryAssistantMessage(orig);
  h.stop();await delay(55);
  assert.equal(h.sent.length,1,'重试仍被派发');
});
test('旧目录排队项恢复后重试必须保留实际执行目录',async()=>{
  const h=simulateUI();await h.send('do task');await h.send('build old');h.finish(false);
  const next=await switchProject(h,'manualretry');
  h.render().handleResumeQueue('A');h.render();h.finish();
  assert.equal(h.sent.at(-1).cwd,tmp);
  h.render().handleRetryAssistantMessage(h.sent.at(-1).messageId);await delay(55);
  assert(!h.sent.some(x=>x.cwd===next),'恢复时使用旧目录，重试却切到了新目录');
});
test('截图命令切换会话时提示语应跟随图片',async()=>{
  const h=simulateUI(true);
  const pending=h.render().executeSlashCommand({kind:'screenshot'});
  h.render().handleSelectSession('B');h.render();h.releaseImage();await pending;
  const a=h.render();assert.equal(a.activeSession.id,'B');
  assert(!a.input,'原会话的截图提示语串入普通会话输入框');
});
test('进行中的截图应保护空白会话不被自动回收',async()=>{
  const h=simulateUI(true);
  h.render().setSessions(xs=>xs.map(s=>s.id==='A'?{...s,messages:[]}:s));
  const pending=h.render().handleCaptureScreen();
  h.render().handleSelectSession('B');h.render();h.releaseImage();await pending;
  const a=h.render();assert.equal(a.activeSession.id,'B');
  assert(a.sessions.some(s=>s.id==='A'),'截图期间切换会话，A 被回收');
});



for(const prior of [true,false]){
 test((prior?'已有会话':'新建会话')+'被删除后，迟到的旧 rename 不应将它恢复',async()=>{
   const dir=path.join(tmp,'delete-'+prior);
   let release,entered,block=false;
   const started=new Promise(r=>{entered=r}), gate=new Promise(r=>{release=r});
   const s=simulatedStore(dir,{rename:async(...a)=>{
     if(block && a[1].endsWith('test-id.json')){entered();await gate;}
     return fsp.rename(...a);
   }});
   if(prior)await saveFixture(s,[fixtureSession(dir,'base')]);
   block=true;
   const done=saveFixture(s,[fixtureSession(dir,'older')]);
   await Promise.race([started,done.then(()=>{throw Error('未拦截到目标重命名，请检查适配器');})]);
   s.saveSessions([]);s.flushPendingSessionsSync();
   const during=storeFor(dir).loadSessions();
   release();const callback=await done;s.flushPendingSessionsSync();
   const after=storeFor(dir).loadSessions();
   assert.equal(during.length,0,'刷新删除后仍能看到会话');
   assert(!after.length,'删除刷新后一度为空，重载出现 '+after[0]?.title+'，保存回调 '+callback);
 });
}
test('600ms 退避期间已刷新新版，旧请求重试不得覆盖',async()=>{
 const dir=path.join(tmp,'onretry');
 let attempts=0, entered;
 const first=new Promise(r=>{entered=r});
 const s=simulatedStore(dir,{writeFile:async(...a)=>{
   if(String(a[0]).includes('test-id.json') && ++attempts===1){entered();throw Object.assign(Error('transient fixture'),{code:'EBUSY'});}
   return fsp.writeFile(...a);
 }});
 const done=saveFixture(s,[fixtureSession(dir,'old')]);await Promise.race([first,done.then(()=>{throw Error('未注入 EBUSY');})]);await delay(40);
 s.saveSessions([fixtureSession(dir,'latest')]);s.flushPendingSessionsSync();
 const before=storeFor(dir).loadSessions()[0]?.title;
 const cb=await done;s.flushPendingSessionsSync();
 const after=storeFor(dir).loadSessions()[0]?.title;
 assert.equal(before,'latest');assert.equal(after,'latest','同步刷新后是 latest，旧写重试后变成 '+after+'，回调 '+cb);
});
test('【中断恢复】已写删除记录，更新索引前中断应尊重删除记录',async()=>{
 const dir=path.join(tmp,'sidetomb');
 let release,entered,block=false;
 const started=new Promise(r=>{entered=r}),gate=new Promise(r=>{release=r});
 const s=simulatedStore(dir,{rename:async(...a)=>{
   if(block && a[1].endsWith('sessions-index.json')){entered();await gate;}
   return fsp.rename(...a);
 }});
 await saveFixture(s,[fixtureSession(dir,'deleted')]);block=true;
 const done=saveFixture(s,[]);await Promise.race([started,done.then(()=>{throw Error('未拦截到目标重命名，请检查适配器');})]);
 const copy=path.join(tmp,'relaunch');
 fs.cpSync(dir,copy,{recursive:true});
 release();await done;
 const after=storeFor(copy).loadSessions();
 assert(!after.length,'旧索引的 ids 覆盖了较新的独立删除记录');
});

test('草稿仍在引用的临时截图超过 3 天不能自动清除',async()=>{
 const dir=path.join(tmp,'prune');
 const s=simulatedStore(dir);
 const f=path.join(tmp,'claude-desktop-captures','linked.png');
 fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,'mock');
 const old=new Date(Date.now()-4*86400000);fs.utimesSync(f,old,old);
 await saveFixture(s,[{...fixtureSession(dir,'linked'),draftAttachments:[{id:'linked',path:f}]}]);
 assert.equal(storeFor(dir).loadSessions()[0].draftAttachments[0].path,f);
 s.autoPruneOldTempCaptures(3);
 assert(fs.existsSync(f),'草稿保留了路径，截图被删除');
});
test('消息保存尚未完成，清理不应移走刚发送的附件',async()=>{
 const dir=path.join(tmp,'live');
 const f=path.join(dir,'claude-code-desktop','pasted-images','live.png');
 fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,'mock');
 let release;const gate=new Promise(r=>{release=r});
 const s=simulatedStore(dir,{writeFile:async(...a)=>{await gate;return fsp.writeFile(...a);}});
 const done=saveFixture(s,[{...fixtureSession(dir,'live'),messages:[{id:'a',role:'user',text:'sent',attachments:[{id:'live',path:f}]}]}]);
 const r=s.cleanupUnusedMediaCache(undefined,[]);release();await done;
 assert.equal(storeFor(dir).loadSessions()[0].messages[0].attachments[0].path,f);

 assert(fs.existsSync(f),'已被引用的图片清理后路径失效，清理计数 '+r.removedFiles);
});




const asStream=(id,target)=>{
  const data=exportCall(id,target).message.content[0];
  const str=JSON.stringify(data.input),split=Math.floor(str.length/2);
  return [{type:'message_start',message:{id:'msg-'+id}},
    {type:'content_block_start',index:0,content_block:{...data,input:{}}},
    ...[str.slice(0,split),str.slice(split)].map(partial_json=>({type:'content_block_delta',index:0,
      delta:{type:'input_json_delta',partial_json}})),
    {type:'content_block_stop',index:0},{type:'message_stop'}].map(event=>({type:'stream_event',event}));
};
test('对照：纯流式输入也会区分不同目标的导出失败',()=>{
  const r=simulate([...asStream('sg1','one.xlsx'),exportResult('sg1','one.xlsx',true),
    ...asStream('sg2','two.xlsx'),exportResult('sg2','two.xlsx'),good]);
  assert(!r.turnSucceeded && r.failureReason.includes('one.xlsx'));
});
test('对照：同一流式导出重复收到 assistant 快照，不会多算一次',()=>{
  const r=simulate([...asStream('sg3','sample.xlsx'),...attempt('sg3','sample.xlsx',false),good]);
  assert(r.turnSucceeded);
});
test('同一目标的两次并发导出不能把缺失的回执当作成功',()=>{
  const first=exportCall('early','same.xlsx'),second=exportCall('later','same.xlsx');
  first.message.content[0].input.sheets[0].rows=[['different data']];
  const r=simulate([first,second,exportResult('later','same.xlsx'),good]);
  assert(!r.turnSucceeded,'early 无回执、later 有回执，最终 turnSucceeded=true');
});
test('同一次导出重试补全扩展名，应用与工具应识别相同的文件目标',()=>{
  const f=path.join(tmp,'fixed-name');
  const a=doc.resolveExportDestPath('t','.xlsx',f);
  const b=doc.resolveExportDestPath('t','.xlsx',f+'.xlsx');
  assert.equal(a,b);
  const r=simulate([...attempt('a','fixed-name',true),...attempt('b','fixed-name.xlsx',false),good]);
  assert(r.turnSucceeded,'导出器生成的绝对路径相同，任务仍因第一次失败被拦截');
});
test('CLI 提前关闭输入管道时，写入错误必须由桥接层接收',()=>{
  const events=[];
  const started=bridge.startClaudeRun({...request,prompt:'long'.repeat(20000)},process.execPath,e=>events.push(e));
  assert(started.ok);
  let thrown;
  try{child.stdin.emit('error',Object.assign(Error('fixture EPIPE'),{code:'EPIPE'}));}catch(err){thrown=err;}
  child.stdout.end();child.emit('close',1);
  assert(!thrown,'模拟 stdin EPIPE 没有错误处理器，异常向上抛出');
  assert.equal(events.filter(x=>x.kind==='exit').length,1);
  assert.equal(events.at(-1).turnSucceeded,false);
});


test('Excel 公式没有缓存值时应显示公式或未计算提示',async()=>{
  const x=local('xlsx'),file=path.join(tmp,'no-cache.xlsx'),wb=x.utils.book_new();
  x.utils.book_append_sheet(wb,{'!ref':'A1:A1',A1:{t:'n',f:'2+3'}},'Data');
  x.writeFile(wb,file);
  const z=await local('jszip').loadAsync(fs.readFileSync(file));
  const xml=await z.file('xl/worksheets/sheet1.xml').async('string');
  assert(xml.includes('<f>2+3</f>')&&!xml.includes('<v>'),'夹具需包含公式且未缓存结果');
  const s=await readText(file);
  assert(/2\+3|公式|未计算|无缓存/.test(s)&&!s.includes('全为空白'),'存在公式 2+3，工具却未报告公式或未计算状态');
});
test('PPT 缺少备注关联的页面不能冒用其他页同编号的备注',async()=>{
  const z=await local('jszip').loadAsync(fs.readFileSync(await pptFixture()));
  const rel='ppt/slides/_rels/slide3.xml.rels';
  const relBase='http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const noteRef='<Relationship Id="rId42" Type="'+relBase+'notesSlide" Target="../notesSlides/notesSlide2.xml"/>';
  assert(!(await z.file('ppt/slides/_rels/slide2.xml.rels').async('string')).includes('notesSlide'));
  const updated=(await z.file(rel).async('string')).replace('</Relationships>',noteRef+'</Relationships>');
  assert(updated.includes(noteRef));
  z.file(rel,updated);
  z.file('[Content_Types].xml',(await z.file('[Content_Types].xml').async('string')).replace('</Types>',
    '<Override PartName="/ppt/notesSlides/notesSlide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/></Types>'));
  z.file('ppt/notesSlides/notesSlide2.xml',
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'+
    '<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>NOTE_FOR_3_ONLY</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>');
  z.file('ppt/notesSlides/_rels/notesSlide2.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="'+relBase+'slide" Target="../slides/slide3.xml"/></Relationships>');
  const file=path.join(tmp,'notes.pptx');fs.writeFileSync(file,await z.generateAsync({type:'nodebuffer'}));
  const page=n=>readText(file,{start_page:n,end_page:n});
  assert((await page(3)).includes('NOTE_FOR_3_ONLY'),'目标页未识别到自己的备注');
  assert(!(await page(2)).includes('NOTE_FOR_3_ONLY'),'仅关联第 3 页的备注出现在第 2 页');
});
test('read_document 转码失败时不能报告已返回图像',async()=>{
  const file=path.join(tmp,'fixture-image.png');
  fs.writeFileSync(file,Buffer.alloc(5*1024*1024));
  const out=await handlers.read_document({file_path:file});
  assert(out.isError || out.content.some(b=>b.type==='image'),'只有成功文本，无 image 块且没有 isError');
});

async function previewProbe(tool,mode){
  const {env}=inspectLaunch({sessionId:'v6-preview-'+tool+'-'+mode,ephemeral:true});
  const priv=env.CLAUDE_DESKTOP_PRIVATE_DIR;
  assert(priv && priv.startsWith(tmp+path.sep),'私密目录未指向隔离测试区');
  let file,jpg;
  const mimics={};
  class FakeServer{registerTool(name,spec,fn){mimics[name]=fn;}}
  const spawnSync=(binary,args,opts)=>{
    if(opts.env.DESKTOP_DST_IMG){
      jpg=opts.env.DESKTOP_DST_IMG;
      assert.equal(path.dirname(jpg),priv);
      fs.writeFileSync(jpg,'preview data');
      return {status:mode==='partial'?1:0,stdout:'',stderr:'simulated'};
    }
    file=opts.env.DESKTOP_CAPTURE_PATH||opts.env.DESKTOP_CLIP_IMG;
    assert.equal(path.dirname(file),priv);
    fs.writeFileSync(file,Buffer.alloc(5*1024*1024));
    if(mode==='early')return {status:1,stdout:'',stderr:'failed after write'};
    return {status:0,stdout:tool==='capture_screen'?'400x300':'KIND:IMAGE\n400x300',stderr:''};
  };
  const saveEnv=fakeProcess.env;
  try{
    fakeProcess.env=env;
    load(source.slice(0,startMain),{
      './docExport':doc,
      '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:FakeServer},
      'node:child_process':{spawnSync,spawn:noSpawn,execFileSync:noSpawn},
      'node:fs':{...fs,unlinkSync:p=>{
        if(p===jpg && mode==='busy')throw Object.assign(Error('fixture lock'),{code:'EBUSY'});
        return fs.unlinkSync(p);
      }}
    });
    const out=await mimics[tool]({});
    return {text:out.content[0].text,image:out.content.some(b=>b.type==='image'),err:!!out.isError,
      files:fs.existsSync(priv)?fs.readdirSync(priv):[],jpg:!!jpg};
  }finally{fakeProcess.env=saveEnv;}
}

for(const tool of ['capture_screen','read_clipboard']){
  for(const mode of ['normal','partial','busy']){
    test('私密 '+tool+' 缩放预览清理 '+({normal:'正常',partial:'预览生成后进程报错',busy:'预览文件被占用'}[mode]),async()=>{
      const r=await previewProbe(tool,mode);
      assert(r.jpg,'未经过缩放分支，请核对夹具');
      if(mode==='normal')assert(r.image&&!r.err);
      if(mode==='partial')assert(r.err,'编码失败未报告错误');
      assert(r.files.length===0 || /暂未清理|清理失败|残留/.test(r.text),
        '回执未说明遗留文件，目录内仍有 '+r.files.map(n=>path.extname(n)).join(','));
    });
  }
}
test('私密截屏已有输出后进程异常退出，仍须处理原图',async()=>{
  const r=await previewProbe('capture_screen','early');
  assert(r.err);
  assert(!r.files.length||/暂未清理|清理失败|残留/.test(r.text),'进程返回非零后 PNG 仍在，回执未说明');
});


// 发行包为可选检查。在项目根目录运行 node <脚本> . --check-package。
// 仅比较已有构建成果，不重建、不启动 Electron。
if(process.argv.includes('--check-package')){
  test('发行目录与本地构建的主进程、预加载、MCP 和前端入口一致',()=>{
    const pack=local('@electron/asar'),archive=path.join(root,'release','win-unpacked','resources','app.asar');
    assert(fs.existsSync(archive),'未找到现有 app.asar');
    const mismatched=[];
    const entry=read('dist/index.html');
    const assets=[...entry.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map(m=>'dist/'+m[1]);
    for(const f of ['dist-electron/main.cjs','dist-electron/preload.cjs','dist-electron/snipper-preload.cjs',
      'dist-electron/mcp-server.cjs','dist/index.html',...assets]){
      let packed;
      try{packed=pack.extractFile(archive,path.normalize(f));}catch{mismatched.push(f+' 缺失');continue;}
      if(!packed.equals(fs.readFileSync(path.join(root,f))))mismatched.push(f+' 内容不同');
    }
    assert.equal(mismatched.length,0,mismatched.join('，'));
  });
}

// v7 补测
test('旧版无 executionCwd 的历史换目录前应绑定原始目录',async()=>{
  const h=simulateUI();
  h.render().setSessions(ss=>ss.map(s=>s.id==='A'?{...s,messages:[
    {role:'user',id:'old-user',text:'legacy write request'}, {role:'assistant',id:'old-ai',blocks:[],status:'done'}
  ]}:s));h.render();
  await switchProject(h,'legacy-X');
  h.render().handleRetryAssistantMessage('old-ai');await delay(60);
  assert(!h.sent.some(x=>x.cwd!==tmp),'重试没有 executionCwd 的历史消息时使用了新目录');
});
test('重试旧项目任务时不能删除另一项目的历史却保留其续接 ID',async()=>{
  const h=simulateUI();
  await h.send('task A');const first=h.sent.at(-1).messageId;h.finish(true,false,'CLI-A');
  const next=await switchProject(h,'ghost-X');
  await h.send('task X');h.finish(true,false,'CLI-X');
  assert.equal(h.render().activeSession.claudeSessionId,'CLI-X');
  h.render().handleRetryAssistantMessage(first);await delay(60);
  const s=h.render().activeSession;
  assert(!s||s.cwd!==next||s.messages.some(m=>m.text==='task X')||s.claudeSessionId!=='CLI-X',
    'X 的历史被截断，仍然续接已删除的 X 上下文');
});
test('旧队列项撤回编辑时应保留其执行目录，或阻止跨目录撤回',async()=>{
  const h=simulateUI();
  await h.send('start');await h.send('build-old');h.finish(false);
  const dest=await switchProject(h,'queue-edit');
  h.render().handleEditQueuedItem('A',h.render().queuedBySession.A[0]);h.render();
  await h.render().handleSend();
  assert(!h.sent.some(x=>x.cwd===dest&&x.prompt.includes('build-old')),'撤回编辑后自动改为新项目目录');
});
test('同一导出目标的两个并发调用，一次失败不应由未经重试的成功覆盖',()=>{
  const a=exportCall('parallel-1','same.xlsx'),b=exportCall('parallel-2','same.xlsx');
  b.message.content[0].input.sheets[0].rows=[['B version']];
  const out=simulate([a,b,exportResult('parallel-1','same.xlsx',true),exportResult('parallel-2','same.xlsx',false),good]);
  assert(!out.turnSucceeded,'第二个调用早于第一次失败发起，并非失败后重试');
});
test('急停时无排队项，后续新会话轮次的全新队列应正常推进',async()=>{
  const h=simulateUI();
  await h.send('A');h.stop();h.finish(false,true);
  await h.send('D');await h.send('E');h.finish();await delay(60);
  assert(h.sent.some(x=>x.prompt==='E'),'急停时没有旧队列，但新队列仍然被冻结');
});
test('拖放检查中切会话，不能回收原会话丢掉附件',async()=>{
  const h=simulateUI(true);
  h.render().setSessions(ss=>ss.map(s=>s.id==='A'?{...s,messages:[]}:s));
  let resolveInspect;
  h.api.getPathForFile=()=>path.join(tmp,'mock.png');
  h.api.inspectPaths=()=>new Promise(r=>resolveInspect=r);
  const pending=h.render().handleFilesIntake([{name:'mock.png',type:'image/png'}]);
  h.render().handleSelectSession('B');h.render();
  resolveInspect([{id:'mock',kind:'image',path:path.join(tmp,'mock.png')}]);await pending;
  const x=h.render();
  assert(!x.attachments.length && x.sessions.find(s=>s.id==='A')?.draftAttachments?.length===1,'空白原会话被回收，附件没有回填');
});

test('保存变更不应遗漏只有工作区绑定和相同长度消息内容变化的情况', async()=>{
  const dir=path.join(tmp,'revision-diff'),s=storeFor(dir);
  const value=(id,txt)=>({...fixtureSession(dir),workspaceEpoch:id,recapStartIndex:id,claudeSessionCwd:path.join(dir,'old'+id),
    messages:[{id:'m',role:'assistant',status:'done',blocks:[{type:'text',text:txt}]}]});
  await saveFixture(s,[value(0,'before')]);await saveFixture(s,[value(1,'update')]);
  const value2=storeFor(dir).loadSessions()[0];assert.equal(value2.workspaceEpoch,1);
  assert.equal(value2.messages[0].blocks[0].text,'update');
});
test('启动清理遇到损坏的会话文件，应保留无法核对归属的临时图片',async()=>{
  const dir=path.join(tmp,'prune-corrupt'),s=storeFor(dir);
  const f=path.join(tmp,'claude-desktop-captures','possibly-linked.png');
  fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,'fixture');
  const old=new Date(Date.now()-4*86400000);fs.utimesSync(f,old,old);
  await saveFixture(s,[{...fixtureSession(dir),draftAttachments:[{id:'old',path:f}]}]);
  fs.writeFileSync(path.join(dir,'claude-code-desktop','sessions','test-id.json'),'{broken');
  storeFor(dir).autoPruneOldTempCaptures(3);
  assert(fs.existsSync(f),'会话损坏时自动清理删掉了可能仍在引用的截图');
});
test('等待退出保存时必须等到所有在途写入及更新的快照落盘',async()=>{
  const dir=path.join(tmp,'flush-all');
  let release;
  const gate=new Promise(resolve=>release=resolve);
  const s=storeFor(dir,{writeFile:async(...args)=>{await gate;return fsp.writeFile(...args);}});
  s.saveSessions([fixtureSession(dir,'one')]);let settled=false;
  const done=s.flushPendingSessions().then(result=>{settled=true;return result;});
  s.saveSessions([fixtureSession(dir,'latest')]);await delay(25);
  const tooEarly=settled;release();
  assert.equal(await done,null);assert(!tooEarly);
  assert.equal(storeFor(dir).loadSessions()[0]?.title,'latest');
});
test('退出保存报告 ENOSPC，释放空间后能重试并恢复最新记录',async()=>{
  const dir=path.join(tmp,'exit-failure');
  let full=true;
  const fail=()=>{throw Object.assign(Error('ENOSPC test disk full'),{code:'ENOSPC'});};
  const s=simulatedStore(dir,{
    writeFile:async(...args)=>full?fail():fsp.writeFile(...args)
  },{writeFileSync:(...args)=>full?fail():fs.writeFileSync(...args)});
  s.saveSessions([fixtureSession(dir,'latest')]);
  const first=await s.flushPendingSessions();
  assert.match(first||'',/ENOSPC/);assert.match(s.flushPendingSessionsSync()||'',/ENOSPC/);
  full=false;assert.equal(await s.flushPendingSessions(),null);
  assert.equal(storeFor(dir).loadSessions()[0]?.title,'latest');
});

// 两页临时 PDF，精确的 xref 字节偏移，不依赖外部文件或 Python。
function makePagedPdf() {
  const stream=s=>{
    const content='BT /F1 12 Tf 10 60 Td ('+s+') Tj ET\n';
    return '<< /Length '+content.length+' >>\nstream\n'+content+'endstream';
  };
  const objs=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[6,7].map(n=>'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 100] /Resources << /Font << /F1 5 0 R >> >> /Contents '+n+' 0 R >>'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', stream('FIRST_PAGE'),stream('SECOND_PAGE')
  ];
  let pdf='%PDF-1.4\n',xref='xref\n0 8\n0000000000 65535 f \n';
  objs.forEach((v,i)=>{xref+=String(pdf.length).padStart(10,'0')+' 00000 n \n';pdf+=(i+1)+' 0 obj\n'+v+'\nendobj\n';});
  const file=path.join(tmp,'pagecheck.pdf');
  fs.writeFileSync(file,pdf+xref+'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n'+pdf.length+'\n%%EOF\n');
  return file;
}
function pdfProbe(spawnSync){
  const endpoints={};
  class StubServer{registerTool(n,s,f){endpoints[n]=f;}}
  load(source.slice(0,startMain),{
    './docExport':doc,
    '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:StubServer},
    'node:child_process':{spawnSync,spawn:noSpawn,execFileSync:noSpawn}
  });
  const file_path=makePagedPdf();
  return page=>endpoints.read_document({file_path,start_page:page,end_page:page});
}
const pdfTimeout=()=>({status:null,error:Object.assign(Error('simulated timeout'),{code:'ETIMEDOUT'})});
test('PDF 降级解析仅读指定第 2 页，不能混入第 1 页',async()=>{
  const out=await pdfProbe(pdfTimeout)(2),s=out.content[0].text;
  assert(!out.isError && s.includes('SECOND_PAGE')&&!s.includes('FIRST_PAGE')&&s.includes('降级'),'降级页码异常 '+s.slice(0,130));
});
test('PDF 单次超时后下次仍尝试主解析器',async()=>{
  let calls=0;
  const run=pdfProbe(()=>++calls===1?pdfTimeout():{status:0,stdout:'PRIMARY_RECOVERED'});
  await run(2);const second=await run(2);
  assert(calls===2 && second.content[0].text.includes('PRIMARY_RECOVERED'),'临时超时导致主解析器永久停用');
});
test('PDF 降级读取超出末页时明确越界',async()=>{
  const out=await pdfProbe(pdfTimeout)(3);
  assert(/越界|超出|超出范围/.test(out.content[0].text),'页码超出未反馈实际范围');
});

test('read_document 大 JPEG 缩放失败不能把原始 JPEG 标成 PNG',async()=>{
  const f=path.join(tmp,'large.jpg');
  const bytes=Buffer.alloc(520*1024);bytes[0]=255;bytes[1]=216;bytes[2]=255;fs.writeFileSync(f,bytes);
  const wrap={};
  class Server{registerTool(n,s,f){wrap[n]=f;}}
  load(source.slice(0,startMain),{
    './docExport':doc,
    '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:Server},
    'node:child_process':{spawnSync:()=>({status:1}),spawn:noSpawn,execFileSync:noSpawn}
  });
  const x=await wrap.read_document({file_path:f});
  assert(x.isError||x.content.find(b=>b.type==='image')?.mimeType==='image/jpeg','JPEG MIME 标识与图片字节不符');
});
test('私密 read_document 缩放预览删除受阻需明示，保留用户源文件',async()=>{
  const {env}=inspectLaunch({sessionId:'v7-private-doc',ephemeral:true});
  const orig=fakeProcess.env,priv=env.CLAUDE_DESKTOP_PRIVATE_DIR;
  const file_path=path.join(tmp,'source-image.jpg');
  fs.writeFileSync(file_path,Buffer.alloc(600*1024));
  assert(priv.startsWith(tmp+path.sep));
  let preview;
  try {
    fakeProcess.env=env;
    const x={};
    class Server{registerTool(n,s,f){x[n]=f;}}
    load(source.slice(0,startMain),{
      './docExport':doc,
      '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:Server},
      'node:child_process':{spawnSync:(bin,args,opts)=>{
        preview=opts.env.DESKTOP_DST_IMG;
        assert.equal(path.dirname(preview),priv);
        fs.writeFileSync(preview,'mock jpg');
        return {status:0};
      },spawn:noSpawn,execFileSync:noSpawn},
      'node:fs':{...fs,unlinkSync:p=>{if(p===preview)throw Object.assign(Error('busy'),{code:'EBUSY'});return fs.unlinkSync(p);}}
    });
    const res=await x.read_document({file_path});
    assert(fs.existsSync(file_path),'用户源图被删除');
    assert(preview&&(!fs.existsSync(preview)||/未清理|清理失败/.test(res.content[0].text)),'预览图残留未提示');
  }finally{fakeProcess.env=orig;}
});


test('重试被主进程拒绝，历史、续接 ID 和后续消息应保留，再次重试不能把被替换分支写进摘要',async()=>{
  const h=simulateUI();
  await h.send('RETRY_HEAD');const first=h.sent.at(-1).messageId;h.finish(true,false,'CLI-1');
  await h.send('KEEP_UNTIL_STARTED');h.finish(true,false,'CLI-2');
  const start=h.api.sendMessage;
  h.api.sendMessage=async()=>({ok:false,error:'no CLI'});
  h.render().handleRetryAssistantMessage(first);await delay(60);
  const s=h.render().activeSession;
  assert(s.messages.some(m=>m.id===first)&&s.messages.some(m=>m.text==='KEEP_UNTIL_STARTED'),'启动被拒后原始历史丢失');
  assert.equal(s.claudeSessionId,'CLI-2');
  assert.equal(s.messages.at(-1).status,'error');
  h.api.sendMessage=start;
  h.render().handleRetryAssistantMessage(s.messages.at(-1).id);await delay(60);
  assert.equal(h.sent.length,3);
  assert(!h.sent.at(-1).prompt.includes('KEEP_UNTIL_STARTED'),'第二次重试摘要包含原分支');
  h.finish(true,false,'CLI-3');
  const done=h.render().activeSession;
  assert.equal(done.claudeSessionId,'CLI-3');
  assert(!done.messages.some(m=>m.id===first||m.text==='KEEP_UNTIL_STARTED'));
  assert.equal(done.messages.filter(m=>m.text==='RETRY_HEAD').length,1);
});
test('编辑重发在 CLI 初始化前异常退出，保留原文、已编辑内容和原续接 ID',async()=>{
  const h=simulateUI();
  await h.send('ORIGINAL_TEXT');h.finish(true,false,'CLI-A');
  const msg=h.render().activeSession.messages.find(m=>m.text==='ORIGINAL_TEXT');
  h.render().setEditingMsgText('EDITED_TEXT');
  h.render().handleCommitEditUserMessage(msg);await delay(60);
  assert.equal(h.sent.length,2);
  h.earlyExit();
  const s=h.render().activeSession;
  assert(s.messages.some(m=>m.id===msg.id)&&s.messages.some(m=>m.text==='EDITED_TEXT'),'进程早退丢失原文或编辑内容');
  assert.equal(s.claudeSessionId,'CLI-A');
  assert.equal(s.messages.at(-1).status,'error');
});
test('在 X 重试 A 并启动成功，只替换 A 的目标分支并保留 X 的续接 ID',async()=>{
  const h=simulateUI();
  await h.send('RESTART-A');const first=h.sent.at(-1).messageId;h.finish(true,false,'CLI-A');
  await switchProject(h,'success-X');
  await h.send('KEEP-X');h.finish(true,false,'CLI-X');
  h.render().handleRetryAssistantMessage(first);await delay(60);
  assert.equal(h.sent.length,3);
  h.finish(true,false,'CLI-A-NEW');
  const s=h.render().activeSession;
  assert.equal(s.claudeSessionId,'CLI-X');
  assert(!s.messages.some(m=>m.id===first)&&s.messages.some(m=>m.text==='KEEP-X'));
  assert.equal(s.messages.filter(m=>m.text==='RESTART-A').length,1);
});

test('旧消息只剩分界位置、已无原目录时，不在新工作区重试或拼入私密摘要',async()=>{
  const h=simulateUI(true);
  h.render().setSessions(ss=>ss.map(s=>s.id==='A'?{...s,recapStartIndex:2,prevWorkspaceCwd:undefined,
    messages:[{id:'u',role:'user',text:'UNBOUND-OLD-TEXT'},{id:'a',role:'assistant',status:'done',blocks:[]}]}:s));
  h.render().handleRetryAssistantMessage('a');await delay(60);
  assert.equal(h.sent.length,0,'丢失原工作目录后仍派发');
  await switchProject(h,'after-unknown');
  await h.send('new');
  assert.equal(h.sent.length,1);
  assert(!h.sent.at(-1).prompt.includes('UNBOUND-OLD-TEXT'),'未知目录消息混入了新目录');
});

if(process.argv.includes('--check-package')){
  test('发行版所有构建文件与资源一致，Windows 启动程序中的 ASAR 头校验值匹配',()=>{
    const packedDir=path.join(root,'release','win-unpacked');
    const pack=local('@electron/asar'),archive=path.join(packedDir,'resources','app.asar');
    const expected=require('node:crypto').createHash('sha256').update(pack.getRawHeader(archive).headerString).digest('hex');
    const exe=fs.readFileSync(path.join(packedDir,'Claude Code.exe'));
    // electron-builder 在 PE 资源里写入 compact JSON。校验当前 Windows 构建格式和文件名。
    const record=JSON.stringify({file:'resources\\app.asar',alg:'SHA256',value:expected});
    assert(exe.includes(record),'启动程序与当前 app.asar 头校验值不一致，需核对同一次打包的程序和资源');
    const members=pack.listPackage(archive).map(f=>path.normalize(f).replace(/^[/\\]/,''));
    for(const dir of ['dist','dist-electron','assets']){
      const paths=dir==='assets'
        ? ['claude-agent-v2.ico','claude-flat-icon.ico','fastcap.exe','icon.png'].map(f=>path.join(dir,f))
        : fs.readdirSync(path.join(root,dir),{recursive:true}).map(f=>path.join(dir,f)).filter(f=>fs.statSync(path.join(root,f)).isFile());
      const actual=members.filter(f=>f.startsWith(dir+path.sep)&&!pack.statFile(archive,f).files);
      assert.deepEqual(actual.sort(),paths.sort(),dir+' 的打包文件清单不同');
      for(const f of paths)assert(pack.extractFile(archive,f).equals(fs.readFileSync(path.join(root,f))),f+' 内容不同');
    }
  });
}


// v8 增补

function desktopHost8(){
  const mainCode=read('electron/main.ts');
  const registered={},events=[],starts=[],lookups=[],opened=[],revealed=[];
  let menu,renderCount=0;
  const sender={getURL:()=>require('node:url').pathToFileURL(path.join(tmp,'../dist/index.html')).href,send:(name,event)=>events.push([name,event]),isDestroyed:()=>false};
  sender.mainFrame={url:sender.getURL()};
  const win={webContents:sender,isDestroyed:()=>false,isVisible:()=>true,isFocused:()=>true};
  const invoke=(key,...args)=>registered[key]({sender,senderFrame:sender.mainFrame},...args);
  class MockTray{setToolTip(){}setContextMenu(m){menu=m;}on(){}}
  class MockPdfWindow{
    constructor(){const n=++renderCount;this.webContents={printToPDF:async()=>Buffer.from('printed-'+n),setWindowOpenHandler(){},on(){}};}
    isDestroyed(){return false}destroy(){} async loadURL(){await delay(4)}
  }
  const mocks={
    electron:{app:{...fakeElectron.app,setAppUserModelId(){},on(){},whenReady:()=>new Promise(()=>{}),requestSingleInstanceLock:()=>true},
      shell:{openPath:p=>opened.push(p),showItemInFolder:p=>revealed.push(p)},
      ipcMain:{on(){},handle:(key,fn)=>registered[key]=fn},
      BrowserWindow:MockPdfWindow, Tray:MockTray,Menu:{buildFromTemplate:t=>t},nativeImage:{createFromPath:()=>({isEmpty:()=>false})}},
    './docExport':{...doc,exportPdfFile:async()=>({ok:false,message:'未在本机找到 Microsoft Edge 或 Chrome'}),resolveExportDestPath:(title,ext)=>path.join(tmp,title+ext)},
    './store':{},'./snipper':{},
    './claudeBridge':{abortClaudeRun(){},abortAllRuns(){},abortAllRunsSync(){},
      detectClaudeBinaryAsync:()=>new Promise(resolve=>lookups.push(()=>resolve({found:true,path:'mock'}))),
      startClaudeRun:(q)=>{starts.push(q);return {ok:true}}}
  };
  const save=fakeProcess.argv;fakeProcess.argv=[];
  let host;
  try{
    host=load(mainCode.slice(0,mainCode.indexOf('app.whenReady().then('))+
      '\nexport function setup(win:any){mainWindow=win;currentSettings={};registerIpcHandlers();createSystemTray();}'+
      '\nexport function quitting(value:boolean){quitPending=value;}',mocks);
    host.setup(win);
  }finally{fakeProcess.argv=save;}
  return {invoke,lookups,starts,events,opened,revealed,host,
    send:(id='a',runId='1')=>invoke('claude:sendMessage',{...request,sessionId:id,messageId:'m'+runId,runId}),
    stop:()=>menu.find(m=>m.label?.includes('紧急停止')).click()};
}
for(const mode of ['停止当前会话','全局急停','删除私密会话','开始退出']){
 test('异步查找 CLI 期间'+mode+'，查找完成也不能再启动',async()=>{
   const h=desktopHost8(), result=h.send();
   assert.equal(h.lookups.length,1);
   if(mode==='全局急停')h.stop();
   else if(mode==='开始退出')h.host.quitting(true);
   else await h.invoke(mode==='停止当前会话'?'claude:abort':'attachments:cleanupPrivateMedia','a');
   h.lookups[0]();const response=await result;
   assert.equal(h.starts.length,0,'停止后创建了子进程');
   if(response.ok)assert.equal(h.events.filter(([k,e])=>k==='claude:event'&&e.kind==='exit'&&e.aborted&&e.runId==='1').length,1,'被取消的请求缺少匹配的停止通知');
 });
}
test('中止前一轮后立即重发，旧探测后返回也不能覆盖新任务',async()=>{
 const h=desktopHost8(),old=h.send();
 await h.invoke('claude:abort','a');
 const later=h.send('a','2');h.lookups[1]();await later;
 h.lookups[0]();await old;
 assert.deepEqual(h.starts.map(x=>x.runId),['2']);
});
test('内置 PDF 回退并发导出同名两份，两份内容都还在',async()=>{
 const h=desktopHost8(), results=await Promise.all(['one','two'].map(markdown=>h.invoke('reply:exportPdf',{title:'concurrent',markdown})));
 assert(results.every(r=>r.ok),JSON.stringify(results));assert.notEqual(results[0].path,results[1].path);
 assert.deepEqual(results.map(r=>fs.readFileSync(r.path,'utf8')).sort(),['printed-1','printed-2']);
});
test('首次重试进程提前退出后再次重试，不能把被替换的后续任务带入上下文',async()=>{
 const h=simulateUI();
 await h.send('ORIGINAL');const first=h.sent.at(-1).messageId;h.finish(true,false,'PRE');
 await h.send('OLD_BRANCH_NOT_CONTEXT');h.finish(true,false,'PRE');
 h.render().handleRetryAssistantMessage(first);await delay(55);h.earlyExit();
 assert(h.render().activeSession.messages.some(m=>m.text==='OLD_BRANCH_NOT_CONTEXT'));
 h.render().handleRetryAssistantMessage(h.sent.at(-1).messageId);await delay(55);
 assert.equal(h.sent.length,4);assert(!h.sent.at(-1).prompt.includes('OLD_BRANCH_NOT_CONTEXT'));
 h.finish(true,false,'NEW');
 assert(!h.render().activeSession.messages.some(m=>m.text==='OLD_BRANCH_NOT_CONTEXT'));
});
test('无原项目绑定的相对路径不可意外打开应用目录中同名文件',async()=>{
 const h=desktopHost8();
 const file=path.join(tmp,'no-affiliation.txt');fs.writeFileSync(file,'mock');
 const rel=path.relative(process.cwd(),file);
 await h.invoke('shell:openPath',rel,'');
 assert.equal(h.opened.length,0);
 await h.invoke('shell:openPath',path.basename(file),tmp);
 assert.deepEqual(h.opened,[file]);
});

test('撤销工作区信任后紧接切换主题，不能用旧配置恢复信任',async()=>{
 const h=simulateUI();
 h.api.saveSettings=async s=>{await delay(8);return s};
 await h.render().handleToggleTrustWorkspace(tmp);
 assert(h.render().settings.trustedWorkspaces.includes(tmp));
 const x=h.render();
 await Promise.all([x.handleToggleTrustWorkspace(tmp),x.handleToggleTheme()]);
 assert(!h.render().settings.trustedWorkspaces.includes(tmp));
});
test('设置写入失败必须有提示，后续重试仍能保存',async()=>{
 const h=simulateUI();
 h.api.saveSettings=async()=>{throw Error('ENOSPC')};
 await h.render().handleToggleTrustWorkspace(tmp);
 assert.match(h.render().saveErrorNotice,/ENOSPC/);
 assert(!h.render().settings.trustedWorkspaces?.includes(tmp));
 h.api.saveSettings=async s=>s;
 await h.render().handleToggleTrustWorkspace(tmp);
 assert(h.render().settings.trustedWorkspaces.includes(tmp));
});
test('切换主题前打开的设置页不能把后来撤销的信任重新写回',async()=>{
 const h=simulateUI();
 h.api.saveSettings=async s=>s;h.api.detectBinary=async()=>({found:true});
 await h.render().handleToggleTrustWorkspace(tmp);
 const prior=h.render().settings;
 await h.render().handleToggleTrustWorkspace(tmp);
 await h.render().handleSaveSettings({...prior,theme:'light'});
 assert(!h.render().settings.trustedWorkspaces.includes(tmp));
});
test('手动清理附件时，仍在内存等待保存的正文图片也要列入保护',()=>{
 const h=simulateUI(), x=h.render(), pathToKeep=path.join(tmp,'not-written-yet.png');
 x.setSessions(ss=>ss.map(s=>s.id==='A'?{...s,messages:[{role:'user',id:'temp-img',attachments:[{path:pathToKeep}]}]}:s));
 x.setSettingsOpen(true);
 assert(h.render().extraReferencedPaths.includes(pathToKeep));
});
test('已退出的旧运行迟到的终态不能改写消息和已结算费用',async()=>{
 const h=simulateUI();await h.send('hello');const {sessionId,runId,messageId}=h.sent.at(-1);
 h.finish(true,false,'CLI-DONE');const before=JSON.stringify(h.render().activeSession);
 h.emit({kind:'result',sessionId,runId,messageId,claudeSessionId:'late',isError:true,resultText:'late broken',costUsd:5});
 assert.equal(JSON.stringify(h.render().activeSession),before);
});
test('草稿正文和引用带冒号且等量换附件，退出重载必须保持三个字段一致',async()=>{
  const dir=path.join(tmp,'store-draft-swap'),s=storeFor(dir);
  const value=(draftText,draftQuote,name)=>({...fixtureSession(dir),draftText,draftQuote,draftAttachments:[{id:name,path:path.join(dir,name)}]});
  assert.equal(await saveFixture(s,[value('alpha:beta','gamma','old.png')]),null);
  assert.equal(await saveFixture(s,[value('alpha','beta:gamma','new.png')]),null);
  const result=storeFor(dir).loadSessions()[0];
  assert.equal(result?.draftText,'alpha');
  assert.equal(result?.draftQuote,'beta:gamma');
  assert.equal(result?.draftAttachments[0]?.id,'new.png');
});
test('早期消息等长更改和执行目录更新必须持久化，未变化的会话不重复写',async()=>{
  const dir=path.join(tmp,'store-older-msg');
  let writes=0;
  const s=storeFor(dir,{writeFile:async(file,...args)=>{
    if(String(file).includes('test-id.json.'))writes++;
    return fsp.writeFile(file,...args);
  }});
  const value=key=>({...fixtureSession(dir),messages:[
    {role:'user',id:'old',text:key,executionCwd:path.join(dir,key)},
    {role:'assistant',id:'reply',status:'done',blocks:[{type:'text',text:'same'}]}
  ]});
  for(const name of ['aaa','bbb','bbb'])assert.equal(await saveFixture(s,[value(name)]),null);
  const old=storeFor(dir).loadSessions()[0]?.messages[0];
  assert.equal(old?.text,'bbb');
  assert.equal(old?.executionCwd,path.join(dir,'bbb'));
  assert.equal(writes,2,'重复保存相同会话不应触发磁盘写入');
});
test('设置文件原子替换失败时，旧配置必须原样保留并向调用方报错',()=>{
  const dir=path.join(tmp,'store-settings-rename');
  storeFor(dir).saveSettings({theme:'dark',trustedWorkspaces:[dir]});
  const rootDir=path.join(dir,'claude-code-desktop'), file=path.join(rootDir,'settings.json');
  const before=fs.readFileSync(file);
  const s=simulatedStore(dir,{},{
    renameSync:()=>{throw Object.assign(Error('EBUSY rename test'),{code:'EBUSY'});}
  });
  let thrown;
  try{s.saveSettings({theme:'light'});}catch(e){thrown=e;}
  assert(fs.readFileSync(file).equals(before),'rename 失败后直接覆盖了旧配置');
  assert.match(String(thrown),/EBUSY/);
  assert.deepEqual(fs.readdirSync(rootDir),['settings.json']);
});
test('磁盘满造成临时文件部分写入时，同步和异步保存均清理残片且允许重试',async()=>{
  const dir=path.join(tmp,'store-partial-save'), folder=path.join(dir,'claude-code-desktop','sessions');
  let full=true;
  const fail=()=>{throw Object.assign(Error('ENOSPC test'),{code:'ENOSPC'});};
  const s=simulatedStore(dir,{
    writeFile:async(file,...rest)=>{
      if(full){await fsp.writeFile(file,'partial');fail();}
      return fsp.writeFile(file,...rest);
    }
  },{
    writeFileSync:(file,...rest)=>{
      if(full){fs.writeFileSync(file,'partial');fail();}
      return fs.writeFileSync(file,...rest);
    }
  });
  s.saveSessions([fixtureSession(dir,'retry')]);
  assert.match(await s.flushPendingSessions(),/ENOSPC/);
  assert.match(s.flushPendingSessionsSync(),/ENOSPC/);
  const leftovers=fs.readdirSync(folder);
  full=false;
  assert.equal(await s.flushPendingSessions(),null);
  assert.equal(storeFor(dir).loadSessions()[0].title,'retry');
  assert.deepEqual(leftovers,[],'写入中途失败残留了临时会话文件');
});
test('迟到的旧删除完成后不得吞掉已同步保存的同 ID 恢复记录',async()=>{
  const dir=path.join(tmp,'store-unlink-race');
  let release,signal;
  const gate=new Promise(r=>release=r), entered=new Promise(r=>signal=r);
  const s=storeFor(dir,{unlink:async f=>{
    if(path.basename(f)==='test-id.json'){signal();await gate;}
    return fsp.unlink(f);
  }});
  assert.equal(await saveFixture(s,[fixtureSession(dir,'old')]),null);
  const done=saveFixture(s,[]);
  await Promise.race([entered,delay(1000)]);
  s.saveSessions([fixtureSession(dir,'restored')]);
  const err=s.flushPendingSessionsSync();
  release();
  assert.equal(await done,null);
  assert.equal(err,null);
  assert.equal(storeFor(dir).loadSessions()[0]?.title,'restored');
});
test('已拆分存储缺少索引时，不以遗留的旧版 sessions.json 覆盖最新会话',async()=>{
  const dir=path.join(tmp,'store-legacy-recovery'),folder=path.join(dir,'claude-code-desktop');
  const current={...fixtureSession(dir,'current'),updatedAt:9};
  assert.equal(await saveFixture(storeFor(dir),[current]),null);
  fs.writeFileSync(path.join(folder,'sessions.json'),JSON.stringify([fixtureSession(dir,'obsolete')]));
  fs.unlinkSync(path.join(folder,'sessions-index.json'));
  assert.equal(storeFor(dir).loadSessions()[0]?.title,'current');
  assert.equal(storeFor(dir).loadSessions()[0]?.title,'current');
});
test('旧版迁移中途磁盘满后，重启仍能读取尚未拆分的会话',()=>{
  const dir=path.join(tmp,'store-migration-partial'),folder=path.join(dir,'claude-code-desktop');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'sessions.json'),JSON.stringify(
    [fixtureSession(dir,'first'),{...fixtureSession(dir,'second'),id:'other'}]));
  const s=simulatedStore(dir,{},{
    writeFileSync:(file,...rest)=>{
      if(file.includes('other.json.'))throw Object.assign(Error('ENOSPC'),{code:'ENOSPC'});
      return fs.writeFileSync(file,...rest);
    }
  });
  assert.deepEqual(s.loadSessions().map(x=>x.title),['first','second']);
  assert.deepEqual(storeFor(dir).loadSessions().map(x=>x.title),['first','second']);
  assert.deepEqual(storeFor(dir).loadSessions().map(x=>x.title),['first','second']);
});
function bridgeHarness(stubs) {
  return load(read('electron/claudeBridge.ts'),{'node:child_process':{
    spawn:noSpawn,spawnSync:noSpawn,execFileSync:noSpawn,execFile:noSpawn,...stubs
  }});
}
function bridgeEvents(records) {
  const emitted=[];
  assert(bridge.startClaudeRun(request,process.execPath,e=>emitted.push(e)).ok);
  for(const record of records) child.stdout.write(JSON.stringify(record)+'\n');
  child.stdout.end();child.emit('close',0);
  let state=[{id:request.sessionId,messages:[{id:request.messageId,role:'assistant',blocks:[]}]}];
  for(const ev of emitted) state=applyClaudeEvent(state,ev);
  return {events:emitted,message:state[0].messages[0]};
}
test('npm 包装器存在同目录 node.exe 时，检测和启动不能漏掉 CLI 脚本',async()=>{
  if(process.platform!=='win32')return;
  const dir=path.join(tmp,'shim folder'),shim=path.join(dir,'claude.cmd'),js=path.join(dir,'cli.js'),node=path.join(dir,'node.exe');
  fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(node,'');fs.writeFileSync(js,'');
  fs.writeFileSync(shim,'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe")\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n');
  let query,launch,kid;
  const b=bridgeHarness({execFile:(file,args,o,cb)=>{query={file,args};cb(null,'CLI 1.0');},
    spawn:(file,args)=>{launch={file,args};return kid=childStub();}});
  const detected=await b.detectClaudeBinaryAsync(shim,true);
  assert(b.startClaudeRun(request,detected.path,()=>{}).ok);
  kid.emit('close',1);
  assert.equal(query.file,node);
  assert.deepEqual(query.args,[js,'--version']);
  assert.equal(launch.file,node);
  assert.deepEqual(launch.args.slice(0,2),[js,'-p']);
});
test('taskkill 子进程异步报错时，中止请求不会抛出未捕获错误且保底结束主进程',()=>{
  if(process.platform!=='win32')return;
  let attempts=0;
  const kid=Object.assign(childStub(),{pid:444400,kill:()=>{attempts++;return true;}}),killer=new EventEmitter();
  const b=bridgeHarness({spawn:file=>file==='taskkill'?killer:kid});
  assert(b.startClaudeRun(request,process.execPath,()=>{}).ok);
  b.abortClaudeRun(request.sessionId);
  killer.emit('error',Error('test taskkill error'));killer.emit('close',1);
  kid.emit('close',1);
  assert.equal(attempts,1);
});
test('退出时 taskkill 以非零状态返回，保底调用子进程终止',()=>{
  if(process.platform!=='win32')return;
  let attempts=0;
  const kid=Object.assign(childStub(),{pid:444401,kill:()=>{attempts++;return true;}});
  const b=bridgeHarness({spawn:()=>kid,spawnSync:()=>({status:1})});
  assert(b.startClaudeRun(request,process.execPath,()=>{}).ok);
  b.abortAllRunsSync();kid.emit('close',1);
  assert.equal(attempts,1);
});
test('两次流式调用只在 block_start 提供文件参数，另一文件成功仍须阻断队列',()=>{
  const start=(id,f)=>({type:'stream_event',event:{type:'content_block_start',index:0,content_block:exportCall(id,f).message.content[0]}});
  const result=simulate([start('aa','file1.xlsx'),exportResult('aa','file1.xlsx',true),
    start('bb','other.xlsx'),exportResult('bb','other.xlsx',false),good]);
  assert(!result.turnSucceeded&&result.failureReason.includes('file1.xlsx'));
});
for(const stream of ['stdout','stderr']){
  test('CLI '+stream+' 读取失败须明确阻断队列，不能抛出失控异常',()=>{
    const events=[];
    assert(bridge.startClaudeRun(request,process.execPath,e=>events.push(e)).ok);
    child.stdout.write(JSON.stringify(good)+'\n');
    child[stream].emit('error',Error('fixture stream fault'));
    child.emit('close',0);
    assert.equal(events.at(-1).turnSucceeded,false);
    assert.match(events.at(-1).failureReason,/fixture stream fault/);
  });
}
test('流中混入 JSON null 应忽略并继续处理有效终态',()=>{
  assert(simulate([null,good]).turnSucceeded);
});
test('同一消息部分流式、部分完整快照，保留后半段和后续文本块且不重复',()=>{
  const events=[{type:'message_start',message:{id:'mix'}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'A'}},
    {type:'content_block_stop',index:0},{type:'message_stop'}].map(event=>({type:'stream_event',event}));
  const snap={type:'assistant',message:{id:'mix',content:[{type:'text',text:'AB'},{type:'text',text:'C'}]}};
  const out=bridgeEvents([...events,snap,snap,{...good,result:'C'}]);
  assert.deepEqual(out.message.blocks.filter(b=>b.type==='text').map(b=>b.text),['AB','C']);
});
test('终态文本能补齐不完整的末尾流式输出',()=>{
  const r=bridgeEvents([{type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'first'}}},
    {...good,result:'first + last'}]);
  assert.deepEqual(r.message.blocks.map(x=>x.text),['first + last']);
});
test('新 CLI 会话初始化不能从新会话首次费用扣除旧会话累计费用',()=>{
  let s=[{id:'s',messages:[{id:'m',role:'assistant',blocks:[]}],claudeSessionId:'old',lastCliTotalCostUsd:0.25,totalCostUsd:0.25}];
  for(const ev of [{kind:'init'},{kind:'result',costUsd:0.4,isError:false}])
    s=applyClaudeEvent(s,{...ev,claudeSessionId:'new',messageId:'m',sessionId:'s'});
  assert.equal(s[0].messages[0].meta.costUsd,0.4);
  assert.equal(s[0].totalCostUsd,0.65);
});
test('重复的同一终态不能把本轮费用抹成 0 或重复计费',()=>{
  let s=[{id:'s',messages:[{id:'m',role:'assistant',blocks:[]}],claudeSessionId:'id',lastCliTotalCostUsd:0.25,totalCostUsd:0.25}];
  for(let i=0;i<2;i++)s=applyClaudeEvent(s,{kind:'result',costUsd:0.4,isError:false,claudeSessionId:'id',messageId:'m',sessionId:'s'});
  assert.equal(s[0].messages[0].meta.costUsd,0.15);
  assert.equal(s[0].totalCostUsd,0.4);
});

function carbonMcpProbe(spawn){
  const fns={};
  class Server{registerTool(name,_,fn){fns[name]=fn;}}
  const mod=load(source.slice(0,startMain)+'\nexport { runProcessAsync, htmlDocxToReadableText };',{
    './docExport':doc,
    '@modelcontextprotocol/sdk/server/mcp.js':{McpServer:Server},
    'node:child_process':{spawn,spawnSync:noSpawn,execFileSync:noSpawn}
  });
  return {...fns,...mod};
}
test('剪贴板写入时输入管道提前关闭且进程返回 0，禁止报告成功',async()=>{
  const r=await carbonMcpProbe(()=>{
    const c=childStub();
    queueMicrotask(()=>{c.stdin.emit('error',Object.assign(Error('early close'),{code:'EPIPE'}));c.emit('close',0);});
    return c;
  }).write_clipboard({text:'sample'});
  assert(r.isError,'EPIPE 被忽略，已误报写入成功');
});
test('剪贴板报告有图但未生成文件，应报错而非剪贴板为空',async()=>{
  const r=await carbonMcpProbe(()=>{
    const c=childStub();
    queueMicrotask(()=>{c.stdout.write('KIND:IMAGE\n640x480');c.emit('close',0);});
    return c;
  }).read_clipboard({});
  assert(r.isError,'图片未落盘却误报剪贴板为空');
});
test('子进程超时后迟到的成功退出码不能被当作读取成功',async()=>{
  const r=await carbonMcpProbe(()=>{
    const c=childStub();c.kill=()=>{c.emit('close',0);return true;};
    return c;
  }).runProcessAsync('synthetic',[],{timeoutMs:5});
  assert(r.status!==0 && r.timedOut && r.error,'超时后仍返回成功');
});
test('子进程 stdout 超限必须报错，不能把截断后的部分内容当完整结果',async()=>{
  const r=await carbonMcpProbe(()=>{
    const c=childStub();queueMicrotask(()=>{c.stdout.write('123456789');c.emit('close',0);});
    return c;
  }).runProcessAsync('synthetic',[],{timeoutMs:500,maxBufferBytes:6});
  assert(r.status!==0 && r.error,'输出被静默截断');
});
test('Word 并列表格与嵌套表格按原顺序编号，保留单元格中的代码字面量',()=>{
  const tbl=x=>'<table><tr><td>'+x+'</td></tr></table>';
  const out=carbonMcpProbe(noSpawn).htmlDocxToReadableText(tbl('A &lt;tag&gt;')+tbl('B'+tbl('C &amp;lt;')));
  const s=out.text;
  assert.equal(out.tableCount,3);
  assert(/表格 1 .*A <tag>.*表格 2 .*B.*表格 3 .*C &lt;/s.test(s),s);
});
test('Excel 导出前保留合法 31 字符表名，重名编号达到 100 仍可写入',()=>{
  const name='ABCDEFGHIJKLMNOPQRSTUVWXYZ12345';
  const sheets=Array.from({length:100},(_,i)=>({name:i===1?name.toLowerCase():name,rows:[[i]]}));
  sheets.push({name:"  'Data'  ",rows:[[1]]});
  const out=doc.exportExcelFile('sheets',sheets,path.join(tmp,'duplicate-names.xlsx'));
  assert(out.ok,out.message);
  const names=local('xlsx').readFile(out.path,{bookSheets:true}).SheetNames;
  assert.equal(names[0],name);assert.equal(names[100],'Data');
  assert.equal(new Set(names.map(x=>x.toLowerCase())).size,101);
  assert(names.every(n=>n.length<=31));
});
test('XML 数字字符引用只解码一次，非法码点不能中断整份文档读取',()=>{
  assert.equal(doc.decodeXmlEntities('&#x26;amp; &#128522;'),'&amp; 😊');
  assert.doesNotThrow(()=>doc.decodeXmlEntities('&#1114112;'));
  assert.equal(doc.decodeXmlEntities('&amp;lt;'),'&lt;');
});
test('Windows 保留设备名追加扩展名后也需要规避',()=>{
  for(const n of ['CON.backup','NUL.txt','LPT1.Build'])assert(doc.sanitizeFileName(n).startsWith('_'),n);
});
test('临时 HTML 模拟磁盘满时 PDF 导出不能残留临时档或临时浏览器配置', async()=>{
  const paths=[];
  const fake=load(read('electron/docExport.ts'),{
    'node:fs':{...fs,existsSync:f=>String(f).endsWith('msedge.exe')||fs.existsSync(f),
      mkdirSync:(p,o)=>{if(path.basename(p).startsWith('claude-pdf-profile-'))paths.push(p);return fs.mkdirSync(p,o);},
      writeFileSync:(f,...args)=>{paths.push(f);fs.writeFileSync(f,...args);throw Error('ENOSPC');}}
  });
  const result=await fake.exportPdfFile('probe','synthetic',path.join(tmp,'would-fail.pdf')).catch(e=>({ok:false,message:e.message}));
  assert(!result.ok && result.message.includes('ENOSPC'));
  assert(paths.length && !paths.some(f=>fs.existsSync(f)),'HTML 或配置目录残留');
});

test('异步截屏并发保存到同一目标，两个调用各自保留文件与图像回执',async()=>{
  let n=0;
  const api=carbonMcpProbe((command,args,opts)=>{
    const c=childStub(),which='screen-'+(++n);
    queueMicrotask(()=>{fs.writeFileSync(opts.env.DESKTOP_CAPTURE_PATH,which);c.stdout.write('400x300');c.emit('close',0);});
    return c;
  });
  const output_path=path.join(tmp,'screen-shared.png');
  const results=await Promise.all([api.capture_screen({output_path}),api.capture_screen({output_path})]);
  const names=results.map(r=>r.content[0].text.match(/路径：([^\r\n]+)/)?.[1]);
  assert.equal(new Set(names).size,2,'两个调用共用了落盘路径');
  for(const [i,f] of names.entries()){
    const expected='screen-'+(i+1);
    assert.equal(fs.readFileSync(f,'utf8'),expected);
    assert.equal(Buffer.from(results[i].content.find(b=>b.type==='image').data,'base64').toString(),expected);
  }
});
test('无硬链接文件系统独占导出中途磁盘满，不能残留半个目标文件',()=>{
  const f=path.join(tmp,'partial-export.xlsx');
  const fake=load(read('electron/docExport.ts'),{
    'node:fs':{...fs,linkSync:()=>{throw Object.assign(Error('unsupported'),{code:'ENOTSUP'});},
      writeFileSync:(target,...args)=>{
        if(typeof target!=='number')return fs.writeFileSync(target,...args);
        fs.writeFileSync(target,'partial');throw Error('ENOSPC');}}
  });
  const result=fake.exportExcelFile('partial',[{name:'A',rows:[['data']]}],f);
  assert(!result.ok);
  assert(!fs.existsSync(f),'导出失败后留有半个文件');
});

test('React 最终快照保留尚未绘制的流式末尾、引用和草稿，并排除私密会话',()=>reactQueueProbe(true,true));

test('中止一个等待启动的会话，不影响另一个会话的新任务',async()=>{
  const h=desktopHost8();
  const a=h.send('a','1'),b=h.send('b','2');
  await h.invoke('claude:abort','a');
  h.lookups[0]();h.lookups[1]();
  await Promise.all([a,b]);
  assert.deepEqual(h.starts.map(q=>q.sessionId),['b']);
});
if(process.argv.includes('--check-package')){
test('已构建压缩 MCP 文件可用 PDF.js 降级解析模拟双页 PDF',async()=>{
  const built=read('dist-electron/mcp-server.cjs');
  const end=built.match(/async function (\w+)\(\)\{(?:let|const|var) \w+=new \w+(?:\(\))?;await (\w+)\.connect\(\w+\)\}/);
  assert(end,'MCP 打包格式已变');
  const mockSpawn=()=>{
    const child=childStub();
    queueMicrotask(()=>child.emit('error',Object.assign(new Error('missing python'),{code:'ENOENT'})));
    return child;
  };
  const proc={...process,env:{},stderr:{write(){}}};
  const mod={exports:{}};
  const mcp=new Function('require','module','exports','__dirname','__filename','process','console',built.slice(0,end.index)+';return '+end[2]+';')(id=>/^(?:node:)?child_process$/.test(id)?{spawn:mockSpawn,spawnSync:noSpawn,execFileSync:noSpawn}:id==='node:os'||id==='os'?fakeOS:local(id),mod,mod.exports,tmp,path.join(tmp,'mock.cjs'),proc,Object.create(console));
  const h=mcp._registeredTools.read_document.handler;
  const out=await h({file_path:makePagedPdf(),start_page:2,end_page:2});
  const text=out.content[0].text;
  assert(!out.isError&&text.includes('SECOND_PAGE')&&!text.includes('FIRST_PAGE'),text);
});
}

(async()=>{
  let failed=0,oldFailures=0;
  let index=0;
  for(const [name,fn] of tests){
    index++;
    const key=String(index).padStart(2,'0');
    try { await fn(); console.log(key+'  PASS  '+name); }
    catch(e){
      failed++;
      if(index<=(process.argv.includes('--check-package')?135:133))oldFailures++;
      console.log(key+'  FAIL  '+name+'   '+String(e.message).split('\n')[0]); }
    finally { for(const t of fixtureTimers)clearTimeout(t);fixtureTimers.clear(); }
  }
  console.log('\n共 '+tests.length+' 项，通过 '+(tests.length-failed)+' 项，未通过 '+failed+' 项。');
  console.log('原 v7 用例未通过 '+oldFailures+' 项，补测未通过 '+(failed-oldFailures)+' 项。');
  if(failed)process.exitCode=1;
})().finally(()=>{
  const base=fs.realpathSync(os.tmpdir()), fixture=fs.realpathSync(tmp);
  if(path.dirname(fixture)===base && /^desktop-fixture-[a-zA-Z0-9]{6}$/.test(path.basename(fixture))){
    fs.rmSync(fixture,{recursive:true,force:true});
  }
});
