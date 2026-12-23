const sensitive = /secret|token|key|password|authorization|credential|cookie/i;

// A cause is mostly a library's error, whose message can quote what it was given. Everything from a quote or bracket on
// goes, and addresses and keys do.
const quoted = new RegExp(
  `["'\`“”„‘’‚«»‹›{<([][^]*|\\w+://\\S+|[^\\s:]+:[^\\s@]+@\\S+|\\b(?:bearer|basic|token)\\s[^]*|(?:${sensitive.source})[\\w-]*\\s*[=:][^]*|(?:sig|pwd|code|auth)[\\w-]*\\s*=[^]*`,
  'gi',
);

/** Cut first, as the pattern is slow on a long text, and before a word: half of user:password@host has no mark. */
const brief = (text: string) => (text.length > 500 ? text.slice(0, 500).replace(/\S*$/, '') : text);

function clean(key: string, value: unknown): unknown {
  if (sensitive.test(key)) return '[redacted]';
  // Errors serialise to {}; other properties (pg's detail) can quote row values, so they are left out.
  if (value instanceof Error) {
    const { name, message, stack, code } = value as Error & { code?: string };
    const cause = value.cause instanceof Error ? (value.cause as Error & { code?: string }) : undefined;
    return {
      name,
      message,
      stack,
      code,
      cause: cause && { name: cause.name, code: cause.code, message: brief(cause.message).replace(quoted, '[redacted]') },
    };
  }
  return value;
}

function line(level: string, msg: string, fields?: object) {
  // Spreading an Error would drop message and stack and keep pg's detail.
  if (fields instanceof Error) fields = { error: fields };
  return JSON.stringify({ ...fields, time: new Date().toISOString(), level, msg }, clean);
}

export const log = {
  info: (msg: string, fields?: object) => console.log(line('info', msg, fields)),
  error: (msg: string, fields?: object) => console.error(line('error', msg, fields)),
};
