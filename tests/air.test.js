import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {frameAt, joinDecision, attendanceSummary} from '../programme/air.js';
import {programmeDesk} from '../programme/desk.js';
import {local, measured, receiving, safe, scratch} from './harness.js';

const rate = 16000;
const airing = (overrides = {}) => ({
  key: 'arch-air-1', scene: 'arch', sequence: 1, exhibition: 'arch-1',
  name: '晚场', at: new Date(0).toISOString(), origin: 1_000_000,
  plan: {frames: 45280, sampleRate: rate, tracks: []},
  ...overrides,
});

test('frameAt clamps to zero and converts elapsed milliseconds to whole frames', () => {
  assert.equal(frameAt(1000, 999, rate), 0);
  assert.equal(frameAt(1000, 1000, rate), 0);
  assert.equal(frameAt(1000, 2500, rate), 24000);
  assert.equal(frameAt(0, 1, rate), 16);
});

test('join decision admits head listeners, remainder listeners and rejects ended or superseded instructions', () => {
  const current = airing();
  assert.deepEqual(joinDecision(current, current.key, 0),
    {ok: true, from: 'head', range: [0, current.plan.frames]});
  assert.deepEqual(joinDecision(current, current.key, 12000),
    {ok: true, from: 'remainder', range: [12000, current.plan.frames]});
  const ended = joinDecision(current, current.key, current.plan.frames);
  assert.equal(ended.ok, false);
  assert.equal(ended.code, 'ended');
  const replaced = joinDecision(current, 'arch-air-2', 100);
  assert.equal(replaced.ok, false);
  assert.equal(replaced.code, 'superseded');
});

test('attendance summary exposes the actual heard range but never a full mark for late joins', () => {
  const current = airing();
  const late = attendanceSummary({from: 'remainder', range: [20800, 45280], terminal: '内厅终端'}, current.plan);
  assert.equal(late.from, 'remainder');
  assert.equal(late.label, '从剩段加入');
  assert.deepEqual(late.range, [20800, 45280]);
  const head = attendanceSummary({from: 'head', range: [0, 45280], terminal: '入口终端'}, current.plan);
  assert.equal(head.label, '从头听过');
  assert.throws(() => attendanceSummary(null, current.plan), {code: 'bad_attendance'});
});

function issued(desk) {
  desk.perform('arch', 'save', 'air-save', {revision: 0, tracks: safe});
  const plan = desk.desk('arch').plan;
  desk.perform('arch', 'hear', 'air-hear', {revision: 1, ...measured(plan)});
  desk.perform('arch', 'issue', 'air-issue', {revision: 1, name: '协同晚场'});
  return desk.history('arch')[0].key;
}

test('two terminals join the same airing with head and remainder attendance that cannot confirm a full audition', t => {
  const desk = local(t);
  const key = issued(desk);
  const first = desk.startAir('arch', 'air-start-001', {exhibition: key});
  assert.equal(first.reused, false);
  assert.equal(first.airing.key, 'arch-air-1');
  assert.equal(first.joined, null);
  assert.equal(desk.airState('arch').key, 'arch-air-1');

  const entrance = desk.joinAir('arch', 'air-join-001',
    {airing: 'arch-air-1', terminal: '入口终端', frame: 0});
  assert.equal(entrance.joined.from, 'head');
  assert.deepEqual(entrance.joined.range, [0, entrance.airing.plan.frames]);

  const laterFrame = 12000;
  const inner = desk.joinAir('arch', 'air-join-002',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: laterFrame});
  assert.equal(inner.joined.from, 'remainder');
  assert.deepEqual(inner.joined.range, [laterFrame, inner.airing.plan.frames]);

  const repeat = desk.joinAir('arch', 'air-join-002',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: laterFrame});
  assert.equal(repeat.reused, true);
  assert.deepEqual(repeat.joined, inner.joined);

  const report = desk.airReport('arch');
  assert.equal(report.length, 1);
  assert.deepEqual(report[0].attendance.map(row => [row.terminal, row.from]),
    [['入口终端', 'head'], ['内厅终端', 'remainder']]);
  // 协同试播不写入工作版试听，迟到终端不会产生全长试听确认。
  assert.equal(desk.desk('arch').rehearsal.full, true);
  const draft = desk.desk('arch');
  assert.ok(!report[0].attendance.some(row => row.from === 'remainder' &&
    row.range[0] === 0 && row.range[1] === draft.plan.frames));
});

test('ended airings and a newer instruction block late terminals with an explicit reason', t => {
  const desk = local(t);
  const key = issued(desk);
  desk.startAir('arch', 'air-start-002', {exhibition: key});
  const frames = desk.airState('arch').plan.frames;
  assert.throws(() => desk.joinAir('arch', 'air-late-end',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: frames}), {code: 'ended'});
  assert.throws(() => desk.joinAir('arch', 'air-late-bad-frame',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: 1.5}), {code: 'bad_input'});
  assert.throws(() => desk.joinAir('arch', 'air-late-missing-frame',
    {airing: 'arch-air-1', terminal: '内厅终端'}), {code: 'bad_input'});

  desk.startAir('arch', 'air-start-003', {exhibition: key});
  assert.equal(desk.airState('arch').key, 'arch-air-2');
  assert.throws(() => desk.joinAir('arch', 'air-old-instruction',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: 100}), {code: 'superseded'});
  // 同编号同内容重发不产生并行播放记录。
  const again = desk.startAir('arch', 'air-start-003', {exhibition: key});
  assert.equal(again.reused, true);
  assert.equal(desk.airReport('arch').length, 2);
});

test('air HTTP routes enforce the signed-exhibition, frame and terminal contract', async t => {
  const {url, get, send} = await receiving(t, 'unused');
  assert.equal((await get('/api/air/arch')).status, 200);
  assert.equal(await get('/api/air/arch').then(reply => reply.json()), null);
  const noExhibit = await send('arch', 'issue', {revision: 0, name: '无展次'}, 'air-http-1');
  assert.equal(noExhibit.status, 409);
  const deskWork = await get('/api/desk/arch').then(reply => reply.json());
  await send('arch', 'hear', {revision: 0, ...measured(deskWork.plan)}, 'air-http-hear');
  const released = await send('arch', 'issue', {revision: 0, name: '可开播'}, 'air-http-issue');
  const key = released.result.exhibition.key;
  const post = (path, body, op) => fetch(url + path, {
    method: 'POST', headers: {'content-type': 'application/json', 'x-operation': op},
    body: JSON.stringify(body),
  });
  const first = await post('/api/air/arch/start', {exhibition: key}, 'air-http-start');
  assert.equal(first.status, 201);
  const airingBody = await first.json();
  assert.equal(airingBody.airing.exhibition, key);
  const badExhibit = await post('/api/air/arch/start', {exhibition: 'turn-1'}, 'air-http-bad');
  assert.equal(badExhibit.status, 404);
  const join = await post('/api/air/arch/join',
    {airing: 'arch-air-1', terminal: '入口终端', frame: 0}, 'air-http-join');
  assert.equal(join.status, 201);
  const joined = await join.json();
  assert.equal(joined.joined.from, 'head');
  const badFrame = await post('/api/air/arch/join',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: 2.5}, 'air-http-frame');
  assert.equal(badFrame.status, 400);
  assert.equal((await badFrame.json()).code, 'bad_input');
  const ended = await post('/api/air/arch/join',
    {airing: 'arch-air-1', terminal: '内厅终端', frame: joined.airing.plan.frames}, 'air-http-ended');
  assert.equal(ended.status, 409);
  assert.equal((await ended.json()).code, 'ended');
  const badTerminal = await post('/api/air/arch/join',
    {airing: 'arch-air-1', terminal: '   ', frame: 10}, 'air-http-terminal');
  assert.equal(badTerminal.status, 422);
  const badBody = await post('/api/air/arch/join',
    {airing: 'missing-air', terminal: '内厅终端', frame: 10}, 'air-http-missing');
  assert.equal(badBody.status, 404);
  const report = await get('/api/air/arch/report').then(reply => reply.json());
  assert.equal(report[0].attendance[0].terminal, '入口终端');
});

test('airings and attendance survive a process restart with their heard ranges', async t => {
  const path = join(await scratch(t), 'air.sqlite');
  const first = programmeDesk(path);
  const key = (() => {
    first.perform('arch', 'save', 'air-persist-save', {revision: 0, tracks: safe});
    const plan = first.desk('arch').plan;
    first.perform('arch', 'hear', 'air-persist-hear', {revision: 1, ...measured(plan)});
    first.perform('arch', 'issue', 'air-persist-issue', {revision: 1, name: '持久场'});
    return first.history('arch')[0].key;
  })();
  first.startAir('arch', 'air-persist-start', {exhibition: key});
  first.joinAir('arch', 'air-persist-join', {airing: 'arch-air-1', terminal: '内厅终端', frame: 9000});
  first.close();

  const reopened = programmeDesk(path);
  t.after(() => reopened.close());
  const state = reopened.airState('arch');
  assert.equal(state.key, 'arch-air-1');
  assert.equal(state.exhibition, key);
  assert.deepEqual(state.attendance.map(row => [row.terminal, row.from, row.range]),
    [['内厅终端', 'remainder', [9000, state.plan.frames]]]);
  // 重放同一开播办理号取回原回执，不产生新指令。
  const again = reopened.startAir('arch', 'air-persist-start', {exhibition: key});
  assert.equal(again.reused, true);
  assert.equal(reopened.airReport('arch').length, 1);
});
