// Without this Zod tries `new Function` once, which the Content-Security-Policy refuses and reports. It asks when a schema
// is made, so main.tsx imports this first.
import { config } from 'zod';

config({ jitless: true });
