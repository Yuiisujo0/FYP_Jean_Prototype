/**
 * An email draft for an approved report or for memos. It opens in the user's own email (Gmail or Outlook in the browser, or
 * the email app set up on the computer), so jwork sends nothing itself: the person adds the address, attaches the file and
 * presses send. None of these links can carry a file.
 */
const ADDRESS = /^[^\s@,;?&<>"]+@[^\s@,;?&<>"]+\.[^\s@,;?&<>".]+$/;

export const isEmailAddress = (text: string): boolean => ADDRESS.test(text.trim());

export interface ReportDraft {
  workflow: string;
  /** Rows in the approved result, or null when the workflow reads no data. */
  rows: number | null;
  approver: string;
  approvedOn: string;
  filename: string;
}

/** Names come from people, so a line break must not start a new email field. */
const oneLine = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim();

/** Where the draft opens. The browser ones work whatever email app Windows has set as its default. */
export type EmailVia = 'gmail' | 'outlook' | 'app';
export const EMAIL_VIA: { value: EmailVia; label: string }[] = [
  { value: 'gmail', label: 'Gmail' },
  { value: 'outlook', label: 'Outlook' },
  { value: 'app', label: 'Email app' },
];
export const isEmailVia = (v: string): v is EmailVia => EMAIL_VIA.some(o => o.value === v);

/** A message to open as a draft: an address (or none yet), a subject and a body (lines split by \n). */
export interface Message { to: string; subject: string; body: string }

/** The message holds only the report's name, its size and the approval, never a value from the data. */
export function reportMessage(d: ReportDraft): Message {
  const subject = `Approved report: ${oneLine(d.workflow)}`;
  const size = d.rows === null ? '' : ` It has ${d.rows} ${d.rows === 1 ? 'row' : 'rows'}.`;
  const body = [
    'Hello,',
    '',
    `Please find attached the approved report "${oneLine(d.workflow)}" (${oneLine(d.filename)}).${size}`,
    `Approved by ${oneLine(d.approver)} on ${oneLine(d.approvedOn)}.`,
    '',
    'Prepared with jwork.',
  ].join('\n');
  return { to: '', subject, body };
}

/**
 * The message the memos go with. The only name it can hold is in the file name of a single memo. It does not say "approved":
 * that was the check in jwork, and the office the memo is for could read it as an official approval.
 */
export function memoMessage({ subject, count, filename }: { subject: string; count: number; filename: string }): Message {
  const what = count === 1 ? 'the memo' : `${count} memos`;
  return { to: '', subject: oneLine(subject), body: ['Hello,', '', `Please find attached ${what} (${oneLine(filename)}).`, '', 'Thank you.'].join('\n') };
}

/** A draft of `m` in the chosen place: a compose window of Gmail or Outlook on the web, or the email app. */
export function messageUrl(m: Message, via: EmailVia): string {
  const to = m.to.trim();
  const subject = oneLine(m.subject);
  const body = m.body.replace(/\r\n?/g, '\n');
  if (via === 'app') {
    return `mailto:${encodeURIComponent(to).replace('%40', '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace(/\n/g, '\r\n'))}`;
  }
  const q = (fields: Record<string, string>) => new URLSearchParams(fields).toString().replace(/\+/g, '%20');
  return via === 'gmail'
    ? `https://mail.google.com/mail/?${q({ view: 'cm', fs: '1', ...(to && { to }), su: subject, body })}`
    : `https://outlook.office.com/mail/deeplink/compose?${q({ ...(to && { to }), subject, body })}`;
}
