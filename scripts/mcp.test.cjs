const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

test('Open Memo stdio MCP reads only saved transcript fields across both archives', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-mcp-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const base = path.join(home, 'Library/Application Support/Memo');
  fs.mkdirSync(path.join(base,'capture'), {recursive:true});
  const db = new DatabaseSync(path.join(base, 'memo.sqlite3'));
  db.exec(`CREATE TABLE memo_entries(id TEXT, created_at_ms INTEGER, text TEXT, deleted_at_ms INTEGER, context_json TEXT);
    INSERT INTO memo_entries VALUES ('abc',1000,'Idea 50%',NULL,'PRIVATE'), ('deleted',1234,'PRIVATE',1234,'{}');`);
  db.close();
  const cap = new DatabaseSync(path.join(base, 'capture/history.sqlite'));
  cap.exec(`CREATE TABLE entries(id INTEGER, startedAt INTEGER, source TEXT, text TEXT, title TEXT);
    INSERT INTO entries VALUES (1,1000,'dictation','Idea raw','PRIVATE'), (2,1000,'mic','Intro','PRIVATE'),
      (3,2000,'system','Agenda','PRIVATE'), (4,1000000,'mic','Next','PRIVATE');`);
  cap.close();
  const range = {start:'1970-01-01T00:00:01Z',end:'1970-01-01T01:00:00Z'};
  const calls = [
    ['find_sessions',range], ['read_window',{...range,limit:2}],
    ['read_window',{...range,offset:2}], ['search_memos',{...range,query:'IDEA 50%'}],
    ['get_memo',{id:'home:abc'}], ['get_memo',{id:'home:deleted'}],
    ['read_window',{...range,source:'capture',end:'1970-01-01T00:00:02Z'}],
    ['read_window',{...range,source:'system'}], ['read_window',{...range,hours:1}],
    ['read_window',{...range,sql:'select *'}], ['get_memo',{id:'capture:3'}],
    ['read_window',{hours:1,end:range.end,source:'dictation'}],
  ];
  const messages = [{method:'initialize',params:{protocolVersion:'2025-06-18'}},
    {method:'notifications/initialized',id:undefined}, {method:'tools/list'},
    ...calls.map(([name,args])=>({method:'tools/call',params:{name,arguments:args}}))];
  const res = spawnSync(process.env.MEMO_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-IB',process.env.MEMO_TEST_SERVER || 'runtimes/mcp/open_memo.py'], {
      env:{...process.env,HOME:home,USERPROFILE:home}, encoding:'utf8',
      input:messages.map((m,id)=>JSON.stringify({jsonrpc:'2.0',id,...m})).join('\n')+'\n',
    });
  assert.equal(res.status,0,res.stderr);
  assert.ok(!res.stdout.includes('PRIVATE'));
  const [init,tools,...results] = res.stdout.trim().split('\n').map(s=>JSON.parse(s).result);
  assert.equal(init.protocolVersion,'2025-06-18');
  assert.equal(tools.tools.length,4);
  const data = results.map(r=>r.structuredContent);
  assert.deepEqual(data[0].items.map(r=>r.counts), [{mic:1},{system:1,dictation:1,mic:1}]);
  assert.equal(data[0].items[1].end,'1970-01-01T00:00:02.001+00:00');
  assert.deepEqual(data[1].items.map(i=>i.id), ['home:abc','capture:2']);
  assert.equal(data[1].nextOffset,2);
  assert.deepEqual(data[2].items.map(i=>i.id), ['capture:3','capture:4']);
  assert.equal(data[3].items.length,1);
  assert.equal(data[4].text,'Idea 50%');
  assert.equal(results[5].isError,true);
  assert.deepEqual(data[6].items.map(i=>i.source), ['captured_dictation','mic']);
  assert.equal(data[7].items.length,1);
  assert.equal(results[8].isError,true);
  assert.equal(results[9].isError,true);
  assert.equal(data[10].text,'Agenda');
  assert.equal(data[11].items.length,1);
});
