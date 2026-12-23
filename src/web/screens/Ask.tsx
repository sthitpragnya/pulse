import { type ReactNode, useEffect, useRef, useState } from 'react';
import { asFailure, call, type Failure, type Reply } from '../api.ts';
import { axis, BarChart, COLORS, LineChart, Numbers } from '../components/charts.tsx';
import { Failed, Form, Head, LoadError, Loading, NoAccess } from '../components/ui.tsx';
import { useLoad } from '../hooks.ts';
import { Link } from '../nav.tsx';
import type { ChartSpec } from '../../contracts/ask.ts';
import { metricLink } from '../../contracts/paths.ts';
import { formatValue } from '../../metrics/format.ts';
import type { ScreenProps } from '../main.tsx';

type Turn = { said: string; question: string; reply?: Reply<'POST /api/ask'>; error?: Failure };
type Metric = { id: string; name: string };

/** Exact commands, so that they are answered with AI off too. */
const TRY = [['last week', 'last-week'], ['this week', 'this-week'], ['last month vs previous', 'last-month vs previous']] as const;

function Chart({ spec }: { spec: ChartSpec }) {
  const [picked, setPicked] = useState<number>();
  const { kind, series, title, unit } = spec;
  const names = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))];
  // Dates sort as text; metrics with gaps would come out of order. The earlier period stands first.
  if (kind === 'line') names.sort();
  const values = series.map((s) => names.map((x) => s.points.find((p) => p.x === x)?.y));
  const read = (k: number) =>
    `${names[k]}: ${series.flatMap((s, i) => (values[i]![k] === undefined ? [] : `${formatValue(values[i]![k]!, unit)}${series.length > 1 ? ` ${s.label}` : ''}`)).join(', ')}`;
  if (!names.length) return null;
  return (
    <div className="card sec">
      <h3>{title}</h3>
      {series.length > 1 && (
        <div className="key">{series.map((s, i) => <span key={i}><i style={{ background: COLORS[i] }} />{s.label}</span>)}</div>
      )}
      <p aria-live="polite" className="mut">{picked === undefined ? 'Point at the chart, or tap it, to read it.' : read(picked)}</p>
      {kind === 'line' ? (
        <>
          <LineChart
            label={title}
            xs={names.map((_, i) => (names.length > 1 ? i / (names.length - 1) : 0.5))}
            series={values}
            ends={[names[0]!, names.length > 1 ? names.at(-1)! : '']}
            picked={picked ?? (names.length === 1 ? 0 : undefined)}
            onPick={setPicked}
          />
          <p className="mut">Axis starts at {formatValue(axis(series.flatMap((s) => s.points.map((p) => p.y)))[0], unit)}.</p>
        </>
      ) : <BarChart names={names} series={values} read={read} onPick={setPicked} />}
      <Numbers
        columns={[kind === 'line' ? 'When' : kind === 'bar' ? 'Period' : 'Range', ...series.map((s) => s.label)]}
        rows={names.map((name, k) => ({ key: name, cells: [name, ...values.map((ys) => (ys[k] === undefined ? '' : formatValue(ys[k], unit)))] }))}
      />
    </div>
  );
}

const Bubble = ({ who, mine, children }: { who: string; mine?: boolean; children: ReactNode }) => (
  <div className="msg">
    <div className={mine ? 'av me' : 'av'} aria-hidden="true">{[...who][0]}</div>
    <div><strong>{who}</strong>{children}</div>
  </div>
);

function Answer({ reply, metrics, choose }: {
  reply: Reply<'POST /api/ask'>; metrics: Metric[] | undefined; choose: (option: { metricId: string; label: string }) => void;
}) {
  if (reply.kind === 'refused') return <p>{reply.text}</p>;
  if (reply.kind === 'clarify') {
    return (
      <>
        <p>{reply.text}</p>
        <div className="acts">
          {reply.options.map((o) => <button key={o.metricId} type="button" className="bt2" onClick={() => choose(o)}>{o.label}</button>)}
        </div>
      </>
    );
  }
  const used = reply.metricIds.map((id) => metrics?.find((m) => m.id === id));
  if (metrics && used.includes(undefined)) return <p>You can no longer see every metric in this answer.</p>;
  return (
    <>
      <p className="text">{reply.text}</p>
      {reply.chart && <Chart spec={reply.chart} />}
      {metrics && used.length > 0 && (
        <p className="mut uses">Uses {used.map((m, i) => <span key={m!.id}>{i > 0 && ', '}<Link to={metricLink('', m!.id)}>{m!.name}</Link></span>)}</p>
      )}
    </>
  );
}

export function Ask({ me }: ScreenProps) {
  // Read again after each answer: what can no longer be seen is taken out of the earlier ones too.
  const { data, error, again, refresh } = useLoad((signal) => call('GET /api/metrics', {}, { signal }), []);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const last = useRef<HTMLDivElement>(null);
  const waiting = turns.some((t) => !t.reply && !t.error);

  async function ask(question: string, option?: { metricId: string; label: string }) {
    if (waiting || !question.trim()) return;
    const asked: Turn = { said: option?.label ?? question, question };
    const end = (how: Partial<Turn>) => setTurns((all) => all.map((t) => (t === asked ? { ...t, ...how } : t)));
    setTurns((all) => [...all, asked]);
    field.current!.focus();
    try {
      end({ reply: await call('POST /api/ask', { question, ...(option && { metricId: option.metricId }) }) });
      refresh();
    } catch (e) {
      end({ error: asFailure(e) });
      if (!option) setText((typed) => typed || question);
    }
  }
  useEffect(() => {
    void last.current?.scrollIntoView({ block: 'nearest' }); // newer browsers answer with a promise
  }, [turns]);

  return (
    <>
      <Head title="Ask">Ask about any metric you can see. Admins can see what you ask.</Head>
      <div className="col talk">
        {turns.length > 0 ? (
          <div className="col talk" aria-live="polite">
            {turns.map((t, i) => (
              <div className="col talk" key={i} ref={i === turns.length - 1 ? last : null}>
                <Bubble who={me.name} mine><p>{t.said}</p></Bubble>
                {t.error ? <Failed error={t.error} /> : (
                  <Bubble who="Pulse">
                    {t.reply
                      ? <Answer reply={t.reply} metrics={data?.metrics} choose={(option) => ask(t.question, option)} />
                      : <p role="status">Looking that up…</p>}
                  </Bubble>
                )}
              </div>
            ))}
          </div>
        ) : error ? <LoadError what="Your metrics" again={again} />
        : !data ? <Loading what="your metrics" />
        : !data.metrics.length ? <NoAccess />
        : (
          <div className="tint sec">
            <strong>Try one of these</strong>
            <div className="acts">
              {data.metrics.slice(0, 3).map((m, i) => (
                <button key={m.id} type="button" className="bt2" onClick={() => ask(`${m.name} ${TRY[i]![1]}`)}>{m.name} {TRY[i]![0]}</button>
              ))}
            </div>
          </div>
        )}
        <Form className="row" send={() => { if (!waiting) { setText(''); void ask(text); } }}>
          <label className="f grow">
            Your question
            <input ref={field} value={text} onChange={(e) => setText(e.target.value)} maxLength={500} required placeholder="signups last week" />
          </label>
          <button className="btn" aria-disabled={waiting}>Ask</button>
        </Form>
      </div>
    </>
  );
}
