import {airRequest, query, RemoteError} from './api.js';
import {action, block, duration, h3, node, paragraph} from './nodes.js';
import {frameAt, joinDecision} from '../programme/air.js';

export function airPanel(scene, options) {
  const card = block({class: 'card', hidden: true, 'data-air-panel': true});
  const terminalName = node('input', {name: 'terminal', maxlength: 40, value: '入口终端', 'data-terminal': true});
  const status = paragraph('等待开播指令。', {'data-air-status': true});
  const report = block({}, paragraph('暂无到场记录。', {class: 'desc'}));
  const commands = block({class: 'controls'});
  const start = action('协同开播', () => begin(), {'data-air-start': true});
  const adopt = action('接入最新指令', () => joinLatest(), {'data-air-adopt': true});
  commands.append(start, adopt);
  card.append(h3('协同开播'),
    node('label', {}, '终端名称', terminalName),
    commands, status, block({'data-air-report': true}, report));

  let current = null;
  let playback = null;
  let readiness = new Map();
  let pollTimer = 0;
  let joining = false;
  let lastAttendance = null;

  function show(message, failure = false) {
    status.className = failure ? 'error' : '';
    status.textContent = message;
  }

  function terminal() {
    return terminalName.value.trim();
  }

  function stopPlayback() {
    playback?.close();
    playback = null;
  }

  async function begin() {
    if (joining) return;
    if (!terminal()) { show('请填写终端名称。', true); return; }
    if (!options.exhibitionKey) { show('请先选择一个已签展次。', true); return; }
    joining = true;
    try {
      const result = await airRequest(scene, 'start', {exhibition: options.exhibitionKey});
      show(result.reused ? '已找回原开播指令。' : '开播指令已发布。');
      await adoptAiring(result.airing);
    } catch (error) {
      if (error instanceof RemoteError) show(error.message, true);
    } finally {
      joining = false;
    }
  }

  async function joinLatest() {
    if (joining) return;
    joining = true;
    try {
      const airing = await query('air/' + scene, options.signal);
      if (!airing) { show('当前没有开播指令。', true); return; }
      await adoptAiring(airing, true);
    } catch (error) {
      if (error instanceof RemoteError) show(error.message, true);
    } finally {
      joining = false;
    }
  }

  async function loadAssets(airing, signal) {
    const cached = readiness.get(airing.key);
    if (cached) return cached;
    // 迟到终端只有两条仍需播放的音源都就绪时才能进入；明确切换前不预取下一场 WAV。
    const promise = import('./audio.js').then(({ready}) => ready(airing.plan, signal));
    readiness.set(airing.key, promise);
    promise.catch(() => readiness.delete(airing.key));
    return promise;
  }

  function labelOf(joined) {
    return joined.from === 'head' ? '从头听过' : '从剩段加入';
  }

  function reject(code, message) {
    card.setAttribute('data-air-reason', code);
    card.removeAttribute('data-air-from');
    card.removeAttribute('data-air-range');
    card.removeAttribute('data-air-joined');
    show(message, true);
  }

  async function adoptAiring(airing, explicit = false) {
    card.hidden = false;
    if (current?.key === airing.key) {
      show('该开播通知已接入，不会另开并行播放。');
      return;
    }
    const gate = joinDecision(airing, airing.key,
      frameAt(airing.origin, Date.now(), airing.plan.sampleRate));
    if (!gate.ok) {
      reject(gate.code, gate.reason);
      return;
    }
    if (current && current.key !== airing.key && !explicit) {
      show('新指令已发布，当前仍播放上一场；点「接入最新指令」切换。', true);
      return;
    }
    card.removeAttribute('data-air-reason');
    show('正在准备两条音源…');
    try {
      const assets = await loadAssets(airing, options.signal);
      // 音源全部就绪后再次按同一开播时刻核算，已经过去的提示不会从头再响。
      const frame = frameAt(airing.origin, Date.now(), airing.plan.sampleRate);
      const decision = joinDecision(airing, airing.key, frame);
      if (!decision.ok) {
        reject(decision.code, decision.reason);
        return;
      }
      let joined;
      try {
        const reply = await airRequest(scene, 'join',
          {airing: airing.key, terminal: terminal(), frame});
        joined = reply.joined;
      } catch (error) {
        if (error instanceof RemoteError) {
          reject(error.code, error.message);
          return;
        }
        throw error;
      }
      const {player} = await import('./audio.js');
      current = airing;
      lastAttendance = joined;
      card.setAttribute('data-air-joined', labelOf(joined));
      card.setAttribute('data-air-range', joined.range.join(':'));
      card.setAttribute('data-air-from', joined.from);
      stopPlayback();
      playback = player(airing.plan, {
        signal: options.signal, assets, time: () => {}, state: () => {}, done: () => {},
        error: failure => show(failure.message, true),
      });
      await playback.play(frame);
      show('正在协同试播 · ' + labelOf(joined) + ' · 范围 ' +
        duration(joined.range[0], airing.plan.sampleRate) + ' 至 ' +
        duration(joined.range[1], airing.plan.sampleRate));
      await refreshReport();
      schedulePoll(airing);
    } catch (error) {
      if (error instanceof RemoteError) show(error.message, true);
      else if (!options.signal.aborted) show(error.message, true);
    }
  }

  async function refreshReport() {
    const rows = await query('air/' + scene + '/report', options.signal);
    const airing = rows.find(item => item.key === current?.key);
    report.replaceChildren(...(airing?.attendance?.length
      ? airing.attendance.map(entry => node('li', {
        'data-attend': entry.terminal, 'data-attend-from': entry.from,
        'data-attend-range': entry.range.join(':'),
      }, entry.terminal + ' · ' + entry.label + ' · ' +
        duration(entry.range[0], airing.plan.sampleRate) + ' 至 ' +
        duration(entry.range[1], airing.plan.sampleRate)))
      : [paragraph('暂无到场记录。', {class: 'desc'})]));
  }

  function schedulePoll(airing) {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (options.signal.aborted) return clearInterval(pollTimer);
      try {
        const latest = await query('air/' + scene, options.signal);
        if (latest && latest.key !== airing.key) {
          clearInterval(pollTimer);
          // 旧场仍在播，保留其到场属性，只标注不能再按旧通知接入的原因。
          card.setAttribute('data-air-reason', 'superseded');
          show('已发布另一开播指令，点「接入最新指令」切换；切换前不下载新场 WAV。', true);
        }
      } catch { /* 下一轮再核对 */ }
    }, 2500);
  }

  options.signal.addEventListener('abort', () => {
    clearInterval(pollTimer);
    stopPlayback();
    readiness = new Map();
  }, {once: true});

  return {
    node: card,
    setExhibition(key) { options.exhibitionKey = key; },
    joined: () => lastAttendance,
  };
}
