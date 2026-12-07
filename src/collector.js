const fs = require('fs');
const path = require('path');

const SKIP = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information']);

function scanFolder(dir, depth = 0, acc = { files: 0, newest: 0, recent: '', names: [] }) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 4) scanFolder(p, depth + 1, acc);
    } else {
      acc.files++;
      if (acc.names.length < 400) acc.names.push(e.name);
      try {
        const m = fs.statSync(p).mtimeMs;
        if (m > acc.newest) { acc.newest = m; acc.recent = e.name; }
      } catch {}
    }
  }
  return acc;
}

const etags = new Map();

const norm = (s) => String(s).toLowerCase().replace(/[\s_\-.]+/g, '');
let searchCache = { at: 0, key: '', hits: {} };

function searchByName(settings, apps, force) {
  const root = settings.driveRoot;
  if (!root || settings.nameSearch === false) return {};
  const key = root + '|' + apps.map((a) => a.id + (a.match || []).join(',')).join(';');
  if (!force && searchCache.key === key && Date.now() - searchCache.at < 15 * 60 * 1000) return searchCache.hits;
  const matchers = apps.filter((a) => Array.isArray(a.match) && a.match.length)
    .map((a) => ({ id: a.id, kws: a.match.map(norm).filter((k) => k.length >= 3) }));
  const hits = {};
  let visited = 0;
  const rootAbs = path.resolve(root).toLowerCase();
  const walk = (dir, depth) => {
    if (visited > 30000) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      visited++;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
        if (depth > 0) walk(p, depth - 1);
      } else {
        const n = norm(e.name);
        for (const m of matchers) {
          if (!m.kws.some((k) => n.includes(k))) continue;
          let mt = 0;
          try { mt = fs.statSync(p).mtimeMs; } catch {}
          const h = hits[m.id];
          if (!h || mt > h.newest) hits[m.id] = { newest: mt, name: e.name, dir: path.basename(dir) };
        }
      }
    }
  };
  walk(root, 5);
  const parent = path.dirname(root);
  if (parent && path.resolve(parent).toLowerCase() !== rootAbs) {
    const skipRoot = (dir, depth) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
        if (path.resolve(p).toLowerCase() === rootAbs) continue;
        walk(p, depth - 1);
      }
      // 부모 폴더 바로 아래 파일은 검색하지 않음(개인 파일 보호)
    };
    skipRoot(parent, 3);
  }
  searchCache = { at: Date.now(), key, hits };
  return hits;
}

async function gh(url, token) {
  const headers = { 'User-Agent': 'appstatus-widget', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const prev = etags.get(url);
  if (prev) headers['If-None-Match'] = prev.etag;
  const r = await fetch(url, { headers });
  if (r.status === 304 && prev) return prev.body;
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('GitHub ' + r.status + (r.status === 403 ? ' (요청 한도, 잠시 후 자동 복구)' : ''));
  const body = await r.json();
  const et = r.headers.get('etag');
  if (et) etags.set(url, { etag: et, body });
  return body;
}

async function scanRepo(repo, token, store, ttl) {
  const cached = store.repos[repo];
  if (cached && Date.now() - cached.at < ttl) return cached.data;
  const out = { pushedAt: 0, release: '', releaseAt: 0, error: '' };
  try {
    const info = await gh(`https://api.github.com/repos/${repo}`, token);
    if (info) out.pushedAt = Date.parse(info.pushed_at) || 0;
    else out.error = '저장소를 찾을 수 없음(비공개면 토큰 필요)';
    const rel = await gh(`https://api.github.com/repos/${repo}/releases/latest`, token);
    if (rel) { out.release = rel.tag_name; out.releaseAt = Date.parse(rel.published_at) || 0; }
  } catch (e) { out.error = String(e.message || e); }
  if (out.error && cached) return { ...cached.data, error: out.error + ' · 이전 값 표시' };
  if (!out.error) store.repos[repo] = { at: Date.now(), data: out };
  return out;
}

function guessStatus(ev) {
  if (ev.repo && ev.repo.release) return 'green';
  if (ev.repo && ev.repo.pushedAt) return 'yellow';
  if (ev.folderFound && ev.files === 0) return 'red';
  if (ev.files > 0 && ev.names.every((n) => /motiv|기획|idea|아이디어|메모|조사/i.test(n))) return 'purple';
  return null;
}

async function collect(apps, settings, prevSnapshot, store, force) {
  const ttl = force ? 0 : Math.max(9, Number(settings.intervalMin) || 10) * 60 * 1000;
  store = store || { repos: {} };
  store.repos = store.repos || {};
  const root = settings.driveRoot;
  const hits = searchByName(settings, apps, force);
  const result = [];
  for (const a of apps) {
    const ev = { folderFound: false, files: 0, newest: 0, recent: '', names: [], repo: null };
    if (a.folder && (root || path.isAbsolute(a.folder))) {
      const dir = path.isAbsolute(a.folder) ? a.folder : path.join(root, a.folder);
      if (fs.existsSync(dir)) {
        ev.folderFound = true;
        const s = scanFolder(dir);
        Object.assign(ev, { files: s.files, newest: s.newest, recent: s.recent, names: s.names });
      }
    }
    const hit = hits[a.id];
    if (hit && hit.newest > ev.newest) { ev.newest = hit.newest; ev.recent = hit.name; ev.recentDir = hit.dir; }
    if (a.repo) ev.repo = await scanRepo(a.repo, settings.githubToken, store, ttl);
    const last = Math.max(ev.newest, ev.repo ? Math.max(ev.repo.pushedAt, ev.repo.releaseAt) : 0);
    result.push({
      ...a,
      lastActivity: last ? new Date(last).toISOString() : (a.lastActivity || ''),
      evidence: { files: ev.files, recent: ev.recent, recentDir: ev.recentDir || '', folderFound: ev.folderFound, drive: ev.newest,
        release: ev.repo ? ev.repo.release : '', pushedAt: ev.repo ? ev.repo.pushedAt : 0, releaseAt: ev.repo ? ev.repo.releaseAt : 0,
        error: ev.repo ? ev.repo.error : '' },
      suggest: guessStatus(ev),
    });
  }
  const prev = prevSnapshot && prevSnapshot.v === 2 ? prevSnapshot.apps : null;
  const changes = [];
  const now = Date.now();
  if (prev) {
    for (const r of result) {
      const p = prev[r.id];
      if (!p) continue;
      if (p.status !== r.status) changes.push({ at: now, text: `${r.name}: 상태 ${p.status} → ${r.status}` });
      if (r.evidence.drive && p.drive && r.evidence.drive > p.drive)
        changes.push({ at: now, text: `${r.name}: 파일 변경 (${r.evidence.recent}${r.evidence.recentDir ? ' · ' + r.evidence.recentDir : ''})` });
      if (r.evidence.pushedAt && p.gh && Math.max(r.evidence.pushedAt, r.evidence.releaseAt) > p.gh)
        changes.push({ at: now, text: `${r.name}: GitHub ${r.evidence.release && r.evidence.releaseAt > r.evidence.pushedAt ? '릴리스 ' + r.evidence.release : '푸시'}` });
    }
  }
  const snapshot = { v: 2, apps: Object.fromEntries(result.map((r) => [r.id, {
    status: r.status, drive: r.evidence.drive || 0,
    gh: Math.max(r.evidence.pushedAt || 0, r.evidence.releaseAt || 0),
  }])) };
  return { apps: result, newChanges: changes, snapshot, collectedAt: now, baseline: !prev };
}

function discover(root, apps, ignore) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const known = new Set(apps.map((a) => a.folder).filter((f) => f && !path.isAbsolute(f)).map((f) => f.split(/[\\/]/)[0].toLowerCase()));
  const skip = new Set((ignore || []).map((s) => s.toLowerCase()));
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch {}
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || known.has(e.name.toLowerCase()) || skip.has(e.name.toLowerCase())) continue;
    out.push({
      id: 'auto-' + e.name.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-'),
      name: e.name, platform: '-', status: 'purple', folder: e.name, repo: '',
      note: '새로 감지된 폴더. 이름·상태는 apps.json에서 수정하세요.', next: '상태 확인 필요',
    });
  }
  return out;
}

module.exports = { collect, discover };
