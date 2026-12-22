const sensitive = /secret|token|key|password|authorization|credential|cookie/i;

function clean(key: string, value: unknown): unknown {
  if (sensitive.test(key)) return '[redacted]';
  // Errors serialise to {}; other properties (pg's detail) can quote row values, so they are left out.
  if (value instanceof Error) {
    const { name, message, stack, code } = value as Error & { code?: string };
    return { name, message, stack, code };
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
