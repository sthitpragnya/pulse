export type OutboundMessage = {
  text: string;
  lines: string[];
  buttons: { id: 'follow' | 'open' | 'choose_metric'; label: string; value: string }[];
  png?: { data: Buffer; alt: string };
};

/** Slack implements, Pipeline calls. */
export interface Messenger {
  sendDm(
    personId: string,
    msg: OutboundMessage,
    opts?: { thread?: { channel: string; ts: string } },
  ): Promise<{ channel: string; ts: string } | { undeliverable: string }>;
}
