import {DatabaseSync} from 'node:sqlite';
import {scenes} from '../media/sources.js';
import {details, programme} from './mix.js';
import {release, audition, outline} from './proof.js';
import {check, whole, plain} from './contract.js';
import {frameAt, joinDecision, attendanceSummary} from './air.js';

function exact(value) {
  if (Array.isArray(value)) return value.map(exact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, exact(value[key])]));
}

export function programmeDesk(database, clock = () => new Date()) {
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS drafts (scene TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS exhibitions (
      scene TEXT NOT NULL, sequence INTEGER NOT NULL, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
      PRIMARY KEY(scene, sequence)
    );
    CREATE TABLE IF NOT EXISTS receipts (
      scene TEXT NOT NULL, request TEXT NOT NULL, input TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scene, request)
    );
    CREATE TABLE IF NOT EXISTS airings (
      scene TEXT NOT NULL, sequence INTEGER NOT NULL, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
      PRIMARY KEY(scene, sequence)
    );
    CREATE TABLE IF NOT EXISTS attendance (
      airing TEXT NOT NULL, terminal TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(airing, terminal)
    );
  `);
  const draftRow = db.prepare('SELECT value FROM drafts WHERE scene=?');
  const draftWrite = db.prepare('INSERT INTO drafts VALUES (?,?) ON CONFLICT(scene) DO UPDATE SET value=excluded.value');
  const showOne = db.prepare('SELECT value FROM exhibitions WHERE key=?');
  const showAll = db.prepare('SELECT value FROM exhibitions WHERE scene=? ORDER BY sequence DESC');
  const last = db.prepare('SELECT sequence,value FROM exhibitions WHERE scene=? ORDER BY sequence DESC LIMIT 1');
  const published = db.prepare('SELECT 1 AS issued FROM exhibitions WHERE scene=? AND json_extract(value,\'$.revision\')=?');
  const add = db.prepare('INSERT INTO exhibitions VALUES (?,?,?,?)');
  const receiptRow = db.prepare('SELECT input,value FROM receipts WHERE scene=? AND request=?');
  const receiptWrite = db.prepare('INSERT INTO receipts VALUES (?,?,?,?)');
  const airOne = db.prepare('SELECT value FROM airings WHERE key=?');
  const airScene = db.prepare('SELECT value FROM airings WHERE scene=? ORDER BY sequence DESC LIMIT 1');
  const airAll = db.prepare('SELECT value FROM airings WHERE scene=? ORDER BY sequence DESC');
  const airAdd = db.prepare('INSERT INTO airings VALUES (?,?,?,?)');
  const presentRow = db.prepare('SELECT value FROM attendance WHERE airing=? AND terminal=?');
  const presentWrite = db.prepare('INSERT INTO attendance VALUES (?,?,?)');
  const presentAll = db.prepare('SELECT value FROM attendance WHERE airing=? ORDER BY rowid');
  const decode = row => row ? JSON.parse(row.value) : null;

  function list() {
    return Object.values(scenes).map(scene => ({
      id: scene.id, label: scene.label, subtitle: scene.subtitle,
      latest: outline(decode(last.get(scene.id))),
    }));
  }

  function desk(id) {
    return details(id, decode(draftRow.get(id)), outline(decode(last.get(id))));
  }

  function show(key) {
    const entry = decode(showOne.get(key));
    check(entry, 'missing_release', '查不到该展次', 404);
    return entry;
  }

  function history(id) {
    check(Object.hasOwn(scenes, id), 'missing_scene', '查不到此展项', 404);
    return showAll.all(id).map(row => outline(decode(row)));
  }

  function perform(id, action, request, input) {
    check(typeof request === 'string' && /^[A-Za-z0-9-]{8,80}$/u.test(request),
      'bad_request', '请提供展次办理编号', 400);
    whole(input.revision, 0, Number.MAX_SAFE_INTEGER, '工作版号');
    const stamp = JSON.stringify(exact({action, input}));
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = receiptRow.get(id, request);
      if (previous) {
        check(previous.input === stamp, 'request_conflict', '该编号已用于另一笔办理', 409);
        db.exec('COMMIT');
        return {...decode(previous), reused: true};
      }
      const current = desk(id);
      check(input.revision === current.revision, 'stale_draft', '工作版已更新，请刷新查看', 409);
      const next = {revision: current.revision, plan: current.plan, rehearsal: current.rehearsal};
      const at = clock().toISOString();
      let exhibition = null;
      if (action === 'save') {
        const fresh = programme(id, input.tracks);
        check(fresh.fingerprint !== current.plan.fingerprint, 'same_mix', '展次设置没有变化', 409);
        next.plan = fresh;
        next.revision++;
        next.rehearsal = null;
      } else if (action === 'hear') {
        next.rehearsal = audition(current.plan, input, at);
      } else {
        check(action === 'issue', 'missing_action', '没有这种办理', 404);
        check(!published.get(id, current.revision), 'already_issued', '这个工作版已有展次', 409);
        const sequence = (last.get(id)?.sequence ?? 0) + 1;
        exhibition = release(id, current, input, sequence, at);
        add.run(id, sequence, exhibition.key, JSON.stringify(exhibition));
      }
      draftWrite.run(id, JSON.stringify(next));
      const result = {revision: next.revision, signal: next.plan.signal, rehearsal: next.rehearsal, exhibition: outline(exhibition)};
      receiptWrite.run(id, request, stamp, JSON.stringify(result));
      db.exec('COMMIT');
      return {...result, reused: false};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function idempotent(scene, request, stamp, work) {
    check(typeof request === 'string' && /^[A-Za-z0-9-]{8,80}$/u.test(request),
      'bad_request', '请提供展次办理编号', 400);
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = receiptRow.get(scene, request);
      if (previous) {
        check(previous.input === stamp, 'request_conflict', '该编号已用于另一笔办理', 409);
        db.exec('COMMIT');
        return {...decode(previous), reused: true};
      }
      const result = work();
      receiptWrite.run(scene, request, stamp, JSON.stringify(result));
      db.exec('COMMIT');
      return {...result, reused: false};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function airingRecord(key) {
    const row = airOne.get(key);
    check(row, 'missing_airing', '查不到这场开播指令', 404);
    return decode(row);
  }

  function startAir(id, request, input) {
    check(Object.hasOwn(scenes, id), 'missing_scene', '查不到此展项', 404);
    check(input && typeof input === 'object', 'bad_input', '请提交开播参数', 400);
    check(typeof input.exhibition === 'string',
      'bad_input', '请提供已签展次编号', 400);
    const entry = showOne.get(input.exhibition);
    check(entry, 'missing_release', '只能为已签展次开播', 404);
    const exhibition = decode(entry);
    check(exhibition.scene === id, 'wrong_scene', '该展次不属于此展项', 409);
    check(input.origin === undefined ||
      (Number.isSafeInteger(input.origin) && input.origin >= 0), 'bad_input', '开播时刻不正确', 400);
    let origin;
    if (input.origin === undefined) {
      origin = clock().getTime();
    } else {
      whole(input.origin, 0, Number.MAX_SAFE_INTEGER, '开播时刻');
      origin = input.origin;
    }
    const stamp = JSON.stringify(exact({action: 'air', input}));
    return idempotent(id, request, stamp, () => {
      const newest = airAll.all(id)[0];
      const sequence = (newest ? decode(newest).sequence : 0) + 1;
      const key = id + '-air-' + sequence;
      const at = clock().toISOString();
      const airing = {
        key, scene: id, sequence, exhibition: exhibition.key,
        name: exhibition.name, at, origin, plan: exhibition.plan,
      };
      airAdd.run(id, sequence, key, JSON.stringify(airing));
      return {airing: airView(airing), joined: null};
    });
  }

  function joinAir(id, request, input) {
    check(Object.hasOwn(scenes, id), 'missing_scene', '查不到此展项', 404);
    check(input && typeof input === 'object', 'bad_input', '请提交接入参数', 400);
    check(typeof input.airing === 'string', 'bad_input', '缺少开播指令编号', 400);
    check(Number.isSafeInteger(input.frame), 'bad_input', '到场位置不正确', 400);
    const airing = airingRecord(input.airing);
    check(airing.scene === id, 'wrong_scene', '该开播指令不属于此展项', 409);
    const terminal = plain(input.terminal, 40, '终端名称');
    const latest = airScene.get(id);
    const latestKey = latest ? decode(latest).key : null;
    const stamp = JSON.stringify(exact({action: 'join', input: {
      airing: airing.key, terminal, frame: input.frame,
    }}));
    return idempotent(id, request, stamp, () => {
      const decision = joinDecision(airing, latestKey, input.frame);
      check(decision.ok, decision.code, decision.reason, 409);
      const existing = presentRow.get(airing.key, terminal);
      let joined;
      if (existing) {
        joined = decode(existing);
      } else {
        whole(input.frame, 0, airing.plan.frames - 1, '到场位置');
        joined = {
          terminal, airing: airing.key, from: decision.from,
          range: decision.range, frame: input.frame,
          serverFrame: frameAt(airing.origin, clock().getTime(), airing.plan.sampleRate),
          at: clock().toISOString(),
        };
        presentWrite.run(airing.key, terminal, JSON.stringify(joined));
      }
      return {airing: airView(airing), joined};
    });
  }

  function airState(id) {
    check(Object.hasOwn(scenes, id), 'missing_scene', '查不到此展项', 404);
    const row = airScene.get(id);
    return row ? airView(decode(row)) : null;
  }

  function airView(airing) {
    return {...airing, attendance: presentAll.all(airing.key).map(row =>
      attendanceSummary(decode(row), airing.plan))};
  }

  function airReport(id) {
    check(Object.hasOwn(scenes, id), 'missing_scene', '查不到此展项', 404);
    return airAll.all(id).map(row => airView(decode(row)));
  }

  return {list, desk, history, show, perform, startAir, joinAir, airState, airReport,
    close: () => db.close()};
}
