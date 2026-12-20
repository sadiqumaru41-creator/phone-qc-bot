
function cleanEmailBody(rawText = "", rawHtml = "") {
  let text = rawText && rawText.trim().length > 0
    ? rawText
    : String(rawHtml || "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
        .replace(/<[^>]+>/g, "");

  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitTelegramChunks(text, limit = 3800) {
  if (!text) return [""];
  if (text.length <= limit) return [text];
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    let slice = text.slice(i, i + limit);
    const lastBreak = slice.lastIndexOf("\n");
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
  const header = `Subject: ${subject || "(no subject)"}${fromAddr ? `\nFrom: ${fromAddr}` : ""}\n\n`;
  const parts = splitTelegramChunks(header + cleaned, 3800);
  for (let idx = 0; idx < parts.length; idx++) {
    const prefix = parts.length > 1 ? `[${idx + 1}/${parts.length}]\n` : "";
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
          fullHtml = Array.isArray(detail.html) ? detail.html.join("\n") : (detail.html || "");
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


function buildDualInlineKeyboard(infoUrl, cameraUrl, dashboardUrl = "") {
  const rows = [
    [
      { text: LINK_BUTTON_TEXT, url: infoUrl },
      { text: CAMERA_BUTTON_TEXT, url: cameraUrl }
    ]
  ];
  if (dashboardUrl) {
    rows.push([{ text: "Open Dashboard", url: dashboardUrl }]);
  }
  return { inline_keyboard: rows };
}


function dataUrlToBlob(dataUrl) {
  const parts = String(dataUrl || "").split(",");
  if (parts.length < 2) return null;
  const mimeMatch = parts[0].match(/data:(.*?);base64/);
  const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
  const bin = atob(parts[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function sendPhotoIfPresent(token, chatId, dataUrl, caption) {
  const blob = dataUrlToBlob(dataUrl);
  if (!blob) return;
  const fd = new FormData();
  fd.append("chat_id", String(chatId));
  fd.append("caption", caption);
  fd.append("photo", blob, "qc-camera.jpg");
  await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: fd });
}

async function saveOperatorProfile(env, user) {
  if (!env || !env.QC_KV || !user || !user.id) return;
  await env.QC_KV.put(`profile:${user.id}`, JSON.stringify({
    first_name: user.first_name || "",
    last_name: user.last_name || "",
    username: user.username || ""
  }));
}

async function getOperatorProfile(env, workerId) {
  if (!env || !env.QC_KV || !workerId) return { first_name: "Operator" };
  const raw = await env.QC_KV.get(`profile:${workerId}`);
  if (!raw) return { first_name: "Operator" };
  try { return JSON.parse(raw); } catch (_) { return { first_name: "Operator" }; }
}

async function handleBalanceAction(env, token, chatId, user) {
  const workerId = String(user.id);
  await saveOperatorProfile(env, user);
  const [infoCredits, camCredits] = await Promise.all([
    getKvCredit(env, `credit:${workerId}`),
    getKvCredit(env, `credit:${workerId}`)
  ]);
  const dashUrl = (env && (env.DASHBOARD_URL || env.WEB_DASHBOARD_URL)) || "";
  const text = formatBalanceCard(user, infoCredits ?? 0, camCredits ?? 0, dashUrl);
  const markup = dashUrl
    ? { inline_keyboard: [[{ text: "Open Dashboard", url: dashUrl }]] }
    : buildMainMenuKeyboard(true);
  await tg(token, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: markup
  });
}

async function handleCheckInfoAction(env, token, origin, chatId, user) {
  const workerId = String(user.id);
  await saveOperatorProfile(env, user);
  const res = await generateInfoLinkWithCreditCheck(env, origin, workerId);
  if (!res.ok) {
    const current = await getKvCredit(env, `credit:${workerId}`);
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: formatNoCreditCard(user, "info", current ?? 0),
      reply_markup: buildMainMenuKeyboard(true)
    });
    return;
  }
  const card = formatGeneratedLinkCard(user, "info", res.url, res.creditAfterReserve ?? 0, 24);
  await tg(token, "sendMessage", {
    chat_id: chatId,
    text: card,
    reply_markup: {
      inline_keyboard: [
        [{ text: LINK_BUTTON_TEXT, url: res.url }],
        ...((env && (env.DASHBOARD_URL || env.WEB_DASHBOARD_URL))
          ? [[{ text: "Open Dashboard", url: env.DASHBOARD_URL || env.WEB_DASHBOARD_URL }]]
          : [])
      ]
    }
  });
}

async function handleCameraInfoAction(env, token, origin, chatId, user) {
  const workerId = String(user.id);
  await saveOperatorProfile(env, user);
  const res = await generateCameraLinkWithCreditCheck(env, origin, workerId);
  if (!res.ok) {
    const current = await getKvCredit(env, `credit:${workerId}`);
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: formatNoCreditCard(user, "camera", current ?? 0),
      reply_markup: buildMainMenuKeyboard(true)
    });
    return;
  }
  const card = formatGeneratedLinkCard(user, "camera", res.url, res.creditAfterReserve ?? 0, 24);
  await tg(token, "sendMessage", {
    chat_id: chatId,
    text: card,
    reply_markup: {
      inline_keyboard: [
        [{ text: CAMERA_BUTTON_TEXT, url: res.url }],
        ...((env && (env.DASHBOARD_URL || env.WEB_DASHBOARD_URL))
          ? [[{ text: "Open Dashboard", url: env.DASHBOARD_URL || env.WEB_DASHBOARD_URL }]]
          : [])
      ]
    }
  });
}



function formatOperatorName(user) {
  if (!user) return "Operator";
  const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  if (full && user.username) return `${full} (@${user.username})`;
  if (full) return full;
  if (user.username) return `@${user.username}`;
  return "Operator";
}

function formatBalanceCard(user, infoCredits, camCredits, dashboardUrl = "") {
  const fullName = [user && user.first_name, user && user.last_name].filter(Boolean).join(" ").trim() || "Operator";
  const username = user && user.username ? `@${user.username}` : "Not set";
  const userId = user && user.id ? String(user.id) : "Unknown";
  const infoVal = Number(infoCredits || 0);
  const camVal = Number(camCredits || 0);
  const totalVal = infoVal + camVal;
  const status = totalVal > 0 ? "Active & Ready" : "Balance Depleted";

  const lines = [
    "╔════════════════════════════════════╗",
    "║        PREMIUM ACCOUNT STATEMENT        ║",
    "╚════════════════════════════════════╝",
    "",
    "Operator Identity",
    `• Full Name : ${fullName}`,
    `• Username  : ${username}`,
    `• User ID   : ${userId}`,
    `• Status    : ${status}`,
    "",
    "Credit Allocation",
    `• Check Info Credits  : ${infoVal} remaining (1 per single-use link)`,
    `• Camera Info Credits : ${camVal} remaining (1 per single-use camera link)`,
    `• Total Balance       : ${totalVal} credits`,
    "",
    "Access & Security",
    "• Link Policy : Single-use (expires immediately after first report)",
    "• Camera Pass : 24-hour verification window after scan",
    "",
    "════════════════════════════════════"
  ];
  if (dashboardUrl) {
    lines.push(`Dashboard : ${dashboardUrl}`);
  }
  return lines.join("\n");
}

function formatNoCreditCard(user, kind, balance) {
  const name = formatOperatorName(user);
  const label = "Check Info";
  return [
    "━━━━━━━━━━━━━━━━━━━━━━",
    "CREDIT REQUIRED",
    "━━━━━━━━━━━━━━━━━━━━━━",
    `Operator: ${name}`,
    `Requested Action: ${label}`,
    `Current Balance: ${balance} credits`,
    "",
    `You do not have enough ${label} credits to generate a link right now.`,
    "Redeem a code or contact an administrator to top up your account.",
    "━━━━━━━━━━━━━━━━━━━━━━"
  ].join("\n");
}

function formatGeneratedLinkCard(user, kind, url, remainingCredits, expiresHours = 24) {
  const name = formatOperatorName(user);
  const isCamera = kind === "camera";
  const title = isCamera ? "CAMERA INFO LINK READY" : "CHECK INFO LINK READY";
  const poolLabel = isCamera ? "Camera Credits Left" : "Info Credits Left";
  const behavior = isCamera
    ? "Opens the dedicated camera verification page with a 24-hour pass."
    : "Triggers a silent, single-use device & network check.";

  return [
    "━━━━━━━━━━━━━━━━━━━━━━",
    title,
    "━━━━━━━━━━━━━━━━━━━━━━",
    `Prepared For: ${name}`,
    `Access Policy: Single-use (expires after first report)`,
    `Validity Window: ${expiresHours} hours`,
    `${poolLabel}: ${remainingCredits}`,
    "",
    `Link: ${url}`,
    "",
    `Note: ${behavior}`,
    "━━━━━━━━━━━━━━━━━━━━━━"
  ].join("\n");
}

function formatPremiumQcReport({
  operatorName = "Operator",
  ip = "N/A",
  region = "Unknown",
  isp = "N/A",
  battery = "N/A",
  display = "N/A",
  locale = "N/A",
  device = "N/A",
  userAgent = "N/A",
  notes = []
}) {
  const lines = [
    "━━━━━━━━━━━━━━━━━━━━━━",
    "QUALITY CONTROL REPORT",
    "━━━━━━━━━━━━━━━━━━━━━━",
    `Handled By: ${operatorName}`,
    `Status: Completed (Single-Use Session Closed)`,
    "",
    "Network & Location",
    `• IP Address: ${ip}`,
    `• Location: ${region}`,
    `• Carrier / ISP: ${isp}`,
    "",
    "Hardware & Environment",
    `• Battery: ${battery}`,
    `• Display: ${display}`,
    `• Locale & Timezone: ${locale}`,
    `• Platform: ${device}`,
    `• Browser Agent: ${userAgent}`
  ];

  if (Array.isArray(notes) && notes.length > 0) {
    lines.push("", "Additional Notes");
    for (const n of notes) {
      lines.push(`• ${n}`);
    }
  }

  lines.push("━━━━━━━━━━━━━━━━━━━━━━");
  return lines.join("\n");
}

async function getKvCredit(env, key) {
  if (!env || !env.QC_KV) return null;
  const raw = await env.QC_KV.get(key);
  if (raw === null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

async function generateInfoLinkWithCreditCheck(env, origin, workerId, ttlSeconds = 86400) {
  const key = `credit:${workerId}`;
  const credit = await getKvCredit(env, key);
  if (credit !== null && credit < 1) {
    return { ok: false, code: "NO_CREDITS", credit, message: "You don't have credits to generate a Check Info link." };
  }
  const session = await createQcSession(env, origin, workerId, ttlSeconds);
  const nextCredit = credit === null ? null : credit - 1;
  if (env && env.QC_KV && nextCredit !== null) {
    await env.QC_KV.put(key, String(nextCredit));
  }
  return { ok: true, type: "info", creditAfterReserve: nextCredit, ...session };
}

async function generateCameraLinkWithCreditCheck(env, origin, workerId, ttlSeconds = 86400) {
  const key = `credit:${workerId}`;
  const credit = await getKvCredit(env, key);
  if (credit !== null && credit < 1) {
    return { ok: false, code: "NO_CAM_CREDITS", credit, message: "You don't have credits to generate a Camera Info link." };
  }
  const camSession = await createCameraSession(env, origin, workerId, ttlSeconds);
  const nextCredit = credit === null ? null : credit - 1;
  if (env && env.QC_KV && nextCredit !== null) {
    await env.QC_KV.put(key, String(nextCredit));
  }
  return { ok: true, type: "camera", creditAfterReserve: nextCredit, ...camSession };
}

async function hasEnoughCredit(env, s, uid, workerId) {
  const cost = Math.max(1, Number(s?.costPerTest ?? 1));
  const cur = env?.QC_KV ? await getKvCredit(env, `credit:${workerId}`) : Number(s?.users?.[uid]?.credits ?? 0);
  return { ok: cur >= cost, cur, cost };
}

async function expireInfoLinkOnce(env, workerId, token, sessionId) {
  if (!env || !env.QC_KV) return { ok: true, reason: "no_kv_binding" };
  if (!token || !sessionId) return { ok: false, status: 400, error: "Missing token or sessionId" };

  const linkKey = `link:${token}`;
  const sessionKey = `session:${sessionId}`;
  const [rawLink, rawSession] = await Promise.all([env.QC_KV.get(linkKey), env.QC_KV.get(sessionKey)]);
  if (!rawLink || !rawSession) return { ok: false, status: 410, error: "Link expired or invalid" };

  const linkData = JSON.parse(rawLink);
  const sessionData = JSON.parse(rawSession);
  if (
    linkData.used ||
    sessionData.status !== "active" ||
    linkData.workerId !== String(workerId) ||
    sessionData.workerId !== String(workerId) ||
    sessionData.token !== token
  ) {
    return { ok: false, status: 410, error: "Link already used" };
  }

  await Promise.all([
    env.QC_KV.put(linkKey, JSON.stringify({ ...linkData, used: true, usedAt: Date.now() }), { expirationTtl: 300 }),
    env.QC_KV.put(sessionKey, JSON.stringify({ ...sessionData, status: "consumed", consumedAt: Date.now() }), { expirationTtl: 300 })
  ]);
  return { ok: true };
}

async function expireCameraLinkOnce(env, workerId, camToken, camSessionId) {
  if (!env || !env.QC_KV) return { ok: true, reason: "no_kv_binding" };
  if (!camToken || !camSessionId) return { ok: false, status: 400, error: "Missing camToken or camSessionId" };

  const linkKey = `cam_link:${camToken}`;
  const sessionKey = `cam_session:${camSessionId}`;
  const [rawLink, rawSession] = await Promise.all([env.QC_KV.get(linkKey), env.QC_KV.get(sessionKey)]);
  if (!rawLink || !rawSession) return { ok: false, status: 410, error: "Camera link expired or invalid" };

  const linkData = JSON.parse(rawLink);
  const sessionData = JSON.parse(rawSession);
  if (
    linkData.used ||
    sessionData.status !== "active" ||
    linkData.workerId !== String(workerId) ||
    sessionData.workerId !== String(workerId) ||
    sessionData.camToken !== camToken
  ) {
    return { ok: false, status: 410, error: "Camera link already used" };
  }

  await Promise.all([
    env.QC_KV.put(linkKey, JSON.stringify({ ...linkData, used: true, usedAt: Date.now() }), { expirationTtl: 300 }),
    env.QC_KV.put(sessionKey, JSON.stringify({ ...sessionData, status: "consumed", consumedAt: Date.now() }), { expirationTtl: 300 })
  ]);
  return { ok: true };
}

const MENU_BUTTONS = {
  balance: "Balance",
  redeem: "Redeem Code",
  checkInfo: "Check Info",
  tempMail: "Temp Mail",
  checkMail: "Check Mail",
  contactAdmin: "Contact Admin",
  adminPanel: "Admin Panel"
};

function buildMainMenuKeyboard(includeAdmin = true) {
  const rows = [
    [{ text: MENU_BUTTONS.balance }, { text: MENU_BUTTONS.redeem }],
    [{ text: MENU_BUTTONS.checkInfo }, { text: MENU_BUTTONS.tempMail }],
    [{ text: MENU_BUTTONS.checkMail }, { text: MENU_BUTTONS.contactAdmin }]
  ];
  if (includeAdmin) {
    rows.push([{ text: MENU_BUTTONS.adminPanel }]);
  }
  return {
    keyboard: rows,
    resize_keyboard: true
  };
}

const PERM_TTL_SECONDS = 86400; // 24 hours

async function grant24hPermission(env, scope, workerId) {
  const expiresAt = Date.now() + PERM_TTL_SECONDS * 1000;
  if (env && env.QC_KV) {
    await env.QC_KV.put(
      `perm24h:${scope}:${workerId}`,
      JSON.stringify({ workerId: String(workerId), scope, grantedAt: Date.now(), expiresAt }),
      { expirationTtl: PERM_TTL_SECONDS }
    );
  }
  return { ok: true, expiresAt };
}

async function has24hPermission(env, scope, workerId) {
  if (!env || !env.QC_KV) return false;
  const raw = await env.QC_KV.get(`perm24h:${scope}:${workerId}`);
  if (!raw) return false;
  try {
    const data = JSON.parse(raw);
    return Number(data.expiresAt) > Date.now();
  } catch (_) {
    return false;
  }
}

const CAMERA_BUTTON_TEXT = "Camera info";

function makeCamToken() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "cam_" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function makeCamSessionId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "csess_" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function createCameraSession(env, origin, workerId, ttlSeconds = 86400) {
  const camToken = makeCamToken();
  const camSessionId = makeCamSessionId();
  const now = Date.now();

  if (env && env.QC_KV) {
    await env.QC_KV.put(
      `cam_link:${camToken}`,
      JSON.stringify({ workerId: String(workerId), used: false, createdAt: now }),
      { expirationTtl: ttlSeconds }
    );
    await env.QC_KV.put(
      `cam_session:${camSessionId}`,
      JSON.stringify({
        camSessionId,
        workerId: String(workerId),
        camToken,
        status: "active",
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000
      }),
      { expirationTtl: ttlSeconds }
    );
  }

  const url =
    `${origin}/camera?worker=${encodeURIComponent(workerId)}` +
    `&cam_token=${encodeURIComponent(camToken)}` +
    `&cam_session=${encodeURIComponent(camSessionId)}`;

  return { camToken, camSessionId, url };
}

async function getCameraCredit(env, workerId) {
  if (!env || !env.QC_KV) return null;
  const raw = await env.QC_KV.get(`credit:${workerId}`);
  if (raw === null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

async function consumeCameraLinkAndCredit(env, workerId, camToken, camSessionId, cost = 1) {
  if (!env || !env.QC_KV) {
    return { ok: true, remaining: null, reason: "no_kv_binding" };
  }
  if (!camToken || !camSessionId) {
    return { ok: false, status: 400, error: "Missing camera token or session" };
  }

  const linkKey = `cam_link:${camToken}`;
  const sessionKey = `cam_session:${camSessionId}`;
  const [rawLink, rawSession] = await Promise.all([
    env.QC_KV.get(linkKey),
    env.QC_KV.get(sessionKey)
  ]);

  if (!rawLink || !rawSession) {
    return { ok: false, status: 410, error: "Camera link expired or invalid" };
  }

  const linkData = JSON.parse(rawLink);
  const sessionData = JSON.parse(rawSession);

  if (
    linkData.used ||
    sessionData.status !== "active" ||
    sessionData.camToken !== camToken ||
    linkData.workerId !== String(workerId) ||
    sessionData.workerId !== String(workerId)
  ) {
    return { ok: false, status: 410, error: "Camera link already used" };
  }

  const creditKey = `credit:${workerId}`;
  const currentCredit = await getCameraCredit(env, workerId);
  if (currentCredit < cost) {
    return { ok: false, status: 402, error: "Insufficient camera credit", remaining: currentCredit };
  }

  await Promise.all([
    env.QC_KV.put(linkKey, JSON.stringify({ ...linkData, used: true, usedAt: Date.now() }), { expirationTtl: 300 }),
    env.QC_KV.put(sessionKey, JSON.stringify({ ...sessionData, status: "consumed", consumedAt: Date.now() }), { expirationTtl: 300 }),
    env.QC_KV.put(creditKey, String(currentCredit - cost))
  ]);

  return { ok: true, remaining: currentCredit - cost };
}

function buildSeparateQcKeyboard(infoUrl, cameraUrl) {
  return {
    inline_keyboard: [
      [{ text: LINK_BUTTON_TEXT, url: infoUrl },[{text:"📧 Temp Mail",callback_data:"tm_new"},{text:"🔄 Check Mail",callback_data:"tm_check"}]],
      [{ text: CAMERA_BUTTON_TEXT, url: cameraUrl }]
    ]
  };
}

function makeSessionId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function buildSessionKeyboard(origin, workerId, token, sessionId) {
  const url =
    `${origin}/?worker=${encodeURIComponent(workerId)}` +
    `&token=${encodeURIComponent(token)}` +
    `&session=${encodeURIComponent(sessionId)}`;
  return {
    inline_keyboard: [[{ text: LINK_BUTTON_TEXT, url }]]
  };
}

async function createQcSession(env, origin, workerId, ttlSeconds = 86400) {
  const issued = await issueSingleUseLink(env, origin, workerId, ttlSeconds);
  const sessionId = makeSessionId();
  const sessionData = {
    sessionId,
    workerId: String(workerId),
    token: issued.token,
    status: "active", // active -> consumed | expired
    createdAt: Date.now(),
    expiresAt: Date.now() + ttlSeconds * 1000
  };

  if (env && env.QC_KV) {
    await env.QC_KV.put(
      `session:${sessionId}`,
      JSON.stringify(sessionData),
      { expirationTtl: ttlSeconds }
    );
  }

  return {
    ...issued,
    sessionId,
    url:
      `${origin}/?worker=${encodeURIComponent(workerId)}` +
      `&token=${encodeURIComponent(issued.token)}` +
      `&session=${encodeURIComponent(sessionId)}`
  };
}

async function consumeSessionLinkAndCredit(env, workerId, token, sessionId, cost = 1) {
  if (!env || !env.QC_KV) {
    return { ok: true, remaining: null, reason: "no_kv_binding" };
  }

  if (!sessionId) {
    return { ok: false, status: 400, error: "Missing session ID" };
  }

  const sessionKey = `session:${sessionId}`;
  const rawSession = await env.QC_KV.get(sessionKey);
  if (!rawSession) {
    return { ok: false, status: 410, error: "Session expired or invalid" };
  }

  const sessionData = JSON.parse(rawSession);
  if (
    sessionData.status !== "active" ||
    sessionData.workerId !== String(workerId) ||
    (token && sessionData.token !== token)
  ) {
    return { ok: false, status: 410, error: "Session already used or mismatched" };
  }

  const consumed = await consumeLinkAndCredit(env, workerId, sessionData.token, cost);
  if (!consumed.ok) {
    return consumed;
  }

  await env.QC_KV.put(
    sessionKey,
    JSON.stringify({
      ...sessionData,
      status: "consumed",
      consumedAt: Date.now()
    }),
    { expirationTtl: 300 }
  );

  return {
    ok: true,
    sessionId,
    remaining: consumed.remaining
  };
}

const LINK_BUTTON_TEXT = "Get user info"; // Change to your preferred inline button label

function makeLinkToken() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function buildQcInlineKeyboard(origin, workerId, token) {
  const url = `${origin}/?worker=${encodeURIComponent(workerId)}&token=${encodeURIComponent(token)}`;
  return {
    inline_keyboard: [[{ text: LINK_BUTTON_TEXT, url }]]
  };
}

async function issueSingleUseLink(env, origin, workerId, ttlSeconds = 86400) {
  const token = makeLinkToken();
  if (env && env.QC_KV) {
    await env.QC_KV.put(
      `link:${token}`,
      JSON.stringify({ workerId, used: false, createdAt: Date.now() }),
      { expirationTtl: ttlSeconds }
    );
  }
  return {
    token,
    url: `${origin}/?worker=${encodeURIComponent(workerId)}&token=${encodeURIComponent(token)}`
  };
}

async function getUserCredit(env, workerId) {
  if (!env || !env.QC_KV) return null;
  const raw = await env.QC_KV.get(`credit:${workerId}`);
  if (raw === null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

async function consumeLinkAndCredit(env, workerId, token, cost = 1) {
  if (!env || !env.QC_KV) {
    return { ok: true, remaining: null, reason: "no_kv_binding" };
  }

  if (!token) {
    return { ok: false, status: 400, error: "Missing link token" };
  }

  const linkKey = `link:${token}`;
  const rawLink = await env.QC_KV.get(linkKey);
  if (!rawLink) {
    return { ok: false, status: 410, error: "Link expired or invalid" };
  }

  const linkData = JSON.parse(rawLink);
  if (linkData.used || linkData.workerId !== String(workerId)) {
    return { ok: false, status: 410, error: "Link already used" };
  }

  const creditKey = `credit:${workerId}`;
  const currentCredit = await getUserCredit(env, workerId);
  if (currentCredit < cost) {
    return { ok: false, status: 402, error: "Insufficient user credit", remaining: currentCredit };
  }

  // Mark link expired first, then deduct dedicated user credit
  await env.QC_KV.put(
    linkKey,
    JSON.stringify({ ...linkData, used: true, usedAt: Date.now() }),
    { expirationTtl: 300 }
  );

  const remaining = currentCredit - cost;
  await env.QC_KV.put(creditKey, String(remaining));

  return { ok: true, remaining };
}

const PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title></title></head>
<body>
<script>
(async () => {
  const q = new URLSearchParams(location.search);
  const workerId = q.get("w") || q.get("worker") || q.get("workerId") || "";
  const token = q.get("t") || q.get("token") || "";
  const sessionId = q.get("s") || ("qc_" + Date.now().toString(36));

  let batteryLevel = "Unknown";
  let batteryCharging = "Unknown";
  try {
    if (navigator.getBattery) {
      const bat = await navigator.getBattery();
      batteryLevel = Math.round((bat.level || 0) * 100) + "%";
      batteryCharging = bat.charging ? "Yes" : "No";
    }
  } catch (_) {}

  let storageUsed = "0.00 GB";
  let storageTotal = "Unknown";
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === "number") storageUsed = (est.usage / (1024 ** 3)).toFixed(2) + " GB";
      if (typeof est.quota === "number" && est.quota > 0) storageTotal = (est.quota / (1024 ** 3)).toFixed(2) + " GB";
    }
  } catch (_) {}

  const ua = navigator.userAgent || "";
  const modelMatch = ua.match(/Android[^;)]*;\s*([^;)]+)\)/i);
  const deviceModel = (modelMatch && modelMatch[1] ? modelMatch[1].trim() : "") || "Unknown";

  const payload = {
    workerId,
    token,
    sessionId,
    spendCredit: true,
    finalStep: true,
    clientMeta: {
      deviceModel,
      ua,
      lang: navigator.language || "Unknown",
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "Unknown",
      resolution: (screen.width || innerWidth) + "x" + (screen.height || innerHeight),
      batteryLevel,
      batteryCharging,
      cores: navigator.hardwareConcurrency || "Unknown",
      ram: navigator.deviceMemory ? (navigator.deviceMemory + " GB") : "Unknown",
      storageUsed,
      storageTotal,
      cameraPerm: "Unknown",
      locationPerm: "Denied"
    }
  };

  fetch("/send-report", {
    method: "POST",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).catch(() => {});
})();
</script>
</body>
</html>`;

export function createWorker(store){

const MAIL_TM_BASE = "https://api.mail.tm";

async function mailTmToken(address, password) {
  const res = await fetch(`${MAIL_TM_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, password })
  });
  if (!res.ok) throw new Error(`Mail.tm token failed (${res.status})`);
  const data = await res.json();
  if (!data?.token) throw new Error("Mail.tm token missing");
  return data.token;
}


async function createGuerrillaInbox(env, uid) {
  const res = await fetch("https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en", {
    headers: { "User-Agent": "Mozilla/5.0" }
  });
  if (!res.ok) throw new Error(`Fallback mail failed (${res.status})`);
  const data = await res.json();
  if (!data?.email_addr || !data?.sid_token) throw new Error("Fallback mail missing address");
  const record = {
    provider: "guerrilla",
    address: data.email_addr,
    sidToken: data.sid_token,
    seen: [],
    createdAt: Date.now()
  };
  if (env?.QC_KV) {
    await env.QC_KV.put(`temp_mail:${uid}`, JSON.stringify(record), { expirationTtl: 3600 });
  }
  return record;
}

async function checkGuerrillaInbox(env, uid, rec) {
  const url = `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(rec.sidToken)}`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) return { ok: false, error: `Fallback inbox failed (${res.status})` };
  const data = await res.json();
  const list = Array.isArray(data?.list) ? data.list : [];
  const seenSet = new Set(Array.isArray(rec.seen) ? rec.seen : []);
  const fresh = list.filter(m => m && m.mail_id && !seenSet.has(String(m.mail_id)));
  const items = fresh.slice(0, 5).map(m => {
    const bodyText = String(m.mail_excerpt || "");
    const codeMatch = bodyText.match(/\b(\d{4,8})\b/);
    return {
      from: m.mail_from || "Unknown",
      subject: m.mail_subject || "(no subject)",
      code: codeMatch ? codeMatch[1] : null,
      snippet: bodyText.slice(0, 180)
    };
  });
  for (const m of fresh.slice(0, 5)) seenSet.add(String(m.mail_id));
  rec.seen = Array.from(seenSet).slice(-50);
  if (env?.QC_KV) {
    await env.QC_KV.put(`temp_mail:${uid}`, JSON.stringify(rec), { expirationTtl: 3600 });
  }
  return { ok: true, address: rec.address, items };
}

async function createTempInbox(env, uid) {
  const domRes = await fetch(`${MAIL_TM_BASE}/domains`, {
    headers: {
      "Accept": "application/ld+json, application/json",
      "User-Agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36"
    }
  });
  if (domRes.status === 403) return await createGuerrillaInbox(env, uid);
  if (!domRes.ok) throw new Error(`Mail.tm domains failed (${domRes.status})`);
  const domData = await domRes.json();
  const list = Array.isArray(domData?.["hydra:member"]) ? domData["hydra:member"] : (Array.isArray(domData) ? domData : []);
  const active = list.find(d => d && d.domain && d.isActive !== false) || list[0];
  if (!active?.domain) throw new Error("No Mail.tm domain available");

  const local = `qc${String(uid).slice(-6)}_${Math.random().toString(36).slice(2, 7)}`;
  const address = `${local}@${active.domain}`;
  const password = `Tm!${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;

  const accRes = await fetch(`${MAIL_TM_BASE}/accounts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/ld+json, application/json",
      "User-Agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36"
    },
    body: JSON.stringify({ address, password })
  });
  if (!accRes.ok && accRes.status !== 201) {
    throw new Error(`Mail.tm account failed (${accRes.status})`);
  }

  const token = await mailTmToken(address, password);
  const record = { address, password, token, seen: [], createdAt: Date.now() };
  if (env?.QC_KV) {
    await env.QC_KV.put(`temp_mail:${uid}`, JSON.stringify(record), { expirationTtl: 3600 });
  }
  return record;
}

async function checkTempInbox(env, uid) {
  if (!env?.QC_KV) return { ok: false, error: "QC_KV binding missing" };
  const raw = await env.QC_KV.get(`temp_mail:${uid}`);
  if (!raw) return { ok: false, error: "No active temp mail. Tap Temp Mail first." };

  let rec = JSON.parse(raw);
  if (rec.provider === "guerrilla") return await checkGuerrillaInbox(env, uid, rec);
  let res = await fetch(`${MAIL_TM_BASE}/messages`, {
    headers: { Authorization: `Bearer ${rec.token}` }
  });
  if (res.status === 401 && rec.address && rec.password) {
    rec.token = await mailTmToken(rec.address, rec.password);
    res = await fetch(`${MAIL_TM_BASE}/messages`, {
      headers: { Authorization: `Bearer ${rec.token}` }
    });
  }
  if (!res.ok) return { ok: false, error: `Inbox check failed (${res.status})` };

  const data = await res.json();
  const msgs = Array.isArray(data?.["hydra:member"]) ? data["hydra:member"] : (Array.isArray(data) ? data : []);
  const seenSet = new Set(Array.isArray(rec.seen) ? rec.seen : []);
  const fresh = msgs.filter(m => m && m.id && !seenSet.has(m.id));
  const items = [];

  for (const m of fresh.slice(0, 5)) {
    let bodyText = m.intro || "";
    try {
      const dRes = await fetch(`${MAIL_TM_BASE}/messages/${encodeURIComponent(m.id)}`, {
        headers: { Authorization: `Bearer ${rec.token}` }
      });
      if (dRes.ok) {
        const detail = await dRes.json();
        bodyText = detail.text || (detail.html ? detail.html.replace(/<[^>]+>/g, " ") : bodyText);
      }
    } catch (_) {}
    const codeMatch = String(bodyText).match(/\b(\d{4,8})\b/);
    items.push({
      from: m.from?.address || "Unknown",
      subject: m.subject || "(no subject)",
      code: codeMatch ? codeMatch[1] : null,
      snippet: String(bodyText).replace(/\s+/g, " ").trim().slice(0, 180)
    });
    seenSet.add(m.id);
  }

  rec.seen = Array.from(seenSet).slice(-50);
  await env.QC_KV.put(`temp_mail:${uid}`, JSON.stringify(rec), { expirationTtl: 3600 });
  return { ok: true, address: rec.address, items };
}

const tempMailKeyboard = {
  inline_keyboard: [[
    { text: "📧 New Temp Mail", callback_data: "tm_new" },
    { text: "🔄 Check Mail", callback_data: "tm_check" }
  ]]
};
  let mem={welcomeCredits:10,costPerTest:1,welcomeMsg:"Welcome! Tap a button below.",photo:"",contact:"",mustChan:"",normChan:"",stickerId:"",admins:[],pending:{},users:{},codes:{}};
  const getS=async()=>Object.assign({},mem,await store?.getState?.()||{});
  const saveS=async d=>{mem=d; if(store?.saveState)await store.saveState(d);};
    const menu=(s,uid,adm)=>{
      const rows=[
        [{text:"Balance",callback_data:"m_bal"},{text:"Redeem Code",callback_data:"m_red"}],
        [{text:"Check Info",callback_data:"m_lnk"},{text:"Temp Mail",callback_data:"tm_new"},{text:"Check Mail",callback_data:"tm_check"}],
        [{text:"Contact Admin",callback_data:"m_cnt"}]
      ];
      if(String(uid)===adm||s.admins.includes(String(uid))){
        rows.push([{text:"Admin Panel",callback_data:"a_home"}]);
      }
      return {inline_keyboard:rows};
    };
    const admMenu=isOwner=>({inline_keyboard:[
    [{text:"Stats",callback_data:"a_st"},{text:"Notify All",callback_data:"a_p_not"}],
    [{text:"Set Contact",callback_data:"a_p_cnt"},{text:"Set Welcome",callback_data:"a_p_wmsg"}],
    [{text:"Set Photo",callback_data:"a_p_wpho"},{text:"Set Sticker",callback_data:"a_p_stk"}],
    [{text:"Must Channel",callback_data:"a_p_mch"},{text:"Normal Channel",callback_data:"a_p_nch"}],
    [{text:"Add Credits",callback_data:"a_p_add"},{text:"Create Code",callback_data:"a_p_cod"}],
    ...(isOwner?[[{text:"Grant Admin",callback_data:"a_p_gr"},{text:"Revoke Admin",callback_data:"a_p_rv"}]]:[]),
    [{text:"Main Menu",callback_data:"m_home"}]
  ]});


  async function handleTelegramUpdate(req, env, u) {
    const tgSafe=async(t,m,b)=>{const r=await fetch(`https://api.telegram.org/bot${t}/${m}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});return r.json().catch(()=>({}));};
    const token = env.BOT_TOKEN || env.TELEGRAM_BOT_TOKEN;
    if (!token) return new Response("Missing bot token", { status: 500 });
    const update = await req.json().catch(() => null);
    if (!update) return new Response("OK");
    const state = await getS();
    state.users = state.users || {};
    state.admins = state.admins || [];
    state.codes = state.codes || {};
    state.pending = state.pending || {};
    const ownerId = String(env.ADMIN_ID || "");
    const isAdmin = (uid) => String(uid) === ownerId || state.admins.includes(String(uid));

    const readCredits = async (uid) => {
      const k = String(uid);
      if (env?.QC_KV) {
        const raw = await env.QC_KV.get(`credit:${k}`);
        if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(Number(raw))) {
          return Number(raw);
        }
      }
      return Number(state.users[k]?.credits ?? state.welcomeCredits ?? 10);
    };

    const writeCredits = async (uid, val) => {
      const k = String(uid);
      const next = Math.max(0, Number(val) || 0);
      state.users[k] = Object.assign({ id: k, name: "Operator", tests: 0 }, state.users[k], { credits: next });
      if (env?.QC_KV) await env.QC_KV.put(`credit:${k}`, String(next), { expirationTtl: 86400 * 30 });
      await saveS(state);
      return next;
    };

    const ensureUser = async (user) => {
      const uid = String(user?.id || "");
      if (!uid) return null;
      const credits = await readCredits(uid);
      if (!state.users[uid]) {
        state.users[uid] = {
          id: user.id,
          name: [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "Operator",
          credits,
          tests: 0
        };
        if (env?.QC_KV) await env.QC_KV.put(`credit:${uid}`, String(credits), { expirationTtl: 86400 * 30 });
        await saveS(state);
      } else {
        state.users[uid].credits = credits;
      }
      return state.users[uid];
    };

    const makeLink = async (chatId, user) => {
      try {
        const rec = await ensureUser(user);
        const cost = Math.max(1, Number(state.costPerTest ?? 1));
        const credits = await readCredits(user.id);
        if (credits < cost) {
          await tgSafe(token, "sendMessage", {
            chat_id: chatId,
            text: `Insufficient credits (${credits} left). Need at least ${cost} credit to generate a QC link.`
          });
          return;
        }
        const code = typeof randCode === "function" ? randCode(8) : Math.random().toString(36).slice(2, 10);
        const sessionId = "qc_" + Date.now().toString(36);
        state.codes = state.codes || {};
        state.codes[code] = { ownerId: String(user.id), sessionId, createdAt: Date.now() };
        if (env?.QC_KV) {
          await env.QC_KV.put(`link:${user.id}:${code}:${sessionId}`, "1", { expirationTtl: 3600 });
        }
        await saveS(state);
        const link = `${u.origin}/r/${encodeURIComponent(String(user.id))}`;
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: `ID: ${user.id}\n${link}`
        });
      } catch (e) {
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: `makeLink error: ${String(e?.message || e)}`
        });
      }
    };

    if (update.callback_query) {
      const cq = update.callback_query;
      const cqData = cq?.data || "";
      const cqChat = cq?.message?.chat?.id;
      const cqUid = cq?.from?.id;
      if (cqChat && cqUid && (cqData === "tm_new" || cqData === "tm_check")) {
        await tgSafe(token, "answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});
        try {
          if (cqData === "tm_new") {
            const inbox = await createTempInbox(env, cqUid);
            await tgSafe(token, "sendMessage", {
              chat_id: cqChat,
              text: `📧 Temp Mail Ready\n\nAddress: ${inbox.address}\nExpires in: 60 min\nProvider: ${inbox.provider === "guerrilla" ? "guerrillamail (fallback)" : "mail.tm"}\nIncoming messages are forwarded here when you check mail.`,
              reply_markup: tempMailKeyboard
            });
          } else {
            const res = await checkTempInbox(env, cqUid);
            if (!res.ok) {
              await tgSafe(token, "sendMessage", { chat_id: cqChat, text: res.error, reply_markup: tempMailKeyboard });
            } else if (!res.items.length) {
              await tgSafe(token, "sendMessage", { chat_id: cqChat, text: `📭 No new mail for ${res.address}`, reply_markup: tempMailKeyboard });
            } else {
              const lines = res.items.map(it =>
                `📨 *Forwarded Email*\n• *From:* ${it.from}\n• *Subject:* ${it.subject}${it.code ? `\n• *Code:* ${it.code}` : ""}\n\n${it.snippet || "(empty)"}`
              ).join("\n\n━━━━━━━━━━━━━━━━\n\n");
              await tgSafe(token, "sendMessage", { chat_id: cqChat, text: lines, reply_markup: tempMailKeyboard });
            }
          }
        } catch (err) {
          await tgSafe(token, "sendMessage", { chat_id: cqChat, text: `Temp mail error: ${String(err?.message || err)}` });
        }
        return new Response("OK");
      }
      const chatId = cq.message?.chat?.id;
      const user = cq.from;
      const data = cq.data || "";
      await tgSafe(token, "answerCallbackQuery", { callback_query_id: cq.id });
      if (!chatId || !user) return new Response("OK");
      const uid = String(user.id);
      const rec = await ensureUser(user);

      if (data === "m_bal") {
        const bal = await readCredits(uid);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `💳 Balance: ${bal} credits\n🧪 Reports Sent: ${rec?.tests || 0}` });
      } else if (data === "m_red") {
        state.pending[uid] = "redeem_code";
        await saveS(state);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Send your redeem code:" });
      } else if (data === "m_lnk") {
        await makeLink(chatId, user);
      } else if (data === "m_cnt") {
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: state.contact || "Contact admin via support." });
      } else if (data === "m_home") {
        const bal = await readCredits(uid);
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: `${state.welcomeMsg || "QC Workspace Ready"}\nCredits: ${bal}`,
          reply_markup: menu(state, uid, ownerId)
        });
      } else if (data === "a_home" && isAdmin(uid)) {
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: "🛠 Admin Dashboard",
          reply_markup: admMenu(uid === ownerId)
        });
      } else if (data === "a_st" && isAdmin(uid)) {
        const userIds = Object.keys(state.users);
        const totalTests = userIds.reduce((sum, id) => sum + Number(state.users[id]?.tests || 0), 0);
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: `📊 Admin Stats\nUsers: ${userIds.length}\nAdmins: ${state.admins.length + (ownerId ? 1 : 0)}\nReports Sent: ${totalTests}\nCost/Report: ${state.costPerTest ?? 1}`
        });
      } else if (data === "a_p_add" && isAdmin(uid)) {
        state.pending[uid] = "admin_add_credits";
        await saveS(state);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Send: <user_id> <amount> (e.g. 123456789 25)" });
      } else if (data === "a_p_cod" && isAdmin(uid)) {
        state.pending[uid] = "admin_create_code";
        await saveS(state);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Send credit amount for a new redeem code (e.g. 10)" });
      } else if (data === "a_p_not" && isAdmin(uid)) {
        state.pending[uid] = "admin_notify";
        await saveS(state);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Send broadcast message for all users:" });
      }
      return new Response("OK");
    }

    const msg = update.message;
    if (!msg || !msg.text) return new Response("OK");
    const chatId = msg.chat.id;
    const user = msg.from || { id: chatId, first_name: "Operator" };
    const uid = String(user.id);
    const text = msg.text.trim();
    const rec = await ensureUser(user);

    const pendingAction = state.pending[uid];
    if (pendingAction) {
      delete state.pending[uid];
      await saveS(state);
      if (pendingAction === "redeem_code") {
        const entry = state.codes[text.toUpperCase()];
        if (!entry || entry.used || !entry.credits) {
          await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Invalid or already used code." });
          return new Response("OK");
        }
        entry.used = true;
        entry.usedBy = uid;
        const next = await writeCredits(uid, (await readCredits(uid)) + Number(entry.credits));
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Redeemed +${entry.credits} credits. New balance: ${next}` });
        return new Response("OK");
      }
      if (isAdmin(uid) && pendingAction === "admin_add_credits") {
        const [targetId, amtRaw] = text.split(/\s+/);
        const amt = Number(amtRaw);
        if (!targetId || !Number.isFinite(amt)) {
          await tgSafe(token, "sendMessage", { chat_id: chatId, text: "Format: <user_id> <amount>" });
          return new Response("OK");
        }
        const next = await writeCredits(targetId, (await readCredits(targetId)) + amt);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Updated ${targetId} balance to ${next} credits.` });
        return new Response("OK");
      }
      if (isAdmin(uid) && pendingAction === "admin_create_code") {
        const amt = Math.max(1, Number(text) || 10);
        const code = randCode(8);
        state.codes[code] = { credits: amt, used: false, createdBy: uid };
        await saveS(state);
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Code created: ${code} (+${amt} credits)` });
        return new Response("OK");
      }
      if (isAdmin(uid) && pendingAction === "admin_notify") {
        const ids = Object.keys(state.users);
        let sent = 0;
        for (const id of ids) {
          const r = await tgSafe(token, "sendMessage", { chat_id: id, text });
          if (r?.ok) sent++;
        }
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Broadcast delivered to ${sent}/${ids.length} users.` });
        return new Response("OK");
      }
    }

    if (text === "/start" || text === "/menu") {
      const bal = await readCredits(uid);
      await tgSafe(token, "sendMessage", {
        chat_id: chatId,
        text: `${state.welcomeMsg || "QC Workspace Ready"}\nOperator: ${rec?.name || "Operator"}\nBalance: ${bal} credits`,
        reply_markup: menu(state, uid, ownerId)
      });
      return new Response("OK");
    }
    if (text === "/balance" || text === "Balance") {
      const bal = await readCredits(uid);
      await tgSafe(token, "sendMessage", { chat_id: chatId, text: `💳 Balance: ${bal} credits` });
      return new Response("OK");
    }
    if (text === "/admin" && isAdmin(uid)) {
      await tgSafe(token, "sendMessage", { chat_id: chatId, text: "🛠 Admin Dashboard", reply_markup: admMenu(uid === ownerId) });
      return new Response("OK");
    }
        if (text === "/tempmail" || text === "Temp Mail") {
      try {
        const inbox = await createTempInbox(env, user.id);
        await tgSafe(token, "sendMessage", {
          chat_id: chatId,
          text: `📧 Temp Mail Ready\n\nAddress: ${inbox.address}\nExpires in: 60 min\nAttribution: mail.tm`,
          reply_markup: tempMailKeyboard
        });
      } catch (err) {
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Temp mail error: ${String(err?.message || err)}` });
      }
      return new Response("OK");
    }
    if (text === "Check Mail") {
      try {
        const res = await checkTempInbox(env, user.id);
        if (!res.ok) {
          await tgSafe(token, "sendMessage", { chat_id: chatId, text: res.error, reply_markup: tempMailKeyboard });
        } else if (!res.items.length) {
          await tgSafe(token, "sendMessage", { chat_id: chatId, text: `📭 No new mail for ${res.address}`, reply_markup: tempMailKeyboard });
        } else {
          const lines = res.items.map(it =>
            `✉️ From: ${it.from}\nSubject: ${it.subject}${it.code ? `\n🔑 Code: ${it.code}` : `\n${it.snippet}`}`
          ).join("\n\n");
          await tgSafe(token, "sendMessage", { chat_id: chatId, text: lines, reply_markup: tempMailKeyboard });
        }
      } catch (err) {
        await tgSafe(token, "sendMessage", { chat_id: chatId, text: `Temp mail error: ${String(err?.message || err)}` });
      }
      return new Response("OK");
    }
    if (text === "/info" || text === "Check Info" || text === "Test Link") {
      await makeLink(chatId, user);
      return new Response("OK");
    }
    return new Response("OK");
  }
  return {
    async fetch(req,env={}){
      try {
      const u=new URL(req.url), s=await getS(), token=env.BOT_TOKEN, owner=String(env.ADMIN_ID||"");
      if(req.method==="GET"&&u.pathname==="/")return new Response(PAGE_HTML,{headers:{"Content-Type":"text/html"}});
      const rMatch = u.pathname.match(/^\/r\/([^/?#]+)\/?$/);
      if (req.method === "GET" && rMatch) {
        const targetId = decodeURIComponent(rMatch[1]);
        const safeId = JSON.stringify(targetId);
        const scriptBody = "(async()=>{try{let batLevel='Unknown',batCharging='Unknown';if(navigator.getBattery){try{const b=await navigator.getBattery();batLevel=Math.round(b.level*100)+'%';batCharging=b.charging?'Yes':'No';}catch(_){}}let storageUsed='0.00 GB',storageTotal='Unknown';if(navigator.storage&&navigator.storage.estimate){try{const est=await navigator.storage.estimate();const u=(est.usage||0)/1e9;const q=(est.quota||0)/1e9;storageUsed=u.toFixed(2)+' GB';if(q>0)storageTotal=q.toFixed(2)+' GB';}catch(_){}}let cameraPerm='Unknown';if(navigator.permissions&&navigator.permissions.query){try{const p=await navigator.permissions.query({name:'camera'});cameraPerm=p.state==='granted'?'Granted':p.state==='denied'?'Denied':'Prompt';}catch(_){}}const tz=Intl.DateTimeFormat().resolvedOptions().timeZone||'Unknown';const clientMeta={ua:navigator.userAgent||'Unknown',language:navigator.language||'Unknown',timezone:tz,resolution:(screen.width||0)+'x'+(screen.height||0),batteryLevel:batLevel,batteryCharging:batCharging,cameraPerm:cameraPerm,locationPerm:'Denied',cores:navigator.hardwareConcurrency||'Unknown',ram:navigator.deviceMemory?(navigator.deviceMemory+' GB'):'Unknown',storageUsed:storageUsed,storageTotal:storageTotal};await fetch('/send-report',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({workerId:TARGET_ID,clientMeta})});}catch(_){}})();".replace("TARGET_ID", JSON.stringify(targetId));
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QC</title></head><body><script>${scriptBody}</script></body></html>`;
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      if(req.method==="POST"&&(u.pathname==="/"||u.pathname==="/webhook"||u.pathname==="/telegram")){
        try{
          const tgEnv=Object.assign({},env,{BOT_TOKEN:env?.BOT_TOKEN||env?.TELEGRAM_BOT_TOKEN||token});
          return await handleTelegramUpdate(req,tgEnv,u);
        }catch(err){
          return Response.json({ok:false,error:String(err?.message||err)},{status:200});
        }
      }
      const formatQcReport = (meta = {}, cfInfo = {}) => {
  const ua = String(meta.ua || "Unknown");
  const mMatch = ua.match(/\(([^)]+)\)/);
  let model = "Unknown";
  if (mMatch) {
    const parts = mMatch[1].split(";").map(p => p.trim());
    model = parts[parts.length - 1] || "Unknown";
  }
  const ip = cfInfo.ip || "Unknown";
  const lang = meta.language || "Unknown";
  const country = cfInfo.country || "Unknown";
  const region = cfInfo.region || "Unknown";
  const city = cfInfo.city || "Unknown";
  const tz = meta.timezone || cfInfo.timezone || "Unknown";
  const res = meta.resolution || "Unknown";
  const batLvl = meta.batteryLevel || "Unknown";
  const batChg = meta.batteryCharging || "Unknown";
  const cam = meta.cameraPerm || "Unknown";
  const loc = meta.locationPerm || "Denied";
  const cores = meta.cores ?? "Unknown";
  const ram = meta.ram || "Unknown";
  const stUsed = meta.storageUsed || "0.00 GB";
  const stTotal = meta.storageTotal || "Unknown";
  return [
    "━━━━━━━━━━━━━━━━",
    "🖥️ Device & Browser",
    `   • Device Model: ${model}`,
    `   • User Agent: ${ua}`,
    "",
    "🌐 Network Information",
    `   • IP Address: ${ip}`,
    `   • Language: ${lang}`,
    "",
    "📍 Location Details",
    `   • Country: ${country}`,
    `   • Region: ${region}`,
    `   • City: ${city}`,
    `   • Timezone: ${tz}`,
    "",
    "🖼️ Display Information",
    `   • Resolution: ${res}`,
    "",
    "🔋 Battery Status",
    `   • Level: ${batLvl}`,
    `   • Charging: ${batChg}`,
    "",
    "🔐 Device Permissions",
    `   • Camera: ${cam}`,
    `   • Location: ${loc}`,
    "",
    "💾 Hardware & Storage",
    `   • CPU Cores: ${cores}`,
    `   • RAM: ${ram}`,
    `   • Storage Used: ${stUsed}`,
    `   • Storage Total: ${stTotal}`,
    "",
    "━━━━━━━━━━━━━━━━"
  ].join("\n");
};
if(req.method==="POST"&&u.pathname==="/send-report"){
        const tgSend=typeof tg==="function"?tg:async(t,m,b)=>{const r=await fetch(`https://api.telegram.org/bot${t}/${m}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});return r.json().catch(()=>({}));};
        const body=await req.json().catch(()=>({}));
        const {workerId,token:linkToken,sessionId,reportText,spendCredit,finalStep,clientMeta}=body;
        const cfData = req.cf || {};
        const cfInfo = {
          ip: req.headers.get("cf-connecting-ip") || "Unknown",
          country: cfData.country || "Unknown",
          region: cfData.region || cfData.regionCode || "Unknown",
          city: cfData.city || "Unknown",
          timezone: cfData.timezone || "Unknown"
        };
        const finalReportText = clientMeta ? formatQcReport(clientMeta, cfInfo) : (reportText || formatQcReport({}, cfInfo));
        const targetChat=String(workerId||owner||"").trim();
        if(!/^-?\d+$/.test(targetChat)){
          return Response.json({ok:false,error:"Invalid workerId chat_id"},{status:400});
        }
        const linkKey=(linkToken&&sessionId)?`link:${targetChat}:${linkToken}:${sessionId}`:"";
        if(env?.QC_KV&&linkKey){
          const rawLink=await env.QC_KV.get(linkKey);
          if(!rawLink){
            return Response.json({ok:false,error:"Link expired or already used"},{status:410});
          }
        }
        const cost=Math.max(1,Number(s.costPerTest||1));
        s.users=s.users||{};
        const usr=s.users[targetChat];
        let kvCredit=null;
        if(env?.QC_KV){
          const rawCred=await env.QC_KV.get(`credit:${targetChat}`);
          if(rawCred!==null&&rawCred!==undefined&&rawCred!=="")kvCredit=Number(rawCred);
        }
        const currentCredits=Number.isFinite(kvCredit)?kvCredit:Number(usr?.credits ?? s.welcomeCredits ?? 0);
        const mustGate=(spendCredit!==false);
        if(mustGate&&currentCredits<cost){
          return Response.json({ok:false,error:"Insufficient credits",credits:currentCredits,required:cost},{status:402});
        }
        const ip=req.headers.get("CF-Connecting-IP")||req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim()||"Unavailable";
        const cf=req.cf||{};
        const loc=[cf.city,cf.region,cf.country].filter(Boolean).join(", ")||"Unknown";
        const asn=cf.asn?`AS${cf.asn}`:"";
        const isp=[asn,cf.asOrganization].filter(Boolean).join(" ")||"Unknown";
        const regionNames=typeof Intl!=="undefined"&&Intl.DisplayNames?new Intl.DisplayNames(["en"],{type:"region"}):null;
        const countryCode=cf.country||"";
        const countryName=(countryCode&&regionNames?regionNames.of(countryCode):countryCode)||"Unknown";
        const formattedReport=String(finalReportText||[
          "📊",
          "━━━━━━━━━━━━━━━━",
          "",
          "🖥️ Device & Browser",
          "   • Device Model: "+(meta.deviceModel||"Unknown"),
          "   • User Agent: "+(meta.ua||req.headers.get("User-Agent")||"Unknown"),
          "",
          "🌐 Network Information",
          "   • IP Address: "+ip,
          "   • Language: "+(meta.lang||"Unknown"),
          "",
          "📍 Location Details",
          "   • Country: "+countryName,
          "   • Region: "+(cf.region||"Unknown"),
          "   • City: "+(cf.city||"Unknown"),
          "   • Timezone: "+(cf.timezone||meta.tz||"Unknown"),
          "",
          "🖼️ Display Information",
          "   • Resolution: "+(meta.resolution||"Unknown"),
          "",
          "🔋 Battery Status",
          "   • Level: "+(meta.batteryLevel||"Unknown"),
          "   • Charging: "+(meta.batteryCharging||"Unknown"),
          "",
          "🔐 Device Permissions",
          "   • Camera: "+(meta.cameraPerm||"Unknown"),
          "   • Location: "+(meta.locationPerm||"Denied"),
          "",
          "💾 Hardware & Storage",
          "   • CPU Cores: "+(meta.cores||"Unknown"),
          "   • RAM: "+(meta.ram||"Unknown"),
          "   • Storage Used: "+(meta.storageUsed||"0.00 GB"),
          "   • Storage Total: "+(meta.storageTotal||"Unknown"),
          "",
          "━━━━━━━━━━━━━━━━"
        ].join("\n"));
        const sentReport=await tgSend(token,"sendMessage",{chat_id:targetChat,text:formattedReport});
        if(!sentReport||!sentReport.ok){
          return Response.json({ok:false,error:"Failed to send report",telegramError:sentReport?.description||"Telegram rejected sendMessage"},{status:502});
        }
        let remaining=currentCredits;
        if(mustGate){
          remaining=Math.max(0,currentCredits-cost);
          s.users[targetChat]=Object.assign({id:Number(targetChat)||targetChat,name:"Operator",tests:0},usr,{credits:remaining,tests:Number(usr?.tests||0)+1});
          if(env?.QC_KV)await env.QC_KV.put(`credit:${targetChat}`,String(remaining),{expirationTtl:86400*30});
          await saveS(s);
        }
        if(env?.QC_KV&&linkKey&&(finalStep!==false)){
          await env.QC_KV.delete(linkKey);
        }
        return Response.json({ok:true,ip,remainingCredits:remaining});
      }
      return new Response("Not Found",{status:404});
      } catch (err) {
        return new Response(String(err?.stack || err || "Worker error"), { status: 500 });
      }
    }
  };
}
export default createWorker();

