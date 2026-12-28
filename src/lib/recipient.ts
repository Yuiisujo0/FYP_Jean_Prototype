/**
 * Who a request writes to. "Email the purchasing manager the items ..." is one list for one person; "email each supplier" is a
 * letter to everybody in the rows. The rules (repair.ts) and the checks (grounding.ts) both need to know which one it is.
 */
const NOT_IN_NAME = '(?:in|of|at|from|for|with|who|whose|that|which|to|and|or|about|by|on|if|when|the|an?|all|each|every|any)\\b';
const ROLE = '(?:head of (?!each|every|all)[\\w-]+|manager|supervisor|boss|director|dean|head|leader|coordinator|officer|secretary|clerk|accountant|administrator|admin|team|department|office|unit|committee|hr)';
const ONE_ROLE = `((?:(?:the|my|our|a)\\s+)?(?:(?!${NOT_IN_NAME})[\\w-]+\\s+){0,3}?${ROLE})\\b(?!['’]|\\s+(?:of|whose|who|and|or|in|at|members?|staff|people|employees|workers|users|colleagues|heads|leads|leaders|managers|officers|clerks)\\b)`;
const MAIL = '(?<!\\b(?:the|an?|their|his|her|its|by|no|without)\\s)\\b(?:e-?mail|send|forward)\\s+';
const ROLE_NEXT = new RegExp(`${MAIL}(?:to\\s+)?${ONE_ROLE}`, 'i');
const ROLE_AFTER_TO = new RegExp(`${MAIL}(?:(?!\\b(?:who|whose|that|which|assigned|reports?|reporting|belongs?)\\b)[^.!?])*?\\bto\\s+${ONE_ROLE}`, 'i');
const NAME_NEXT = /\b[Ee]-?mail\s+(?:to\s+)?((?:(?:Dr|Mr|Mrs|Ms|Prof)\.?\s+)?[A-Z][\w-]*(?:\s+[A-Z][\w-]*){0,2})(?=\s+(?:the|an?|all|any|every|this|these|only|just|my|our)\b)/;
const MANY = /\b(?:e-?mail|send|notify|message|remind)\s+(?:to\s+)?(?:each|every)\b|\b(?:separate(?:ly)?|individual(?:ly)?|respective(?:ly)?|copy|cc)\b|\bone (?:e-?mail|message) (?:for|per|to) (?:each|every)\b/i;

// Anybody else: "email the storekeeper the items", "email the items to the storekeeper", "to Dr San", "email me".
const PERSON = `(?:the|my|our)\\s+(?:(?!${NOT_IN_NAME})[\\w-]+\\s+){0,2}?(?!${NOT_IN_NAME})[\\w-]+`;
const PERSON_NEXT = new RegExp(`${MAIL}(?:to\\s+)?(${PERSON})(?=\\s+(?:the|an?|all|any|every|this|these|my|our)\\b)`, 'i');
const END = '(?=\\s*(?:[.!?,;]|$|and\\b))';
const PERSON_AFTER_TO = new RegExp(`${MAIL}[^.!?]*\\bto\\s+(${PERSON})${END}`, 'i');
const NAME_AFTER_TO = new RegExp(`\\b(?:[Ee]-?mail|[Ss]end|[Ff]orward)\\s[^!?]*\\bto\\s+((?:(?:Dr|Mr|Mrs|Ms|Prof|Puan|Encik|Cik)\\.?\\s+)?[A-Z][\\w-]*(?:\\s+[A-Z][\\w-]*){0,2})${END}`);
const ME = new RegExp(`${MAIL}(?:[^.!?]*\\bto\\s+)?me\\b`, 'i');
const EACH_FIRST = new RegExp(`\\b(?:each|every)\\b.*${MAIL}`, 'i');
// Not one person: more than one, a thing, or somebody each row has one of ("a reminder to the customer").
const NOT_ONE = /(?:[^s]s|\b(?:staff|people|personnel|everyone|everybody|men|women|children|list|report|table|result|file|summary|data|sheet|note|message|customer|client|student|supplier|vendor|employee|trainee|member|patient|borrower|applicant|participant|person|user|buyer|owner|tenant|parent))$/i;

export interface Recipient {
  who: string;
  /** role: a common job or team; name: "Siti"; other: any other single person ("the storekeeper"). */
  kind: 'role' | 'name' | 'other';
}

/** The one person or team a request writes to ("email the purchasing manager ..."). Null when it writes to many people, or to nobody. */
export function oneRecipient(request: string): Recipient | null {
  const text = request.replace(/\s+/g, ' ').trim();
  if (MANY.test(text)) return null;
  const role = (ROLE_NEXT.exec(text) ?? ROLE_AFTER_TO.exec(text))?.[1];
  if (role) return { who: role, kind: 'role' };
  if (EACH_FIRST.test(text)) return null;
  if (ME.test(text)) return { who: 'you', kind: 'role' };
  const name = (NAME_NEXT.exec(text) ?? NAME_AFTER_TO.exec(text))?.[1];
  if (name) return NOT_ONE.test(name) ? null : { who: name, kind: 'name' };
  const person = (PERSON_NEXT.exec(text) ?? PERSON_AFTER_TO.exec(text))?.[1];
  return person && !NOT_ONE.test(person) ? { who: person, kind: 'other' } : null;
}

const MAIL_VERB = new RegExp(MAIL, 'i');

/** The request without the word that says to email it, when it goes to one person: there "email" is what to do, not a column. */
export const withoutMailVerb = (request: string) => (oneRecipient(request) ? request.replace(MAIL_VERB, ' ') : request);
