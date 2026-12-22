import { Hono } from 'hono';
import type { AppDeps } from '../contracts/deps.ts';

export function routes(_deps: AppDeps): Hono {
  return new Hono();
}
