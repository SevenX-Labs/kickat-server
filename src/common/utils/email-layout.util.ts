export const SITE_URL = 'https://kickat.in';
const SUPPORT_EMAIL = 'support@kickat.in';
const SUPPORT_PHONE = '+91 82500 76618';

export type EmailTone = 'info' | 'success' | 'danger' | 'warning';

export interface EmailLink {
  label: string;
  url: string;
}

/** Every value is plain text: the layout escapes it. */
export interface EmailContent {
  /** Short text that inboxes show after the subject */
  preheader?: string;
  badge?: { label: string; tone: EmailTone };
  heading: string;
  greeting?: string;
  paragraphs: string[];
  /** One-time code, shown large */
  code?: string;
  /** Titled boxes of label / value rows */
  boxes?: Array<{ title: string; rows: Array<[string, string]> }>;
  items?: Array<{
    name: string;
    detail?: string;
    amount: string;
    link?: EmailLink;
  }>;
  totals?: Array<{ label: string; value: string; strong?: boolean }>;
  address?: string[];
  steps?: { title: string; list: string[] };
  cta?: EmailLink;
  links?: EmailLink[];
  /** Highlighted note, e.g. a security warning */
  note?: string;
}

const TONES: Record<EmailTone, { text: string; background: string }> = {
  info: { text: '#1D4ED8', background: '#EFF6FF' },
  success: { text: '#15803D', background: '#F0FDF4' },
  danger: { text: '#B91C1C', background: '#FEF2F2' },
  warning: { text: '#9A3412', background: '#FFF7ED' },
};

const FONT =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
const TABLE =
  'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

export function escapeHtml(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const multiline = (value: string) =>
  escapeHtml(value).replace(/\r?\n/g, '<br />');

/** Only web links may reach an href */
const safeUrl = (url: string) =>
  /^https:\/\//i.test(url) ? escapeHtml(url) : SITE_URL;

const box = (title: string, inner: string) => `
<table ${TABLE} style="margin:0 0 20px;background:#FAFAF9;border:1px solid #E7E5E4;border-radius:12px;">
  <tr><td style="padding:16px 18px;">
    <p style="margin:0 0 10px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#78716C;">${escapeHtml(title)}</p>
    ${inner}
  </td></tr>
</table>`;

const row = (label: string, value: string, strong = false) => `
<tr>
  <td style="padding:5px 12px 5px 0;font-size:14px;vertical-align:top;color:${strong ? '#1C1917' : '#78716C'};${strong ? 'font-weight:700;' : ''}">${escapeHtml(label)}</td>
  <td align="right" style="padding:5px 0;font-size:14px;vertical-align:top;color:#1C1917;font-weight:${strong ? 700 : 500};word-break:break-word;">${escapeHtml(value)}</td>
</tr>`;

function renderItems(content: EmailContent): string {
  if (!content.items?.length && !content.totals?.length) return '';
  const items = (content.items ?? [])
    .map(
      (item) => `
<tr>
  <td style="padding:10px 12px 10px 0;border-bottom:1px solid #E7E5E4;font-size:14px;line-height:1.45;color:#1C1917;vertical-align:top;word-break:break-word;">
    <strong>${escapeHtml(item.name)}</strong>
    ${item.detail ? `<br /><span style="font-size:13px;color:#78716C;">${escapeHtml(item.detail)}</span>` : ''}
    ${item.link ? `<br /><a href="${safeUrl(item.link.url)}" style="font-size:13px;font-weight:600;color:#C2410C;">${escapeHtml(item.link.label)}</a>` : ''}
  </td>
  <td align="right" style="padding:10px 0;border-bottom:1px solid #E7E5E4;font-size:14px;font-weight:600;color:#1C1917;vertical-align:top;white-space:nowrap;">${escapeHtml(item.amount)}</td>
</tr>`,
    )
    .join('');
  const totals = (content.totals ?? [])
    .map((total) => row(total.label, total.value, total.strong))
    .join('');
  return box(
    'Order summary',
    `<table ${TABLE}>${items}</table><table ${TABLE} style="margin-top:8px;">${totals}</table>`,
  );
}

export function renderEmailHtml(content: EmailContent): string {
  const tone = content.badge && TONES[content.badge.tone];
  const boxes = (content.boxes ?? [])
    .filter((b) => b.rows.length > 0)
    .map((b) =>
      box(
        b.title,
        `<table ${TABLE}>${b.rows.map(([label, value]) => row(label, value)).join('')}</table>`,
      ),
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light" />
  <title>${escapeHtml(content.heading)}</title>
  <style>
    @media (max-width: 620px) {
      .outer { padding: 0 !important; }
      .card { border-radius: 0 !important; }
      .pad { padding-left: 18px !important; padding-right: 18px !important; }
      .button { display: block !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#F5F5F4;${FONT}">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(content.preheader ?? content.paragraphs[0] ?? '')}</div>
  <table ${TABLE} style="background:#F5F5F4;">
    <tr><td class="outer" align="center" style="padding:24px 12px;">
      <table class="card" ${TABLE} style="max-width:600px;background:#FFFFFF;border-radius:16px;overflow:hidden;${FONT}">
        <tr><td style="height:6px;line-height:6px;font-size:0;background:#F97316;">&nbsp;</td></tr>
        <tr><td class="pad" align="center" style="padding:22px 32px 18px;border-bottom:1px solid #F5F5F4;">
          <a href="${SITE_URL}" style="text-decoration:none;"><img src="${SITE_URL}/logo-clean.png" alt="KickAt" width="140" style="display:block;width:140px;max-width:140px;height:auto;border:0;" /></a>
        </td></tr>
        <tr><td class="pad" style="padding:28px 32px 12px;">
          ${tone ? `<span style="display:inline-block;margin-bottom:14px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;color:${tone.text};background:${tone.background};">${escapeHtml(content.badge!.label)}</span>` : ''}
          <h1 style="margin:0 0 14px;font-size:23px;line-height:1.3;color:#1C1917;">${escapeHtml(content.heading)}</h1>
          ${content.greeting ? `<p style="margin:0 0 10px;font-size:15px;line-height:1.6;color:#44403C;">${escapeHtml(content.greeting)}</p>` : ''}
          ${content.paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#44403C;word-break:break-word;">${multiline(p)}</p>`).join('')}
          ${content.code ? `<p style="margin:22px 0;text-align:center;"><span style="display:inline-block;padding:14px 26px;border:1px solid #FED7AA;border-radius:12px;background:#FFF7ED;font-size:32px;font-weight:700;letter-spacing:6px;color:#C2410C;">${escapeHtml(content.code)}</span></p>` : ''}
          ${boxes}
          ${renderItems(content)}
          ${content.address?.length ? box('Delivery address', `<p style="margin:0;font-size:14px;line-height:1.6;color:#1C1917;">${content.address.map(escapeHtml).join('<br />')}</p>`) : ''}
          ${content.steps ? box(content.steps.title, `<ul style="margin:0;padding:0 0 0 18px;font-size:14px;line-height:1.6;color:#44403C;">${content.steps.list.map((s) => `<li style="margin:0 0 6px;">${escapeHtml(s)}</li>`).join('')}</ul>`) : ''}
          ${content.note ? `<p style="margin:0 0 20px;padding:12px 16px;border-left:4px solid #F97316;background:#FFF7ED;font-size:14px;line-height:1.55;color:#7C2D12;">${escapeHtml(content.note)}</p>` : ''}
          ${content.cta ? `<p style="margin:8px 0 20px;text-align:center;"><a class="button" href="${safeUrl(content.cta.url)}" style="display:inline-block;padding:14px 30px;border-radius:10px;background:#EA580C;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;">${escapeHtml(content.cta.label)}</a></p>` : ''}
          ${content.links?.length ? `<p style="margin:0 0 20px;text-align:center;font-size:14px;line-height:1.8;">${content.links.map((l) => `<a href="${safeUrl(l.url)}" style="font-weight:600;color:#C2410C;">${escapeHtml(l.label)}</a>`).join(' &nbsp;&middot;&nbsp; ')}</p>` : ''}
        </td></tr>
        <tr><td class="pad" align="center" style="padding:20px 32px 26px;background:#FAFAF9;border-top:1px solid #E7E5E4;font-size:13px;line-height:1.7;color:#78716C;">
          <strong style="color:#44403C;">Need help? We're happy to assist.</strong><br />
          <a href="mailto:${SUPPORT_EMAIL}" style="color:#C2410C;">${SUPPORT_EMAIL}</a> &nbsp;&middot;&nbsp;
          <a href="tel:${SUPPORT_PHONE.replace(/\s/g, '')}" style="color:#C2410C;white-space:nowrap;">${SUPPORT_PHONE}</a> &nbsp;&middot;&nbsp;
          <a href="${SITE_URL}" style="color:#C2410C;">kickat.in</a><br />
          <span style="font-size:12px;">&copy; KickAt. Premium Pet Accessories. All rights reserved.</span>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** The same email for inboxes that show plain text only. */
export function renderEmailText(content: EmailContent): string {
  const sections = [
    content.heading,
    content.greeting,
    ...content.paragraphs,
    content.code,
    ...(content.boxes ?? [])
      .filter((b) => b.rows.length > 0)
      .map((b) =>
        [b.title, ...b.rows.map(([label, value]) => `${label}: ${value}`)].join(
          '\n',
        ),
      ),
    content.items?.length || content.totals?.length
      ? [
          'Order summary',
          ...(content.items ?? []).map(
            (i) =>
              `- ${i.name}${i.detail ? ` (${i.detail})` : ''}: ${i.amount}${i.link ? `\n  ${i.link.label}: ${i.link.url}` : ''}`,
          ),
          ...(content.totals ?? []).map((t) => `${t.label}: ${t.value}`),
        ].join('\n')
      : undefined,
    content.address?.length
      ? ['Delivery address', ...content.address].join('\n')
      : undefined,
    content.steps
      ? [content.steps.title, ...content.steps.list.map((s) => `- ${s}`)].join(
          '\n',
        )
      : undefined,
    content.note,
    ...[content.cta, ...(content.links ?? [])].map(
      (l) => l && `${l.label}: ${l.url}`,
    ),
    `Need help? ${SUPPORT_EMAIL} | ${SUPPORT_PHONE} | ${SITE_URL}`,
  ];
  return sections.filter(Boolean).join('\n\n');
}
