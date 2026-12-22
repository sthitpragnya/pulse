import { Hono } from 'hono';
import type { AppDeps } from '../server/app.ts';

export function routes(_deps: AppDeps): Hono {
  return new Hono();
}
