import {check} from './contract.js';

// 开播指令与终端到场判断。服务端与浏览器共用同一份纯函数，两个构建对到场范围与播放位置的判断一致。

export function frameAt(origin, now, rate) {
  return Math.max(0, Math.floor(((now - origin) / 1000) * rate));
}

export function joinDecision(airing, latestKey, frame) {
  if (airing.key !== latestKey) {
    return {ok: false, code: 'superseded', reason: '已发布另一开播指令，本次不能接入'};
  }
  if (frame >= airing.plan.frames) {
    return {ok: false, code: 'ended', reason: '本场已播完，不能再接入'};
  }
  return {ok: true, from: frame === 0 ? 'head' : 'remainder', range: [frame, airing.plan.frames]};
}

export function attendanceSummary(joined, plan) {
  check(joined && Array.isArray(joined.range) && joined.range.length === 2, 'bad_attendance', '到场记录不完整');
  const [start, end] = joined.range;
  return {
    terminal: joined.terminal,
    from: joined.from,
    label: joined.from === 'head' ? '从头听过' : '从剩段加入',
    range: joined.range,
    seconds: [start / plan.sampleRate, end / plan.sampleRate],
    at: joined.at,
  };
}
