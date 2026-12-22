import { isDev } from './env.ts';
import { log } from './log.ts';

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** Writes the mail to the log. Mails carry sign-in links, so never in production. */
export const devMailer: Mailer = {
  async send(to, subject, text) {
    if (!isDev(process.env.NODE_ENV)) throw new Error('the development mailer is refused in production');
    log.info('mail', { to, subject, text });
  },
};
