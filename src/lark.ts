// Send a message to the SitePulse Lark group through its custom-bot webhook.

type Fetch = typeof fetch;

export async function sendText(webhookUrl: string, text: string, fetcher: Fetch = fetch) {
  // The bot only accepts messages containing its keyword.
  if (!text.includes("SitePulse")) text = "SitePulse\n" + text;
  const res = await fetcher(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ msg_type: "text", content: { text } }),
    signal: AbortSignal.timeout(30_000),
  });
  const reply: any = await res.json().catch(() => ({}));
  // Lark answers HTTP 200 even on failure; the real result is in "code".
  const code = reply.code ?? reply.StatusCode ?? (res.ok ? 0 : res.status);
  if (code !== 0) throw new Error(`Lark rejected the message: code ${code} ${reply.msg ?? ""}`.trim());
  return reply;
}

/**
 * Send a message card. If Lark refuses it (or the card has no keyword), send the plain-text
 * version instead, so a message is never lost.
 */
export async function sendCard(webhookUrl: string, card: Record<string, unknown> | null, fallbackText: string, fetcher: Fetch = fetch) {
  if (card && JSON.stringify(card).includes("SitePulse")) {
    try {
      const res = await fetcher(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_type: "interactive", card }),
        signal: AbortSignal.timeout(30_000),
      });
      const reply: any = await res.json().catch(() => ({}));
      const code = reply.code ?? reply.StatusCode ?? (res.ok ? 0 : res.status);
      if (code === 0) return reply;
      console.error(`Lark refused the card (code ${code}); sending plain text instead.`);
    } catch (e) {
      console.error(`Card not sent (${(e as Error)?.name || "error"}); sending plain text instead.`);
    }
  }
  return sendText(webhookUrl, fallbackText, fetcher);
}
