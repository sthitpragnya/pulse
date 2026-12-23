import type { OutboundMessage } from '../contracts/messages.ts';

/** Slack reads only these three as markup, so this stops mentions and links. */
export const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The first `max` UTF-16 units, never half a character. */
export const head = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const cut = (text: string, max: number) => (text.length <= max ? text : `${head(text, max - 1)}…`);
// Never leaves half an entity behind.
const fit = (line: string) => (line.length <= 3000 ? line : `${head(line, 2999).replace(/&[a-z]*$/, '')}…`);

/** Slack makes no link of a bare address here (verbatim), so our own at the end of a line is written as one. */
const linked = (line: string, baseUrl: string) => {
  const at = line.lastIndexOf(` ${baseUrl}/`) + 1;
  return at && !/[\s|]/.test(line.slice(at)) ? `${line.slice(0, at)}<${line.slice(at)}|Open>` : line;
};

export function toBlocks(msg: OutboundMessage, baseUrl?: string): object[] {
  const actions: object[] = [];
  const buttons = msg.buttons.map((b, i) => ({
    type: 'button',
    text: { type: 'plain_text', text: cut(b.label, 75) },
    action_id: `${b.id}_${i}`,
    ...(b.id === 'open' ? { url: b.value } : { value: b.value }),
  }));
  for (let i = 0; i < buttons.length && actions.length < 5; i += 25) {
    actions.push({ type: 'actions', elements: buttons.slice(i, i + 25) });
  }

  const texts: string[] = [];
  for (const line of [msg.text, ...msg.lines].filter(Boolean).map((l) => fit(baseUrl ? linked(escape(l), baseUrl) : escape(l)))) {
    const last = texts.at(-1);
    if (last !== undefined && texts.length > 1 && last.length + 1 + line.length <= 3000) texts[texts.length - 1] += `\n${line}`;
    else texts.push(line);
  }
  const room = 50 - actions.length; // Slack's limit of blocks
  if (texts.length > room) texts.splice(room - 1, texts.length, 'There is more in Pulse.');
  return [...texts.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } })), ...actions];
}
