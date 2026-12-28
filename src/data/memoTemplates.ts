/**
 * The UNIMAS memo templates jwork knows about: what each is for, and the page that lists it. Only names and links are kept
 * here. The Word files are the university's: they are read from a private folder on this computer, or added by the person.
 */
export interface KnownTemplate {
  /** The name on the UNIMAS page. */
  title: string;
  /** What it is for, in English and in Malay. Both are searched. */
  english: string;
  malay: string;
  page: string;
  /** The file on that page opens only for staff (tried with a student account, December 2026). */
  staffOnly?: boolean;
  /** The file name in the private folder, when there is one. */
  file?: string;
}

const RIEC = 'https://www.riec.unimas.my/resources';

export const KNOWN_TEMPLATES: KnownTemplate[] = [
  { title: 'Template Memo Lantikan Pembantu Penyelidik', english: 'Appoint a research assistant (GRA)', malay: 'Lantikan pembantu penyelidik siswazah', page: RIEC, staffOnly: true, file: 'template_memo_lantikan.docx' },
  { title: 'Template Virement - Memo Pindah Peruntukan', english: 'Move grant money from one vote to another', malay: 'Pindah peruntukan geran antara vot', page: RIEC, file: 'virement_template_v1.docx' },
  { title: 'Template Memo Permohonan Kemaskini Aktiviti Vot', english: 'Change a research activity under a vote', malay: 'Kemaskini aktiviti penyelidikan bagi satu vot', page: RIEC, file: 'memo-permohonan-kemaskini-aktiviti.docx' },
  { title: 'Template Memo Permohonan Pendaftaran Geran Luar', english: 'Register an external grant', malay: 'Pendaftaran geran luar', page: RIEC, staffOnly: true, file: 'permohonan_daftar_geran_luar.docx' },
  { title: 'Template Memo Permohonan Perlanjutan Geran', english: 'Extend a grant', malay: 'Perlanjutan tempoh geran', page: RIEC, staffOnly: true },
  { title: 'Template Memo Permohonan Pembayaran Honorarium (Professional Services)', english: 'Pay an honorarium for professional services', malay: 'Pembayaran honorarium perkhidmatan profesional', page: RIEC },
  { title: 'Contoh Surat Lantikan (Professional Services)', english: 'Appointment letter for professional services', malay: 'Surat lantikan perkhidmatan profesional', page: RIEC },
  { title: 'Template Permohonan Tuntutan Balik Jumlah Yang Telah Didahulukan', english: 'Claim back money you paid in advance', malay: 'Tuntutan balik jumlah yang telah didahulukan', page: RIEC },
  { title: 'Template Surat - Issuance of Purchase Order to UHSB', english: 'Letter for a purchase order to UHSB', malay: 'Surat pesanan belian kepada UHSB', page: RIEC },
  { title: 'Template Memo dan Surat - Memo and Letter to UHSB', english: 'Memo and letter to UHSB', malay: 'Memo dan surat kepada UHSB', page: RIEC },
];
