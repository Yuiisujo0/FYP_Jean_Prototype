/**
 * The Malay words of university memos that jwork knows: what a blank's label means, and which Malay words an English
 * request is likely to be about. Used to name the blanks in both languages and to find a Malay template from an English
 * request. A label or a word that is not here still works; it is only shown, and matched, in its own language.
 */

export interface Meaning {
  id: string;
  english: string;
  kind?: 'text' | 'date' | 'money';
  optional?: boolean;
  personal?: boolean;
}

const LABELS: [RegExp, Meaning][] = [
  [/^fakulti$/, { id: 'faculty', english: 'Faculty', personal: true }],
  [/^tel samb$/, { id: 'extension', english: 'Phone extension', personal: true }],
  [/^faks 082$/, { id: 'fax', english: 'Fax number (after 082-)', personal: true }],
  [/^rujukan$/, { id: 'reference', english: 'Reference number', optional: true }],
  [/^tarikh$/, { id: 'date', english: 'Date of the memo', kind: 'date' }],
  [/^nama pelajar$/, { id: 'student', english: 'Student name' }],
  [/^no matrik$/, { id: 'matric', english: 'Matric number' }],
  [/^(nama )?ketua projek$/, { id: 'leader', english: 'Project leader', personal: true }],
  [/^kod projek iris$/, { id: 'iris_code', english: 'iRIS project code' }],
  [/^kod projek pemberi dana$/, { id: 'funder_code', english: "Funder's project code" }],
  [/^tajuk projek$/, { id: 'title', english: 'Project title' }],
  [/^sumber dana$/, { id: 'funder', english: 'Source of funds' }],
  [/^jumlah peruntukan$/, { id: 'amount', english: 'Total amount', kind: 'money' }],
  [/^tarikh mula projek dan tempoh$/, { id: 'start_and_length', english: 'Start date and length of the project' }],
  [/^ahli projek$/, { id: 'members', english: 'Project members' }],
  [/^daripada vot asal$/, { id: 'from_vote', english: 'From vote' }],
  [/^jumlah yang diluluskan rm$/, { id: 'approved', english: 'Approved amount (RM)', kind: 'money' }],
  [/^jumlah permohonan virement rm$/, { id: 'move', english: 'Amount to move (RM)', kind: 'money' }],
  [/^kepada vot baru$/, { id: 'to_vote', english: 'To vote' }],
  [/^vot$/, { id: 'vote', english: 'Vote' }],
  [/^jumlah kelulusan vot rm$/, { id: 'approved', english: 'Approved amount (RM)', kind: 'money' }],
  [/^cadangan jumlah baru rm$/, { id: 'new_amount', english: 'Proposed new amount (RM)', kind: 'money' }],
  [/^aktiviti asal dan pecahan dana rm$/, { id: 'old_activity', english: 'Original activity and its budget (RM)' }],
  [/^perubahan aktiviti dan pecahan dana rm$/, { id: 'new_activity', english: 'Changed activity and its budget (RM)' }],
];

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

export const meaningOf = (label: string): Meaning | undefined => LABELS.find(([re]) => re.test(plain(label)))?.[1];

/** The documents the memos ask for, in English. The first that fits is used, so the narrower ones come first. */
const DOCUMENTS: [RegExp, string][] = [
  [/^borang permohonan pembantu penyelidik/, 'Completed application form for the research assistant'],
  [/^slip pendaftaran/, 'Latest registration slip'],
  [/^surat pengesahan pelajar/, 'Student confirmation letter from the Centre for Graduate Studies (CGS), or the online registration slip'],
  [/^salinan kad pengenalan/, "Copy of the student's IC or passport"],
  [/^salinan lejer/, 'Copy of the latest ledger, checked and generated from iRIS'],
  [/^justifikasi permohonan pindah vot/, 'Justification for moving money between votes'],
  [/^justifikasi permohonan perubahan/, 'Justification for changing the activity (no change of vote)'],
  [/^salinan daripada mygrants/, 'Copy of the vote transfer request from MyGrants (KPT grants only)'],
  [/^surat pemberi dana/, 'Letter from the funder'],
  [/^dokumen perjanjian/, 'Agreement (if there is one)'],
  [/^kertas cadangan/, 'Proposal approved by the funder'],
  [/^bukti penyaluran dana/, 'Proof that the funds were paid'],
  [/surat ikatan amanah/, "Two original copies of the trust deed (if the funds go to the UNIMAS Bursar's Office)"],
  [/application to conduct consultancy/, 'One original consultancy application form (if the funds go to UNIMAS Holdings)'],
  [/^borang pengeluaran resit/, 'Form to issue a receipt or invoice to the sponsor'],
];
export const documentInEnglish = (label: string): string => DOCUMENTS.find(([re]) => re.test(plain(label)))?.[1] ?? '';

/**
 * English words and the Malay words a template would use for them. Whole phrases come first. These are the everyday terms of
 * research administration, not the wording of any one template.
 */
const ENGLISH_TO_MALAY: [RegExp, string][] = [
  [/\bresearch assistants?\b|\bgras?\b|\bras?\b/g, 'pembantu penyelidik'],
  [/\b(appoint\w*|hir(e|es|ed|ing)|employ\w*|recruit\w*|engag(e|es|ed|ing)|tak(e|ing) on|bring(ing)? on)\b/g, 'lantikan'],
  [/\b(graduate|postgraduate|masters?|phd)\b/g, 'siswazah'],
  [/\bstudents?\b/g, 'pelajar'],
  [/\b(virement|transfer\w*|mov(e|es|ed|ing)|shift\w*|reallocat\w*|redistribut\w*)\b/g, 'pindah pemindahan virement'],
  [/\b(votes?|vots?|budget lines?|budget categor(y|ies))\b/g, 'vot'],
  [/\b(budgets?|allocations?|money|funds?|funding)\b/g, 'peruntukan dana'],
  [/\bgrants?\b/g, 'geran'],
  [/\b(register\w*|registration|record(ing)?|sign(ing)? up)\b/g, 'pendaftaran daftar'],
  [/\b(external|outside|industry|sponsor\w*|funders?)\b/g, 'luar pemberi dana'],
  [/\b(updat\w*|revis\w*|amend\w*|chang(e|es|ed|ing)|modif\w*|adjust\w*)\b/g, 'kemaskini mengemaskini perubahan'],
  [/\b(activit(y|ies)|milestones?)\b/g, 'aktiviti'],
  [/\b(research|researchers?|stud(y|ies))\b/g, 'penyelidikan'],
  [/\bprojects?\b/g, 'projek'],
  [/\b(extend\w*|extension)\b/g, 'perlanjutan lanjutan tempoh'],
  [/\bhonorari\w*\b/g, 'honorarium'],
  [/\b(pay|paying|payments?|paid)\b/g, 'pembayaran bayaran'],
  [/\b(claims?|reimburs\w*)\b/g, 'tuntutan'],
  [/\badvances?\b/g, 'pendahuluan'],
  [/\b(appl(y|ies|ying)|applications?|requests?|requesting)\b/g, 'permohonan'],
];

/** Words that are in every memo or every request, so they say nothing about which template is meant. */
const COMMON = new Set(('a an the to of for from in on at by with and or my our your i we me us is are be was as it its this that these those please need want would like '
  + 'can could make write draft prepare create fill get do memo memorandum letter form template new under who which will '
  + 'saya kami anda ini itu dan atau yang untuk kepada daripada dari di ke pada adalah ialah dengan bagi sila tolong buat tulis sediakan satu surat borang '
  + 'universiti malaysia sarawak unimas kota samarahan pengarah dekan fakulti tuan puan terima kasih sekian hormatnya perkara tarikh rujukan melalui').split(' '));

/** The words that say what a text is about, once each: its own words, and the Malay for the English ones. */
export function topicWords(text: string, translate: boolean): string[] {
  const own = plain(text);
  let malay = '';
  if (translate) for (const [re, words] of ENGLISH_TO_MALAY) if (own.match(re)) malay += ` ${words}`;
  return [...new Set(`${own}${malay}`.split(' ').filter(w => w.length > 2 && !COMMON.has(w) && !/^\d+$/.test(w)))];
}
