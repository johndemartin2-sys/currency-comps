// api/resend-inbound.js
// Forwards mail received at currencycomps.com (for example replies to the
// sign-in emails sent from info@currencycomps.com) to the owner's mailbox.
//
// Flow: Resend receives the mail and calls this function with an
// "email.received" event. The function checks the event really came from
// Resend, fetches the message, and sends a copy to REPLY_FORWARD_TO with the
// original sender set as Reply-To, so answering the copy answers the customer.
//
// All secrets come from Vercel environment variables:
//   RESEND_FORWARD_API_KEY full-access Resend key (reads received mail, sends);
//                          falls back to RESEND_API_KEY when absent
//   RESEND_WEBHOOK_SECRET  optional; signing secret of the Resend webhook.
//                          When absent, the function looks it up in Resend
//                          (the webhook whose address ends in this file's
//                          path) and remembers it while the function is warm.
//   REPLY_FORWARD_TO       optional; defaults to the address below
//   REPLY_FORWARD_FROM     optional; defaults to the address below

const { Resend } = require("resend");

const DEFAULT_TO = "john.demartin@jdmstrategy.com";
const DEFAULT_FROM = "Currency Comps Replies <info@currencycomps.com>";

const ENDPOINT_PATH = "/api/resend-inbound";
let cachedSecret = null;

// Signing secret: from the environment if set, otherwise read from Resend.
async function getSigningSecret(resend) {
  if (process.env.RESEND_WEBHOOK_SECRET) return process.env.RESEND_WEBHOOK_SECRET;
  if (cachedSecret) return cachedSecret;
  const list = await resend.webhooks.list();
  const hooks = (list && list.data && list.data.data) || [];
  const hook = hooks.find(
    (h) =>
      h.status !== "disabled" &&
      String(h.endpoint || "").split("?")[0].replace(/\/+$/, "").endsWith(ENDPOINT_PATH)
  );
  if (!hook) return null;
  const detail = await resend.webhooks.get(hook.id);
  cachedSecret = (detail && detail.data && detail.data.signing_secret) || null;
  return cachedSecret;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// "Jane Doe <jane@example.com>" -> "jane@example.com"
function bareAddress(value) {
  const s = String(value || "").trim();
  const m = s.match(/<([^<>]+)>\s*$/);
  return (m ? m[1] : s).trim().toLowerCase();
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Build the forwarded copy from a received email. Returns null when the mail
// must not be forwarded (it came from our own sender or from the destination,
// which would bounce mail back and forth).
function buildForward(email, forwardTo, forwardFrom) {
  const sender = bareAddress(email.from);
  const ownAddress = bareAddress(forwardFrom);
  const destination = bareAddress(forwardTo);
  if (!sender || sender === ownAddress || sender === destination) return null;

  const toList = (email.to || []).join(", ");
  const attachmentCount = (email.attachments || []).length;
  const noteLines = [
    "Reply received at " + (toList || "currencycomps.com"),
    "From: " + email.from,
  ];
  if (attachmentCount > 0) {
    noteLines.push(
      "Attachments on the original: " +
        attachmentCount +
        " (not included; open the message in Resend to see them)"
    );
  }

  const text =
    noteLines.join("\n") + "\n\n----------\n\n" + (email.text || "(no text content)");
  const html =
    '<div style="font:13px Arial,sans-serif;color:#555;border-bottom:1px solid #ccc;padding-bottom:8px;margin-bottom:12px;">' +
    noteLines.map(escapeHtml).join("<br>") +
    "</div>" +
    (email.html || "<pre>" + escapeHtml(email.text || "(no content)") + "</pre>");

  return {
    from: forwardFrom,
    to: [forwardTo],
    replyTo: email.from,
    subject: email.subject || "(no subject)",
    text,
    html,
  };
}

async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  // The forwarding key needs full access (it reads received mail); the plain
  // RESEND_API_KEY set by Resend's Vercel connection can only send.
  const apiKey = process.env.RESEND_FORWARD_API_KEY || process.env.RESEND_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Reply forwarding is not configured" });
  }
  const forwardTo = process.env.REPLY_FORWARD_TO || DEFAULT_TO;
  const forwardFrom = process.env.REPLY_FORWARD_FROM || DEFAULT_FROM;

  const resend = new Resend(apiKey);

  let webhookSecret = null;
  try {
    webhookSecret = await getSigningSecret(resend);
  } catch (err) {
    console.error("resend-inbound: could not read the signing secret", err);
  }
  if (!webhookSecret) {
    return res.status(500).json({ error: "Reply forwarding is not configured" });
  }

  // 1) Verify the event came from Resend.
  let event;
  try {
    const payload = (await readRawBody(req)).toString("utf8");
    event = resend.webhooks.verify({
      payload,
      headers: {
        id: req.headers["svix-id"],
        timestamp: req.headers["svix-timestamp"],
        signature: req.headers["svix-signature"],
      },
      webhookSecret,
    });
  } catch (err) {
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  // 2) Only received mail is forwarded; any other event is acknowledged.
  if (!event || event.type !== "email.received" || !event.data || !event.data.email_id) {
    return res.status(200).json({ ignored: true });
  }

  try {
    // 3) Fetch the full message (the event carries metadata only).
    const received = await resend.emails.receiving.get(event.data.email_id);
    if (received.error || !received.data) {
      console.error("resend-inbound: could not load received email", received.error);
      return res.status(502).json({ error: "Could not load the received email" });
    }

    // 4) Send the copy.
    const message = buildForward(received.data, forwardTo, forwardFrom);
    if (!message) return res.status(200).json({ skipped: "own address" });

    const sent = await resend.emails.send(message, {
      // Resend may deliver an event more than once; this stops a second copy.
      idempotencyKey: "reply-forward/" + event.data.email_id,
    });
    if (sent.error) {
      console.error("resend-inbound: forward failed", sent.error);
      return res.status(502).json({ error: "Forward failed" });
    }
    return res.status(200).json({ forwarded: true });
  } catch (err) {
    console.error("resend-inbound: unexpected error", err);
    return res.status(500).json({ error: "Unexpected error" });
  }
}

module.exports = handler;
// Resend needs the raw, unparsed body to verify the signature.
module.exports.config = { api: { bodyParser: false } };
module.exports.buildForward = buildForward;
module.exports.bareAddress = bareAddress;
module.exports._resetSecretCache = () => { cachedSecret = null; };
