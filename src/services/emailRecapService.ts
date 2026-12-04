import nodemailer from "nodemailer";

/**
 * Server-Side Automatic Recap Email Notification Service
 *
 * Security & Reliability Guarantees:
 * - Runs strictly on the backend (server.ts) — NEVER exposes SMTP/API credentials to the browser.
 * - Fixed recipient (`soukaina@eppnatur.es`, overridable only via server env `MESH_RECAP_EMAIL_TO`).
 * - Fixed subject (`PENDING INVOICE RECAP`).
 * - Strictly excludes expected Excel references, expected quantities, and comparison data.
 * - Idempotent by `invoiceId + attemptNumber`: prevents duplicate deliveries on retries/concurrent requests.
 * - Honest delivery reporting: NEVER claims success unless the email provider confirms delivery.
 */

export const DEFAULT_RECAP_RECIPIENT = "soukaina@eppnatur.es";
export const RECAP_EMAIL_SUBJECT = "PENDING INVOICE RECAP";

export interface RecapEmailRequestPayload {
  invoiceId: string;
  invoiceNumber: string;
  supplier?: string;
  invoiceDate: string;
  operatorName: string;
  submittedAt: string;
  attemptNumber: number;
  forceRetry?: boolean;
}

export interface RecapEmailDeliveryResult {
  sent: boolean;
  deduplicated?: boolean;
  status: "sent" | "failed" | "not_configured";
  idempotencyKey: string;
  recipient: string;
  subject: string;
  provider?: string;
  messageId?: string;
  attemptedAt: string;
  sentAt?: string;
  error?: string;
  openInvoiceUrl: string;
}

export interface EmailProviderTransport {
  providerName: string;
  send(msg: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text: string;
  }): Promise<{ messageId: string }>;
}

/**
 * Escapes untrusted dynamic strings before embedding in HTML emails (prevents HTML injection).
 */
export function escapeHtml(value: string): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Validates and builds the safe authenticated Manager deep link (`OPEN INVOICE`).
 */
export function buildOpenInvoiceUrl(baseAppUrl: string, invoiceId: string): string {
  const cleanId = String(invoiceId || "").trim();
  const fallbackBase = "http://localhost:3000";
  let parsedBase: URL;
  try {
    parsedBase = new URL((baseAppUrl || "").trim() || fallbackBase);
    if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
      parsedBase = new URL(fallbackBase);
    }
  } catch {
    parsedBase = new URL(fallbackBase);
  }
  parsedBase.pathname = "/";
  parsedBase.search = "";
  parsedBase.hash = "";
  parsedBase.searchParams.set("openMeshInvoice", cleanId);
  return parsedBase.toString();
}

export function buildEmailIdempotencyKey(invoiceId: string, attemptNumber: number): string {
  const safeId = String(invoiceId || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "_").slice(0, 80);
  const safeAttempt = Math.max(1, Math.floor(Number(attemptNumber) || 1));
  return `recap__${safeId}__attempt_${safeAttempt}`;
}

/**
 * Formats an ISO timestamp into a clean human-readable date & time string.
 */
function formatSubmissionTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString("en-GB", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZone: "Africa/Casablanca"
    }) + " (Africa/Casablanca)";
  } catch {
    return iso;
  }
}

/**
 * Builds both HTML and Plain-Text email bodies.
 * Strictly contains ONLY blind submission metadata + authenticated OPEN INVOICE link.
 * NEVER includes expected Excel references, expected quantities, or expected totals.
 */
export function buildRecapEmailContent(params: {
  invoiceNumber: string;
  supplier?: string;
  invoiceDate: string;
  operatorName: string;
  submittedAt: string;
  attemptNumber: number;
  openInvoiceUrl: string;
}): { subject: string; html: string; text: string } {
  const safeInv = escapeHtml(params.invoiceNumber);
  const safeSupplier = params.supplier ? escapeHtml(params.supplier) : "";
  const safeDate = escapeHtml(params.invoiceDate);
  const safeOperator = escapeHtml(params.operatorName);
  const formattedTime = formatSubmissionTimestamp(params.submittedAt);
  const safeTime = escapeHtml(formattedTime);
  const safeUrl = escapeHtml(params.openInvoiceUrl);
  const attemptBadge = params.attemptNumber > 1 ? ` (Recount Attempt #${params.attemptNumber})` : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:12px;border:1px solid #e2e8f0;overflow:hidden;">
    <tr>
      <td style="background:#0f172a;padding:20px 24px;color:#ffffff;">
        <div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#94a3b8;font-weight:700;">EPP NATUR &bull; MESH INCOMING</div>
        <h1 style="margin:6px 0 0;font-size:18px;font-weight:700;color:#ffffff;">${RECAP_EMAIL_SUBJECT}${escapeHtml(attemptBadge)}</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;">
        <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#334155;">
          Physical barcode scanning for the incoming Mesh invoice below is complete and requires Manager review and approval before Stock 1 is updated.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 16px;margin-bottom:20px;font-size:13px;">
          <tr>
            <td style="padding:6px 0;color:#64748b;width:42%;font-weight:600;">Invoice Number</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:700;font-family:monospace;">${safeInv}</td>
          </tr>
          ${
            safeSupplier
              ? `<tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Supplier</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:600;">${safeSupplier}</td>
          </tr>`
              : ""
          }
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Invoice Date</td>
            <td style="padding:6px 0;color:#0f172a;font-family:monospace;">${safeDate}</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Operator</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:600;">${safeOperator}</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Submission Date &amp; Time</td>
            <td style="padding:6px 0;color:#0f172a;font-family:monospace;">${safeTime}</td>
          </tr>
        </table>

        <div style="text-align:center;margin:24px 0 16px;">
          <a href="${safeUrl}" style="display:inline-block;padding:12px 28px;background:#059669;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.6px;border-radius:8px;">
            OPEN INVOICE
          </a>
        </div>

        <p style="margin:16px 0 0;font-size:11px;color:#64748b;text-align:center;">
          Manager authentication is required to view the comparison and approve Stock 1 posting.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = [
    `${RECAP_EMAIL_SUBJECT}${attemptBadge}`,
    "",
    "Physical barcode scanning for the incoming Mesh invoice below is complete and requires Manager review and approval before Stock 1 is updated.",
    "",
    `Invoice Number: ${params.invoiceNumber}`,
    ...(params.supplier ? [`Supplier: ${params.supplier}`] : []),
    `Invoice Date: ${params.invoiceDate}`,
    `Operator: ${params.operatorName}`,
    `Submission Date & Time: ${formattedTime}`,
    "",
    `OPEN INVOICE (Manager sign-in required): ${params.openInvoiceUrl}`
  ];

  return {
    subject: RECAP_EMAIL_SUBJECT,
    html,
    text: textLines.join("\n")
  };
}

/**
 * Resolves the configured server-side email transport from `process.env`.
 * Supports:
 * 1. SMTP (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, optional `SMTP_PORT`, `SMTP_SECURE`, `EMAIL_FROM`)
 * 2. Resend HTTPS API (`RESEND_API_KEY`, optional `EMAIL_FROM`)
 * Returns `null` if no provider is configured (NEVER pretends an email was sent).
 */
export function resolveEnvEmailTransport(
  env: Record<string, string | undefined> = process.env
): { transport: EmailProviderTransport; fromAddress: string } | null {
  const smtpHost = (env.SMTP_HOST || "").trim();
  const smtpUser = (env.SMTP_USER || "").trim();
  const smtpPass = (env.SMTP_PASS || "").trim();
  const resendKey = (env.RESEND_API_KEY || "").trim();

  if (smtpHost && smtpUser && smtpPass) {
    const port = Number(env.SMTP_PORT || 587);
    const secure = String(env.SMTP_SECURE || "").toLowerCase() === "true" || port === 465;
    const fromAddress = (env.EMAIL_FROM || env.SMTP_FROM || smtpUser).trim();

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure,
      auth: {
        user: smtpUser,
        pass: smtpPass
      }
    });

    return {
      fromAddress,
      transport: {
        providerName: `smtp:${smtpHost}`,
        async send(msg) {
          const info = await transporter.sendMail({
            from: msg.from,
            to: msg.to,
            subject: msg.subject,
            html: msg.html,
            text: msg.text
          });
          if (!info || !info.messageId) {
            throw new Error("SMTP server did not return a delivery confirmation messageId.");
          }
          return { messageId: info.messageId };
        }
      }
    };
  }

  if (resendKey) {
    const fromAddress = (env.EMAIL_FROM || "EPP NATUR Stock <onboarding@resend.dev>").trim();
    return {
      fromAddress,
      transport: {
        providerName: "resend",
        async send(msg) {
          const resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              from: msg.from,
              to: [msg.to],
              subject: msg.subject,
              html: msg.html,
              text: msg.text
            })
          });
          const body: any = await resp.json().catch(() => ({}));
          if (!resp.ok || !body?.id) {
            throw new Error(body?.message || body?.error || `Resend API error (HTTP ${resp.status})`);
          }
          return { messageId: String(body.id) };
        }
      }
    };
  }

  return null;
}

/**
 * Stateful Idempotent Recap Email Dispatcher.
 * Prevents duplicate emails caused by repeated requests, double-clicks, or network retries
 * for the same `(invoiceId, attemptNumber)` key.
 */
export class RecapEmailDispatcher {
  private sentCache = new Map<string, RecapEmailDeliveryResult>();
  private inFlight = new Map<string, Promise<RecapEmailDeliveryResult>>();

  async dispatch(
    payload: RecapEmailRequestPayload,
    options: {
      baseAppUrl: string;
      recipientOverride?: string;
      env?: Record<string, string | undefined>;
      transportOverride?: { transport: EmailProviderTransport; fromAddress: string } | null;
    }
  ): Promise<RecapEmailDeliveryResult> {
    const idempotencyKey = buildEmailIdempotencyKey(payload.invoiceId, payload.attemptNumber);
    const recipient = (options.recipientOverride || options.env?.MESH_RECAP_EMAIL_TO || DEFAULT_RECAP_RECIPIENT).trim();
    const openInvoiceUrl = buildOpenInvoiceUrl(options.baseAppUrl, payload.invoiceId);

    // 1. If already confirmed sent for this invoiceId + attemptNumber, return deduplicated confirmation
    const cached = this.sentCache.get(idempotencyKey);
    if (cached && cached.sent) {
      return { ...cached, deduplicated: true };
    }

    // 2. Coalesce concurrent network retries for the same attempt
    const pending = this.inFlight.get(idempotencyKey);
    if (pending) {
      return pending;
    }

    const work = (async (): Promise<RecapEmailDeliveryResult> => {
      const attemptedAt = new Date().toISOString();

      const resolved =
        options.transportOverride !== undefined
          ? options.transportOverride
          : resolveEnvEmailTransport(options.env || process.env);

      if (!resolved) {
        return {
          sent: false,
          status: "not_configured",
          idempotencyKey,
          recipient,
          subject: RECAP_EMAIL_SUBJECT,
          attemptedAt,
          error:
            "Server email provider is not configured. Configure SMTP_HOST, SMTP_USER, SMTP_PASS (or RESEND_API_KEY) in server environment secrets.",
          openInvoiceUrl
        };
      }

      const content = buildRecapEmailContent({
        invoiceNumber: payload.invoiceNumber,
        supplier: payload.supplier,
        invoiceDate: payload.invoiceDate,
        operatorName: payload.operatorName,
        submittedAt: payload.submittedAt,
        attemptNumber: payload.attemptNumber,
        openInvoiceUrl
      });

      try {
        const providerRes = await resolved.transport.send({
          from: resolved.fromAddress,
          to: recipient,
          subject: content.subject,
          html: content.html,
          text: content.text
        });

        const sentAt = new Date().toISOString();
        const confirmed: RecapEmailDeliveryResult = {
          sent: true,
          status: "sent",
          idempotencyKey,
          recipient,
          subject: content.subject,
          provider: resolved.transport.providerName,
          messageId: providerRes.messageId,
          attemptedAt,
          sentAt,
          openInvoiceUrl
        };

        this.sentCache.set(idempotencyKey, confirmed);
        return confirmed;
      } catch (err: any) {
        return {
          sent: false,
          status: "failed",
          idempotencyKey,
          recipient,
          subject: content.subject,
          provider: resolved.transport.providerName,
          attemptedAt,
          error: err?.message || "Email provider rejected the message.",
          openInvoiceUrl
        };
      }
    })();

    this.inFlight.set(idempotencyKey, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(idempotencyKey);
    }
  }
}

export const globalRecapEmailDispatcher = new RecapEmailDispatcher();
