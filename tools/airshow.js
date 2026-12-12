import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {programmeDesk} from '../programme/desk.js';
import {webDesk} from '../service/http.js';
import {trace, standard} from './trace.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(resolve(root, 'dist/manifest.json'), 'utf8'));
const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']});

async function openTerminal(running, origin, pageErrors, delayedWave) {
  const context = await browser.newContext({
    viewport: standard.viewport, isMobile: true, hasTouch: true,
  });
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  const monitor = await trace(context, page, origin);
  if (delayedWave) {
    await page.route('**/api/audio/' + delayedWave + '.wav', async route => {
      await new Promise(done => setTimeout(done, 1200));
      await route.continue();
    });
  }
  return {context, page, monitor};
}

function prepareDesk(desk) {
  const initialPlan = desk.desk('arch').plan;
  desk.perform('arch', 'hear', 'show-hear-one', {revision: 0,
    fingerprint: initialPlan.fingerprint, full: true,
    digests: initialPlan.tracks.map(track => track.digest),
    frames: initialPlan.frames, peaks: initialPlan.signal.peaks});
  desk.perform('arch', 'issue', 'show-issue-one', {revision: 0, name: '第一场'});
  desk.perform('arch', 'save', 'show-save-two', {
    revision: 0,
    tracks: [{id: 'chime', level: 62, pan: -21, delay: 0}, {id: 'paving', level: 47, pan: 30, delay: 130}],
  });
  const changedPlan = desk.desk('arch').plan;
  desk.perform('arch', 'hear', 'show-hear-two', {revision: 1,
    fingerprint: changedPlan.fingerprint, full: true,
    digests: changedPlan.tracks.map(track => track.digest),
    frames: changedPlan.frames, peaks: changedPlan.signal.peaks});
  desk.perform('arch', 'issue', 'show-issue-two', {revision: 1, name: '第二场'});
  const firstPlan = desk.show('arch-1').plan;
  const secondPlan = desk.show('arch-2').plan;
  return {firstPlan, secondPlan};
}

function audioRows(monitor) {
  return monitor.rows().filter(row => row.category === 'audio');
}

function countWav(monitor, name) {
  return audioRows(monitor).filter(row => row.path === '/api/audio/' + name + '/1.wav');
}

async function openGallery(page, origin) {
  await page.goto(origin, {waitUntil: 'load'});
  await page.locator('[data-scene="arch"]').click();
  await page.locator('[data-gallery]').click();
}

async function airCard(page) {
  const card = page.locator('[data-air-panel]');
  await card.waitFor({state: 'visible'});
  return card;
}

async function expectAttribute(card, name, value, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let actual = null;
  while (Date.now() < deadline) {
    actual = await card.getAttribute(name);
    if (actual === value) return;
    await card.page().waitForTimeout(100);
  }
  throw new Error('等待属性 ' + name + '=' + value + ' 超时，实际为 ' + actual);
}

async function verify(preset) {
  const desk = programmeDesk(':memory:');
  const running = webDesk(desk, resolve(root, 'dist', preset));
  running.listen(0, '127.0.0.1');
  await once(running, 'listening');
  const origin = 'http://127.0.0.1:' + running.address().port;
  const pageErrors = [];
  const {firstPlan, secondPlan} = prepareDesk(desk);
  const firstTexture = firstPlan.tracks.find(track => track.role === 'texture').id;
  const secondTexture = secondPlan.tracks.find(track => track.role === 'texture').id;
  assert.notEqual(firstTexture, secondTexture);

  const entrance = await openTerminal(running, origin, pageErrors, null);
  // 内厅终端的背景声音源额外延误一条，两个终端统一 70ms 延迟、3 倍 CPU、关闭缓存。
  const inner = await openTerminal(running, origin, pageErrors, firstTexture);
  try {
    for (const terminal of [entrance, inner]) await openGallery(terminal.page, origin);
    await entrance.page.locator('[data-archived="arch-1"]').click();
    await inner.page.locator('[data-archived="arch-1"]').click();
    const entryCard = await airCard(entrance.page);
    const innerCard = await airCard(inner.page);
    await entryCard.locator('[data-terminal]').fill('入口终端');
    await innerCard.locator('[data-terminal]').fill('内厅终端');

    // 开播时刻定在 1.2 秒后：入口可先备齐两源并从头接入；内厅的背景声延误到开播后才就绪。
    const airOrigin = Date.now() + 1200;
    desk.startAir('arch', 'show-air-start-one', {exhibition: 'arch-1', origin: airOrigin});

    await entryCard.locator('[data-air-adopt]').click();
    await expectAttribute(entryCard, 'data-air-from', 'head', 15000);
    const entryRange = (await entryCard.getAttribute('data-air-range')).split(':').map(Number);
    assert.deepEqual(entryRange, [0, firstPlan.frames]);

    await innerCard.locator('[data-air-adopt]').click();
    await expectAttribute(innerCard, 'data-air-from', 'remainder');
    const innerRange = (await innerCard.getAttribute('data-air-range')).split(':').map(Number);
    assert.ok(innerRange[0] > 0, '迟到终端应从剩段加入');
    assert.equal(innerRange[1], firstPlan.frames);
    // 两个构建对到场范围与播放位置的判断一致：内厅在延误音源就绪后才加入，起点晚于入口的 0 帧
    // 且落在开播时刻之后（延误下载约 1.2s，而 origin 设在点击后 1.2s）。
    assert.ok(innerRange[0] > 0, '迟到终端应从剩段加入');
    assert.ok(innerRange[0] < firstPlan.frames, '迟到终端仍应赶上可播部分');

    const report = await desk.airReport('arch');
    const first = report.find(item => item.key === 'arch-air-1');
    assert.deepEqual(first.attendance.map(row => row.terminal), ['入口终端', '内厅终端']);
    assert.deepEqual(first.attendance.map(row => row.from), ['head', 'remainder']);
    // 迟到的剩段记录不可能是全长试听确认；协同试播只写 attendance，不产生新的工作版试听。
    assert.ok(!first.attendance.some(row => row.from === 'remainder' && row.range[0] === 0));
    const rehearsalBefore = desk.desk('arch').rehearsal;
    assert.ok(rehearsalBefore && rehearsalBefore.full === true);

    // 从接收本场指令到迟到端对齐，已就绪的另一音源最多传输一次。
    for (const track of firstPlan.tracks) {
      assert.equal(countWav(entrance.monitor, track.id).length, 1, track.id);
      assert.equal(countWav(inner.monitor, track.id).length, 1, track.id);
    }
    const beforeSecond = audioRows(inner.monitor).map(row => row.path).sort();

    // 重到的同一开播通知不再拉出并行播放，也不重复下载或产生新的工作版试听。
    await innerCard.locator('[data-air-adopt]').click();
    await innerCard.locator('[data-air-status]').filter({hasText: '不会另开并行播放'}).waitFor();
    assert.deepEqual(desk.desk('arch').rehearsal, rehearsalBefore);
    for (const track of firstPlan.tracks) {
      assert.equal(countWav(inner.monitor, track.id).length, 1);
    }

    // 发布另一开播指令：明确切换前不下载第二场 WAV。
    desk.startAir('arch', 'show-air-start-two', {exhibition: 'arch-2', origin: Date.now() + 1200});
    await expectAttribute(innerCard, 'data-air-reason', 'superseded', 10000);
    assert.deepEqual(audioRows(inner.monitor).map(row => row.path).sort(), beforeSecond);
    assert.ok(!audioRows(inner.monitor).some(row => row.path === '/api/audio/' + secondTexture + '/1.wav'));

    await innerCard.locator('[data-air-adopt]').click();
    await innerCard.page().waitForFunction(
      expected => {
        const range = document.querySelector('[data-air-panel]')?.getAttribute('data-air-range');
        return range && Number(range.split(':')[1]) === expected;
      },
      secondPlan.frames, {timeout: 20000});
    const secondFrom = await innerCard.getAttribute('data-air-from');
    assert.ok(['head', 'remainder'].includes(secondFrom));
    assert.equal(countWav(inner.monitor, secondTexture).length, 1);

    // 迟到时原场已结束：现场显示不能接入的原因，且不下载音源。
    const endedOrigin = Date.now() - Math.ceil(firstPlan.frames / firstPlan.sampleRate) * 1000 - 1000;
    desk.startAir('arch', 'show-air-ended', {exhibition: 'arch-1', origin: endedOrigin});
    await entryCard.locator('[data-air-adopt]').click();
    await expectAttribute(entryCard, 'data-air-reason', 'ended', 10000);
    const endedWav = audioRows(entrance.monitor).length;
    await new Promise(done => setTimeout(done, 300));
    assert.equal(audioRows(entrance.monitor).length, endedWav);

    assert.deepEqual(pageErrors, []);
    return {
      entryRange, innerRange,
      attendance: first.attendance.map(({terminal, from, range}) => ({terminal, from, range})),
      innerAudio: audioRows(inner.monitor).map(row => row.path),
      chunks: manifest[preset].length,
    };
  } finally {
    await entrance.context.close();
    await inner.context.close();
    await new Promise((done, reject) => running.close(error => error ? reject(error) : done()));
    desk.close();
  }
}

try {
  const split = await verify('split');
  const single = await verify('single');
  // 两个构建对到场范围与播放位置的判断一致：入口都是全长、内厅都是同终点的剩段。
  // 剩段起点受真实网络与 3 倍 CPU 调度影响，按同一开播时刻函数核算，不要求逐帧相同。
  assert.deepEqual(single.entryRange, split.entryRange);
  assert.equal(single.innerRange[1], split.innerRange[1]);
  assert.ok(single.innerRange[0] > 0 && split.innerRange[0] > 0);
  const shape = result => result.attendance.map(row => ({
    terminal: row.terminal, from: row.from, end: row.range[1],
  }));
  assert.deepEqual(shape(single), shape(split));
  const output = {standard, chromium: browser.version(), split, single};
  if (process.env.SOUND_REPORT) {
    const {mkdir, writeFile} = await import('node:fs/promises');
    const location = resolve(root, process.env.SOUND_REPORT);
    await mkdir(location, {recursive: true});
    await writeFile(resolve(location, 'airshow.json'), JSON.stringify(output, null, 2) + '\n');
  }
  console.log(JSON.stringify(output, null, 2));
} finally {
  await browser.close();
}
