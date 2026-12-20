from pathlib import Path
import sys

target = Path(sys.argv[1] if len(sys.argv) > 1 else "src/index.js")
if not target.exists():
    for candidate in ("worker.js", "index.js", "src/worker.js"):
        if Path(candidate).exists():
            target = Path(candidate)
            break

src = target.read_text(encoding="utf-8")

helpers = '''
function cleanEmailBody(rawText = "", rawHtml = "") {
  let text = rawText && rawText.trim().length > 0
    ? rawText
    : String(rawHtml || "")
        .replace(/<style[\\s\\S]*?<\\/style>/gi, "")
        .replace(/<script[\\s\\S]*?<\\/script>/gi, "")
        .replace(/<br\\s*\\/?>/gi, "\\n")
        .replace(/<\\/(p|div|tr|li|h[1-6])>/gi, "\\n")
        .replace(/<[^>]+>/g, "");

  return text
    .replace(/\\r\\n/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
}

function splitTelegramChunks(text, limit = 3800) {
  if (!text) return [""];
  if (text.length <= limit) return [text];
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    let slice = text.slice(i, i + limit);
    const lastBreak = slice.lastIndexOf("\\n");
    if (lastBreak > limit * 0.6 && i + limit < text.length) {
      slice = slice.slice(0, lastBreak);
    }
    chunks.push(slice.trim());
    i += slice.length;
  }
  return chunks.filter(Boolean);
}

async function sendFullTelegramReport(env, chatId, subject, body, fromAddr = "") {
  const cleaned = cleanEmailBody(body, "");
  const header = `Subject: ${subject || "(no subject)"}${fromAddr ? `\\nFrom: ${fromAddr}` : ""}\\n\\n`;
  const parts = splitTelegramChunks(header + cleaned, 3800);
  for (let idx = 0; idx < parts.length; idx++) {
    const prefix = parts.length > 1 ? `[${idx + 1}/${parts.length}]\\n` : "";
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: prefix + parts[idx],
        disable_web_page_preview: true,
      }),
    });
  }
}

async function runAutoForward(env) {
  if (!env.QC_KV) return;
  const rawAccounts = await env.QC_KV.get("mail_accounts", { type: "json" });
  const accounts = Array.isArray(rawAccounts) ? rawAccounts : [];
  if (!accounts.length) return;

  for (const acc of accounts) {
    if (!acc?.token || !acc?.chatId) continue;
    const res = await fetch("https://api.mail.tm/messages", {
      headers: { Authorization: `Bearer ${acc.token}` },
    });
    if (!res.ok) continue;
    const data = await res.json();
    const msgs = Array.isArray(data["hydra:member"]) ? data["hydra:member"] : [];

    for (const m of msgs) {
      const dedupKey = `forwarded:${m.id}`;
      if (await env.QC_KV.get(dedupKey)) continue;

      let fullText = m.text || "";
      let fullHtml = m.html || "";
      if (!fullText && !fullHtml && m.id) {
        const detailRes = await fetch(`https://api.mail.tm/messages/${m.id}`, {
          headers: { Authorization: `Bearer ${acc.token}` },
        });
        if (detailRes.ok) {
          const detail = await detailRes.json();
          fullText = detail.text || "";
          fullHtml = Array.isArray(detail.html) ? detail.html.join("\\n") : (detail.html || "");
        }
      }

      const cleaned = cleanEmailBody(fullText, fullHtml);
      await sendFullTelegramReport(env, acc.chatId, m.subject, cleaned, m.from?.address || "");

      if (env.FORWARD_EMAIL_WEBHOOK && env.FORWARD_TO) {
        await fetch(env.FORWARD_EMAIL_WEBHOOK, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            to: env.FORWARD_TO,
            subject: `FWD: ${m.subject || "(no subject)"}`,
            text: cleaned,
          }),
        });
      }

      await env.QC_KV.put(dedupKey, "1", { expirationTtl: 604800 });
    }
  }
}
'''

if "function cleanEmailBody(" not in src:
    src = helpers + "\n" + src

if "async scheduled(" not in src and "export default {" in src:
    src = src.replace(
        "export default {",
        "export default {\n  async scheduled(event, env, ctx) {\n    ctx.waitUntil(runAutoForward(env));\n  },",
        1,
    )

target.write_text(src, encoding="utf-8")
print(f"Patched {target}")
