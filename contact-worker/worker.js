/**
 * Vintage64TX Contact Form Worker
 * Receives POST from contact.html, sends email via ForwardEmail API
 * Worker name: vintage64-contact
 *
 * Required environment secret (set in Cloudflare dashboard):
 *   FORWARDEMAIL_API_KEY  — your ForwardEmail API key
 *
 * Optional binding (see wrangler.toml):
 *   CONTACT_LIMITER — Workers Rate Limiting binding (limits submissions per visitor)
 */

const ALLOWED_ORIGIN = "https://vintage64tx.com";
const TO_ADDRESS     = "dewayne@vintage64tx.com";
const FROM_ADDRESS   = "noreply@vintage64tx.com";
const FROM_NAME      = "Vintage64TX Contact Form";

// ── Input limits ──────────────────────────────────────────────────────────────
const MAX_BODY_BYTES = 16 * 1024;   // whole request; a full form is far smaller
const NAME_MIN = 2, NAME_MAX = 50;
const EMAIL_MAX = 254;              // longest valid email address (RFC 5321)
const MSG_MIN = 10, MSG_MAX = 5000;

// English letters A-Z only. Each part may contain one apostrophe (O'Brien), and
// two parts may be joined by one hyphen or one space (Mary-Jane, De Leon, O'Brien-Smith).
// Curly apostrophes from phone keyboards are converted to straight ones first.
const NAME_RE  = /^[A-Za-z]+(?:'[A-Za-z]+)?(?:[ -][A-Za-z]+(?:'[A-Za-z]+)?)?$/;
const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]{2,}$/;

// Must match the <option value="..."> list in contact.html exactly
const SERVICES = new Set(["Web Build", "Linux Migration", "TPM Consulting", "General Inquiry"]);

// Oldest acceptable form age (the page records when the form loaded)
const MAX_FORM_AGE_MS = 24 * 60 * 60 * 1000;

// CORS headers returned on every response
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

// Read the body without ever holding more than MAX_BODY_BYTES in memory.
async function readCappedBody(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

// Remove control characters. Messages keep line breaks and tabs; one-line fields keep nothing.
const clean = (v, keepNewlines = false) =>
  typeof v !== "string" ? "" :
  v.normalize("NFC")
   .replace(keepNewlines ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, "")
   .trim();

const len = (s) => [...s].length; // counts characters, not bytes

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    // Only the live site may use this form handler
    if (origin !== ALLOWED_ORIGIN) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const ctype = (request.headers.get("Content-Type") || "").toLowerCase();
    if (!ctype.startsWith("application/json")) {
      return jsonResponse({ error: "Unsupported content type" }, 415);
    }

    // Per-visitor sending limit (only if the binding is configured)
    if (env.CONTACT_LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.CONTACT_LIMITER.limit({ key: ip });
      if (!success) {
        return jsonResponse({ error: "Too many messages. Please wait a minute and try again." }, 429);
      }
    }

    // Size-capped body
    const raw = await readCappedBody(request);
    if (raw === null) {
      return jsonResponse({ error: "Message too large" }, 413);
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return jsonResponse({ error: "Invalid request" }, 400);
    }

    // ── Bot traps (checked here too, so bots can't skip the page) ──────────────
    // Honeypot: real visitors never see this field. Pretend success so bots learn nothing.
    if (typeof data.v64_system_check !== "string" || data.v64_system_check !== "") {
      return jsonResponse({ success: true }, 200);
    }
    // Form timestamp must be present and plausible
    const loadedAt = Number(data.form_loaded_at);
    const now = Date.now();
    if (!Number.isFinite(loadedAt) || loadedAt > now + 10 * 60 * 1000 || now - loadedAt > MAX_FORM_AGE_MS) {
      return jsonResponse({ success: true }, 200);
    }

    // ── Field validation ──────────────────────────────────────────────────────
    const fixApos = (v) => v.replace(/[\u2018\u2019\u02BC]/g, "'");
    // One-line fields: reject (don't silently fix) anything with hidden control characters
    const oneLine = (v) => (typeof v === "string" && !/[\u0000-\u001F\u007F]/.test(v)) ? v.normalize("NFC").trim() : "";
    const first_name = fixApos(oneLine(data.first_name));
    const last_name  = fixApos(oneLine(data.last_name));
    const email      = oneLine(data.email);
    const service    = oneLine(data.service);
    const message    = clean(data.message, true);

    for (const [label, v] of [["First name", first_name], ["Last name", last_name]]) {
      if (len(v) < NAME_MIN || len(v) > NAME_MAX || !NAME_RE.test(v)) {
        return jsonResponse({ error: `${label} must be ${NAME_MIN}-${NAME_MAX} letters A-Z, with at most one hyphen or space (apostrophes like O'Brien are fine).` }, 400);
      }
    }
    if (!email || email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
      return jsonResponse({ error: "Valid email is required" }, 400);
    }
    if (!SERVICES.has(service)) {
      return jsonResponse({ error: "Please choose a service from the list" }, 400);
    }
    if (len(message) < MSG_MIN || len(message) > MSG_MAX) {
      return jsonResponse({ error: `Message must be ${MSG_MIN}-${MSG_MAX} characters` }, 400);
    }

    // Build plain-text email body
    const emailBody = [
      "New contact form submission from vintage64tx.com",
      "─────────────────────────────────────────────",
      `Name:     ${first_name} ${last_name}`,
      `Email:    ${email}`,
      `Service:  ${service}`,
      "",
      "Message:",
      message,
      "─────────────────────────────────────────────",
      "Reply directly to this email to respond to the customer.",
    ].join("\n");

    // Send via ForwardEmail API
    // Docs: https://forwardemail.net/en/email-api
    const payload = {
      from: `${FROM_NAME} <${FROM_ADDRESS}>`,
      to: TO_ADDRESS,
      replyTo: `${first_name} ${last_name} <${email}>`,
      subject: `[Contact Form] ${service} — ${first_name} ${last_name}`,
      text: emailBody,
    };

    let apiResponse;
    try {
      apiResponse = await fetch("https://api.forwardemail.net/v1/emails", {
        method: "POST",
        headers: {
          "Authorization": `Basic ${btoa(env.FORWARDEMAIL_API_KEY + ":")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.error("ForwardEmail fetch error:", err);
      return jsonResponse({ error: "Failed to reach email service" }, 502);
    }

    if (!apiResponse.ok) {
      const errText = await apiResponse.text();
      console.error("ForwardEmail API error:", apiResponse.status, errText.slice(0, 500));
      return jsonResponse({ error: "Email service error" }, 502);
    }

    return jsonResponse({ success: true }, 200);
  },
};
