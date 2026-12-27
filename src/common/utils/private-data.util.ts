const HIDDEN = '[hidden]';

/** r***l@example.com */
export function maskEmail(email: string): string {
  const [local, domain] = (email || '').split('@');
  if (!domain) return '***';
  return `${local[0] ?? ''}***${local.length > 2 ? local.slice(-1) : ''}@${domain}`;
}

/** ******3210 */
export function maskPhone(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length > 4 ? `******${digits.slice(-4)}` : '***';
}

// Lengths are bounded because visitors choose part of this text, such as the address they open
const JSON_SNIPPET = /, (?:\.\.\.)?"[^\n]*" is not valid JSON/g;
const BEARER = /\b(Bearer|Basic|Token)\s+[\w.~+/=-]{8,}/gi;
const JWT = /(?<![\w-])eyJ[\w-]+(?:\.[\w-]+){1,4}/g;
const URL_LOGIN = /:\/\/[^\s:/@]{0,200}:[^\s/@]{1,200}@/g;
const URL_VALUE = /([?&][^=&\s]{1,100}=)[^&\s"'#]+/g;
const SECRET_VALUE =
  /((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|signature|otp|otpHash)["']?\s{0,5}[:=]\s{0,5})(?:"[^"]*"|'[^']*'|(?!\[hidden\])[^\s,;&})]+)/gi;
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[a-z\d-]{1,63}(?:\.[a-z\d-]{1,63}){0,4}\.[a-z]{2,24}\b/gi;
const PHONE = /(?<![\dA-Za-z.-])(?:(?:\+|%2B)?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?![\dA-Za-z])/g;

/** Takes codes, passwords, tokens, email addresses and phone numbers out of a text for the logs. */
export function hidePrivateData(text: string): string {
  return text
    .replace(JSON_SNIPPET, `, ${HIDDEN} is not valid JSON`)
    .replace(BEARER, `$1 ${HIDDEN}`)
    .replace(JWT, HIDDEN)
    .replace(URL_LOGIN, `://${HIDDEN}@`)
    .replace(URL_VALUE, `$1${HIDDEN}`)
    .replace(SECRET_VALUE, `$1${HIDDEN}`)
    .replace(EMAIL, maskEmail)
    .replace(PHONE, maskPhone);
}
