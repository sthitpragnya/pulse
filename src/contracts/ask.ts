export type ChartSpec = {
  kind: 'line' | 'bar' | 'histogram';
  title: string;
  unit: string;
  series: { label: string; points: { x: string; y: number }[] }[];
};

export type AskReply =
  | { kind: 'answer'; text: string; chart?: ChartSpec; metricIds: string[] }
  | { kind: 'clarify'; text: string; options: { metricId: string; label: string }[] }
  | { kind: 'refused'; text: string };

/** Ask implements, Slack calls. */
export type Ask = (i: {
  personId: string;
  question: string;
  surface: 'web' | 'slack_dm' | 'slack_channel' | 'slash';
  metricId?: string;
}) => Promise<AskReply>;

/** Ask implements, Slack calls. */
export type RenderPng = (spec: ChartSpec) => Buffer;
