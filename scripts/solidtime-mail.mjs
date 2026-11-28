export const solidtimeMailKeys = [
  'SOLIDTIME_MAILER',
  'SOLIDTIME_MAIL_URL',
  'SOLIDTIME_MAIL_FROM_ADDRESS',
  'SOLIDTIME_MAIL_FROM_NAME',
];

// The encrypted dotenv may use a quoted value. Normalize without expanding variables.
export function mailSetting(raw) {
  const value = raw.trim();
  const double = /^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/.exec(value);
  if (double) {
    const escapes = { n: '\n', r: '\r', t: '\t' };
    return double[1].replace(/\\([\\"$nrt])/g, (_escape, char) => escapes[char] ?? char);
  }
  const single = /^'((?:\\'|[^'])*)'(?:[ \t]+#.*)?$/.exec(value);
  return single ? single[1].replaceAll("\\'", "'") : value.replace(/[ \t]+#.*$/, '').trimEnd();
}

// ORGFOLD-98: adapt the company SMTP profile to the on-box Solidtime mailer.
export function solidtimeMail(env) {
  if (!env.COMPOSE_PROFILES?.split(',').includes('solidtime') || !env.SMTP_URL || !env.MAIL_FROM) {
    return {};
  }
  const smtp = mailSetting(env.SMTP_URL);
  const url = URL.parse(smtp);
  if (
    !url?.hostname ||
    /[\r\n\0]/.test(smtp) ||
    !['smtp:', 'smtps:'].includes(url.protocol) ||
    !['', '/'].includes(url.pathname)
  ) {
    throw new Error('SMTP_URL');
  }
  const implicit = url.protocol === 'smtps:';
  const tls = url.searchParams.getAll('tls').filter(Boolean);
  const plain = tls.length === 1 && tls[0] === 'none';
  if (plain && (url.username || url.password)) {
    throw new Error('SMTP_URL');
  }
  const sender = mailSetting(env.MAIL_FROM);
  const mailbox = /^([^<>]*)<([^<>]+)>$/.exec(sender);
  const address = (mailbox?.[2] ?? sender).trim();
  const name = mailbox?.[1].trim().replace(/^"(.*)"$/, '$1') || env.APP_NAME || 'Workspace';
  if (/[\r\n\0]/.test(sender + name) || !/^[^\s@<>,;:\\"]+@[^\s@<>,;:\\"]+$/.test(address)) {
    throw new Error('MAIL_FROM');
  }
  // Laravel selects the transport from the URL scheme and passes TLS options to Symfony.
  url.protocol = 'smtp:';
  if (!Number(url.port)) url.port = implicit && !plain ? '465' : '587';
  url.pathname = '';
  url.hash = '';
  url.search = plain ? 'auto_tls=false' : implicit ? 'scheme=smtps' : 'require_tls=true';
  return {
    SMTP_URL: smtp,
    MAIL_FROM: sender,
    SOLIDTIME_MAILER: 'smtp',
    SOLIDTIME_MAIL_URL: url.href.replaceAll('$', '%24'),
    SOLIDTIME_MAIL_FROM_ADDRESS: address,
    SOLIDTIME_MAIL_FROM_NAME: name,
  };
}
