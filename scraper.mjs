// Забирает график отключений ДТЭК (Одесса) из открытого JSON-зеркала и сохраняет в schedule.json
import fs from 'node:fs';

const SOURCES = (
  process.env.SOURCE_URLS
    ? process.env.SOURCE_URLS.split(',').map((s) => s.trim()).filter(Boolean)
    : [
        'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/odesa.json',
        'https://raw.githubusercontent.com/AlexSoft132/outage-data/main/data/odesa.json',
      ]
);
const QUEUE = process.env.QUEUE || '2.2';
const OUT = 'schedule.json';

const kyivDate = (ts) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' }).format(new Date(ts * 1000));

const kyivDateTime = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Kyiv',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  return `${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}`;
};

function parseFeed(ds) {
  const collected = {};
  for (const [ts, groups] of Object.entries(ds?.fact?.data ?? {})) {
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || !groups || typeof groups !== 'object') continue;
    const date = kyivDate(tsNum);
    for (const [groupKey, hours] of Object.entries(groups)) {
      const m = groupKey.match(/(\d+(?:\.\d+)?)$/);
      if (!m || !hours || typeof hours !== 'object' || Object.keys(hours).length === 0) continue;
      const q = m[1];
      collected[q] ??= { days: {} };
      collected[q].days[date] = Array.from({ length: 24 }, (_, i) => hours[String(i + 1)] ?? 'yes');
    }
  }
  const queues = Object.fromEntries(
    Object.entries(collected).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
  );
  if (!queues[QUEUE] || Object.keys(queues[QUEUE].days).length === 0) {
    throw new Error(`Очередь ${QUEUE} не найдена в fact.data`);
  }

  const rawUpdate = typeof ds?.fact?.update === 'string' ? ds.fact.update.trim() : '';
  const sourceUpdate = rawUpdate || kyivDateTime(ds?.lastUpdated) || null;
  const lastUpdatedMs = ds?.lastUpdated ? Date.parse(ds.lastUpdated) : 0;
  const attention =
    typeof ds?.attention?.text === 'string' && ds.attention.text.trim()
      ? ds.attention.text.trim()
      : null;
  const emergency = Boolean(
    ds?.meta?.emergency || (attention && /екстре|аварійн/i.test(attention))
  );

  return {
    sourceOk: ds?.lastUpdateStatus?.ok !== false,
    lastUpdatedMs: Number.isFinite(lastUpdatedMs) ? lastUpdatedMs : 0,
    result: {
      queue: QUEUE,
      source_update: sourceUpdate,
      emergency,
      attention,
      days: queues[QUEUE].days,
      queues,
    },
  };
}

async function fetchSource(url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}t=${Date.now()}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'dtek-odesa-schedule-bot/2.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  const data = await res.json();
  return { url, ...parseFeed(data) };
}

try {
  const todayKyiv = kyivDate(Date.now() / 1000);
  const candidates = [];
  const errors = [];

  for (const url of SOURCES) {
    try {
      const item = await fetchSource(url);
      candidates.push(item);
      const hasToday = Boolean(item.result.days[todayKyiv]);
      if (item.sourceOk && hasToday) break;
    } catch (err) {
      errors.push(`${url}: ${err.message}`);
    }
  }

  if (candidates.length === 0) {
    throw new Error(`Не удалось получить данные ни из одного источника:\n${errors.join('\n')}`);
  }

  candidates.sort((a, b) => b.lastUpdatedMs - a.lastUpdatedMs);
  const best = candidates[0];
  const { result } = best;

  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
  const same =
    prev &&
    JSON.stringify(prev.queues) === JSON.stringify(result.queues) &&
    prev.source_update === result.source_update &&
    Boolean(prev.emergency) === result.emergency &&
    (prev.attention ?? null) === result.attention;

  if (!same) {
    fs.writeFileSync(OUT, JSON.stringify({ ...result, updated: new Date().toISOString() }, null, 2));
    console.log(`schedule.json обновлён (источник: ${best.url}, source_update: ${result.source_update})`);
  } else {
    console.log(`Без изменений (источник: ${best.url})`);
  }
} catch (e) {
  console.error('Ошибка:', e.message);
  process.exitCode = 1;
}
