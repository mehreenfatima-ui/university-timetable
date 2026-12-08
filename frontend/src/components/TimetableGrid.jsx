import { WEEKDAYS, dayLabel, minToTime } from "../lib/format.js";

// Read-only weekly grid. items: [{id, day, start, end, title, sub, room, tone}]
const PX_PER_MIN = 0.85;
export default function TimetableGrid({ items, days = WEEKDAYS, dayStart = 480, dayEnd = 960 }) {
  const start = Math.min(dayStart, ...items.map((i) => i.start));
  const end = Math.max(dayEnd, ...items.map((i) => i.end));
  const hours = [];
  for (let m = Math.floor(start / 60) * 60; m < end; m += 60) hours.push(m);
  const top = Math.floor(start / 60) * 60;
  const height = (Math.ceil(end / 60) * 60 - top) * PX_PER_MIN;
  const extraDays = [...new Set(items.map((i) => i.day))].filter((d) => !days.includes(d));
  const cols = [...days, ...extraDays];
  return (
    <div className="grid-scroll">
      <div className="tt-grid" style={{ gridTemplateColumns: `64px repeat(${cols.length}, minmax(150px, 1fr))` }}>
        <div className="tt-corner" />
        {cols.map((d) => <div key={d} className="tt-dayhead">{dayLabel(d)}</div>)}
        <div className="tt-hours" style={{ height }}>
          {hours.map((m) => <span key={m} style={{ top: (m - top) * PX_PER_MIN }}>{minToTime(m)}</span>)}
        </div>
        {cols.map((d) => (
          <div key={d} className="tt-col" style={{ height }}>
            {hours.map((m) => <i key={m} className="tt-line" style={{ top: (m - top) * PX_PER_MIN }} />)}
            {items.filter((i) => i.day === d).map((i) => (
              <div key={i.id} className={`tt-block ${i.tone || "t0"}`}
                style={{ top: (i.start - top) * PX_PER_MIN, height: Math.max((i.end - i.start) * PX_PER_MIN - 2, 22) }}
                title={`${i.title}\n${minToTime(i.start)}–${minToTime(i.end)}\n${i.sub || ""}${i.room ? " · " + i.room : ""}`}>
                <b>{i.title}</b>
                <span>{minToTime(i.start)}–{minToTime(i.end)}</span>
                {i.sub && <span>{i.sub}</span>}
                {i.room && <span className="mono">{i.room}</span>}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
export const toneFor = (n) => `t${Math.abs(Number(n) || 0) % 6}`;
