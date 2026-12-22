const sensitive = /secret|token|key|password|authorization|credential/i;

function clean(key: string, value: unknown): unknown {
  if (sensitive.test(key)) return '[redacted]';
  // Errors serialise to {}; other properties (pg's detail) can quote row values, so they are left out.
  if (value instanceof Error) {
    const { name, message, stack, code } = value as Error & { code?: string };
    return { name, message, stack, code };
  }
  return value;
}

const line = (level: string, msg: string, fields?: object) =>
  JSON.stringify({ ...fields, time: new Date().toISOString(), level, msg }, clean);

export const log = {
  info: (msg: string, fields?: object) => console.log(line('info', msg, fields)),
  error: (msg: string, fields?: object) => console.error(line('error', msg, fields)),
};
