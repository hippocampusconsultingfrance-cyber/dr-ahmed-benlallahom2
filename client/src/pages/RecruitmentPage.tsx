import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isAcceptedRecruitmentCvFile,
  RECRUITMENT_CV_ACCEPT_ATTRIBUTE,
  RECRUITMENT_CV_MAX_BYTES,
} from "@shared/recruitmentCvLimits";
import { isEmailAddress } from "@shared/publicFormFields";
import { cleanTextInput } from "@shared/textInputCleaning";
import {
  CheckCircle2,
  Clock3,
  FileUp,
  Globe2,
  Loader2,
  Search,
  ShieldCheck,
  UserCheck,
  UsersRound,
  X,
} from "lucide-react";
import { Link } from "wouter";
import { SEOHead } from "@/components/SEOHead";
import Navigation from "@/components/Navigation";
import Footer from "@/components/Footer";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  countryCodeOf,
  countryLabel,
  resolveCountryForSubmission,
  WORLDWIDE_COUNTRY_CODES,
} from "@/lib/countrySubmission";
import {
  recruitmentServiceFailureMessage,
  recruitmentSubmissionErrorMessage,
} from "@/lib/recruitmentSubmissionErrors";
import {
  fieldsToCorrectMessage,
  reportFieldsToCorrect,
  type FieldToCorrect,
} from "@/lib/formFieldsToCorrect";
import { getTurnstileWidgetCopy } from "@/lib/publicFormCopy";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import FileNameLabel from "@/components/FileNameLabel";
import { fileSizeLabel } from "@/lib/fileSizeLabel";
import {
  filterRecruitmentSpecialties,
  recruitmentSpecialtyCategories,
  recruitmentSpecialtyLabel,
} from "./recruitmentSpecialties";

export const countryOptions = [
  {
    value: "France",
    labels: { fr: "France", en: "France", de: "Frankreich", zh: "法国" },
  },
  {
    value: "Allemagne",
    labels: { fr: "Allemagne", en: "Germany", de: "Deutschland", zh: "德国" },
  },
  {
    value: "Suisse",
    labels: { fr: "Suisse", en: "Switzerland", de: "Schweiz", zh: "瑞士" },
  },
  {
    value: "Belgique",
    labels: { fr: "Belgique", en: "Belgium", de: "Belgien", zh: "比利时" },
  },
  {
    value: "Royaume-Uni",
    labels: {
      fr: "Royaume-Uni",
      en: "United Kingdom",
      de: "Vereinigtes Königreich",
      zh: "英国",
    },
  },
  {
    value: "Italie",
    labels: { fr: "Italie", en: "Italy", de: "Italien", zh: "意大利" },
  },
  {
    value: "Espagne",
    labels: { fr: "Espagne", en: "Spain", de: "Spanien", zh: "西班牙" },
  },
  {
    value: "Canada",
    labels: { fr: "Canada", en: "Canada", de: "Kanada", zh: "加拿大" },
  },
  {
    value: "États-Unis",
    labels: {
      fr: "États-Unis",
      en: "United States",
      de: "Vereinigte Staaten",
      zh: "美国",
    },
  },
  {
    value: "Émirats arabes unis",
    labels: {
      fr: "Émirats arabes unis",
      en: "United Arab Emirates",
      de: "Vereinigte Arabische Emirate",
      zh: "阿联酋",
    },
  },
  {
    value: "Arabie saoudite",
    labels: {
      fr: "Arabie saoudite",
      en: "Saudi Arabia",
      de: "Saudi-Arabien",
      zh: "沙特阿拉伯",
    },
  },
  {
    value: "Qatar",
    labels: { fr: "Qatar", en: "Qatar", de: "Katar", zh: "卡塔尔" },
  },
  { value: "Oman", labels: { fr: "Oman", en: "Oman", de: "Oman", zh: "阿曼" } },
  {
    value: "Koweït",
    labels: { fr: "Koweït", en: "Kuwait", de: "Kuwait", zh: "科威特" },
  },
  {
    value: "Singapour",
    labels: { fr: "Singapour", en: "Singapore", de: "Singapur", zh: "新加坡" },
  },
  {
    value: "Australie",
    labels: {
      fr: "Australie",
      en: "Australia",
      de: "Australien",
      zh: "澳大利亚",
    },
  },
  {
    value: "Maroc",
    labels: { fr: "Maroc", en: "Morocco", de: "Marokko", zh: "摩洛哥" },
  },
  {
    value: "Autre pays / Mobilité mondiale",
    labels: {
      fr: "Autre pays / Mobilité mondiale",
      en: "Other country / Global mobility",
      de: "Anderes Land / Globale Mobilität",
      zh: "其他国家/全球流动",
    },
  },
] as const;
export const OTHER_TARGET_COUNTRY = "Autre pays / Mobilité mondiale";
/** The specialty is sent as typed: /api/recruitment/apply accepts up to 160 characters (cv_applications.specialty). */
export const RECRUITMENT_CUSTOM_SPECIALTY_MAX_LENGTH = 160;

/** Recorded under their English name whatever the page's language (value), which the admin screens compare with any other name of the language (IA-02). */
export const professionalLanguageOptions = [
  {
    value: "Arabic",
    labels: { fr: "Arabe", en: "Arabic", de: "Arabisch", zh: "阿拉伯语" },
  },
  {
    value: "French",
    labels: { fr: "Français", en: "French", de: "Französisch", zh: "法语" },
  },
  {
    value: "English",
    labels: { fr: "Anglais", en: "English", de: "Englisch", zh: "英语" },
  },
  {
    value: "Spanish",
    labels: { fr: "Espagnol", en: "Spanish", de: "Spanisch", zh: "西班牙语" },
  },
  {
    value: "Portuguese",
    labels: {
      fr: "Portugais",
      en: "Portuguese",
      de: "Portugiesisch",
      zh: "葡萄牙语",
    },
  },
  {
    value: "German",
    labels: { fr: "Allemand", en: "German", de: "Deutsch", zh: "德语" },
  },
  {
    value: "Chinese",
    labels: { fr: "Chinois", en: "Chinese", de: "Chinesisch", zh: "中文" },
  },
  {
    value: "Other",
    labels: { fr: "Autre", en: "Other", de: "Andere", zh: "其他" },
  },
] as const;

export const otherLanguageLabel = {
  fr: "Autre langue (à préciser)",
  en: "Other language (please specify)",
  de: "Andere Sprache (bitte angeben)",
  zh: "其他语言（请注明）",
} as const;
export const otherLanguagePlaceholder = {
  fr: "Ex. Italien, russe…",
  en: "e.g. Italian, Russian…",
  de: "z. B. Italienisch, Russisch…",
  zh: "例如：意大利语、俄语…",
} as const;
const customSpecialtyPlaceholder = {
  fr: "Ex. Perfusionniste, audioprothésiste…",
  en: "e.g. Perfusionist, hearing aid specialist…",
  de: "z. B. Kardiotechniker, Hörakustiker…",
  zh: "例如：体外循环灌注师、助听器验配师…",
} as const;

const copy = {
  fr: {
    eyebrow: "Hippocampus Consulting · Mobilité médicale",
    title: "Votre expertise peut franchir les frontières.",
    intro:
      "Nous constituons un réseau international de professionnels de santé pour des opportunités sélectionnées en Europe, au Canada et au Moyen-Orient.",
    nav: "Recrutement",
    formTitle: "Déposer votre candidature",
    formIntro:
      "Envoyez-nous votre profil. Une candidature complète nous permet de vous orienter vers les opportunités pertinentes.",
    firstName: "Prénom",
    lastName: "Nom",
    email: "Email",
    phone: "Téléphone",
    specialty: "Spécialité / profession",
    specialtySearch: "Rechercher une spécialité…",
    standardPathTitle: "Mobilité médicale internationale",
    standardPathText:
      "Hôpitaux, cliniques et établissements de santé en Europe, au Canada et au Moyen-Orient.",
    vvipPathTitle: "Missions VVIP & Offshore",
    vvipPathText:
      "Plateformes pétrolières, sites isolés, entreprises offshore et environnements critiques.",
    vvipPathCta: "Découvrir le parcours VVIP",
    specialtyCustom: "Précisez votre spécialité ou profession",
    countries: "Pays ciblés",
    otherTargetCountry: "Autre pays à préciser",
    languages: "Langues professionnelles",
    experience: "Années d’expérience",
    message: "Message ou projet professionnel",
    cv: "CV (PDF ou DOCX — 4 Mo maximum)",
    chooseFile: "Choisir un fichier",
    kilobytes: "Ko",
    megabytes: "Mo",
    noFile: "Aucun fichier sélectionné",
    gdpr: "J’accepte que mes données soient traitées pour l’examen de ma candidature, y compris par une analyse automatisée d’aide à la présélection, conformément à la politique de confidentialité. Une revue humaine est toujours requise et aucune décision n’est prise uniquement par l’IA.",
    marketing:
      "J’accepte de recevoir occasionnellement des informations sur des opportunités professionnelles.",
    submit: "Envoyer ma candidature",
    sending: "Envoi en cours…",
    successTitle: "Candidature reçue",
    successText:
      "Votre profil a bien été enregistré. Conservez votre numéro de suivi :",
    backHome: "Retour au site",
    consentError: "Votre consentement RGPD est requis.",
    fileError:
      "Veuillez joindre un CV au format PDF ou DOCX de 4 Mo maximum (le format Word ancien .doc n’est pas accepté).",
    turnstile: "Veuillez valider la vérification de sécurité avant l’envoi.",
    genericError:
      "La candidature n’a pas pu être envoyée. Vérifiez les informations et réessayez.",
    privacyNote:
      "Ne transmettez aucune donnée de patient, dossier médical ou information clinique dans ce formulaire.",
    confidentiality: "Données traitées de manière confidentielle",
    international: "Opportunités internationales sélectionnées",
    humanReview: "Examen humain de chaque profil",
    select: "Sélectionner dans la liste",
    otherSpecialty: "Autre spécialité ou profession",
    noMatch: "Aucune spécialité ne correspond à votre recherche.",
    selected: "Sélectionné : {specialty}",
    clearSpecialtySearch: "Effacer la recherche de spécialité",
    cvField: "CV",
    consentField: "Consentement au traitement des données",
    gdprPolicyLink: "politique de confidentialité",
    newTab: "(s’ouvre dans un nouvel onglet)",
    metaTitle:
      "Recrutement international de professionnels de santé | Hippocampus Consulting",
    metaDescription:
      "Déposez votre CV pour être considéré pour des opportunités de recrutement médical en Europe, au Canada et au Moyen-Orient.",
  },
  en: {
    eyebrow: "Hippocampus Consulting · Medical mobility",
    title: "Your expertise can cross borders.",
    intro:
      "We are building an international network of healthcare professionals for selected opportunities in Europe, Canada and the Middle East.",
    nav: "Recruitment",
    standardPathTitle: "International medical mobility",
    standardPathText:
      "Hospitals, clinics and healthcare institutions across Europe, Canada and the Middle East.",
    vvipPathTitle: "VVIP & Offshore missions",
    vvipPathText:
      "Oil rigs, remote sites, offshore companies and critical environments.",
    vvipPathCta: "Explore the VVIP pathway",
    formTitle: "Submit your application",
    formIntro:
      "Share your profile with us. A complete application helps us identify relevant opportunities.",
    firstName: "First name",
    lastName: "Last name",
    email: "Professional email",
    phone: "Phone",
    specialty: "Specialty / profession",
    specialtySearch: "Search a specialty…",
    specialtyCustom: "Specify your specialty or profession",
    countries: "Target countries",
    otherTargetCountry: "Specify the other country",
    languages: "Professional languages",
    experience: "Years of experience",
    message: "Message or professional project",
    cv: "CV (PDF or DOCX — 4 MB maximum)",
    chooseFile: "Choose a file",
    kilobytes: "KB",
    megabytes: "MB",
    noFile: "No file selected",
    gdpr: "I consent to my data being processed to review my application, including automated analysis to assist pre-screening, in accordance with the privacy policy. Human review is always required and no decision is made solely by AI.",
    marketing:
      "I agree to occasionally receive information about professional opportunities.",
    submit: "Submit my application",
    sending: "Sending…",
    successTitle: "Application received",
    successText: "Your profile has been registered. Keep your tracking number:",
    backHome: "Back to site",
    consentError: "GDPR consent is required.",
    fileError:
      "Please attach a PDF or DOCX CV up to 4 MB (the legacy Word .doc format is not accepted).",
    genericError:
      "Your application could not be sent. Check the information and try again.",
    privacyNote:
      "Do not submit patient data, medical records or clinical information through this form.",
    confidentiality: "Confidential data handling",
    international: "Selected international opportunities",
    humanReview: "Human review of every profile",
    select: "Select from list",
    otherSpecialty: "Other specialty or profession",
    noMatch: "No specialty matches your search.",
    selected: "Selected: {specialty}",
    clearSpecialtySearch: "Clear the specialty search",
    cvField: "CV",
    consentField: "Consent to data processing",
    gdprPolicyLink: "privacy policy",
    newTab: "(opens in a new tab)",
    metaTitle: "International healthcare recruitment | Hippocampus Consulting",
    metaDescription:
      "Submit your CV to be considered for healthcare recruitment opportunities in Europe, Canada and the Middle East.",
  },
  de: {
    eyebrow: "Hippocampus Consulting · Medizinische Mobilität",
    title: "Ihre Expertise kennt keine Grenzen.",
    intro:
      "Wir bauen ein internationales Netzwerk von Gesundheitsfachkräften für ausgewählte Möglichkeiten in Europa, Kanada und dem Nahen Osten auf.",
    nav: "Recruiting",
    standardPathTitle: "Internationale medizinische Mobilität",
    standardPathText:
      "Krankenhäuser, Kliniken und Gesundheitseinrichtungen in Europa, Kanada und dem Nahen Osten.",
    vvipPathTitle: "VVIP- & Offshore-Missionen",
    vvipPathText:
      "Bohrinseln, abgelegene Standorte, Offshore-Unternehmen und kritische Umgebungen.",
    vvipPathCta: "VVIP-Pfad entdecken",
    formTitle: "Bewerbung einreichen",
    formIntro:
      "Teilen Sie Ihr Profil mit uns. Eine vollständige Bewerbung erleichtert die Zuordnung zu passenden Möglichkeiten.",
    firstName: "Vorname",
    lastName: "Nachname",
    email: "Berufliche E-Mail",
    phone: "Telefon",
    specialty: "Fachgebiet / Beruf",
    specialtySearch: "Fachgebiet suchen…",
    specialtyCustom: "Geben Sie Ihr Fachgebiet an",
    countries: "Zielländer",
    languages: "Berufssprachen",
    experience: "Berufserfahrung in Jahren",
    message: "Nachricht oder berufliches Projekt",
    cv: "Lebenslauf (PDF oder DOCX — maximal 4 MB)",
    chooseFile: "Datei auswählen",
    kilobytes: "KB",
    megabytes: "MB",
    noFile: "Keine Datei ausgewählt",
    gdpr: "Ich stimme der Verarbeitung meiner Daten zur Prüfung meiner Bewerbung einschließlich einer automatisierten Analyse zur Unterstützung der Vorauswahl gemäß der Datenschutzerklärung zu. Eine menschliche Prüfung ist immer erforderlich; keine Entscheidung wird ausschließlich durch KI getroffen.",
    marketing:
      "Ich möchte gelegentlich Informationen zu beruflichen Möglichkeiten erhalten.",
    submit: "Bewerbung senden",
    sending: "Wird gesendet…",
    successTitle: "Bewerbung erhalten",
    successText:
      "Ihr Profil wurde gespeichert. Bewahren Sie Ihre Referenznummer auf:",
    backHome: "Zur Website",
    consentError: "Die RGPD-Zustimmung ist erforderlich.",
    fileError:
      "Bitte fügen Sie einen PDF- oder DOCX-Lebenslauf bis 4 MB bei (das alte Word-Format .doc wird nicht akzeptiert).",
    genericError:
      "Die Bewerbung konnte nicht gesendet werden. Bitte prüfen Sie die Angaben und versuchen Sie es erneut.",
    privacyNote:
      "Übermitteln Sie keine Patientendaten, medizinischen Akten oder klinischen Informationen über dieses Formular.",
    confidentiality: "Vertrauliche Datenverarbeitung",
    international: "Ausgewählte internationale Möglichkeiten",
    humanReview: "Menschliche Prüfung jedes Profils",
    select: "Aus der Liste wählen",
    otherSpecialty: "Anderes Fachgebiet",
    noMatch: "Keine passende Fachgebiet gefunden.",
    selected: "Ausgewählt: {specialty}",
    clearSpecialtySearch: "Fachgebietssuche löschen",
    cvField: "Lebenslauf",
    consentField: "Einwilligung in die Datenverarbeitung",
    gdprPolicyLink: "Datenschutzerklärung",
    newTab: "(öffnet sich in einem neuen Tab)",
    metaTitle:
      "Internationales Recruiting von Gesundheitsfachkräften | Hippocampus Consulting",
    metaDescription:
      "Reichen Sie Ihren Lebenslauf für internationale Recruiting-Möglichkeiten in Europa, Kanada und dem Nahen Osten ein.",
  },
  zh: {
    eyebrow: "Hippocampus Consulting · 国际医疗人才流动",
    title: "让您的专业能力走向国际。",
    intro:
      "我们正在建立医疗专业人员国际网络，匹配欧洲、加拿大和中东地区经过筛选的职业机会。",
    nav: "招聘",
    standardPathTitle: "国际医疗人才流动",
    standardPathText: "欧洲、加拿大和中东地区的医院、诊所及医疗机构。",
    vvipPathTitle: "VVIP 与离岸任务",
    vvipPathText: "石油平台、偏远驻地、离岸企业和高风险环境。",
    vvipPathCta: "了解 VVIP 任务",
    formTitle: "提交申请",
    formIntro: "请分享您的职业资料。完整的申请有助于我们识别合适的机会。",
    firstName: "名",
    lastName: "姓",
    email: "职业邮箱",
    phone: "电话",
    specialty: "专业 / 职业",
    specialtySearch: "搜索专业…",
    specialtyCustom: "请输入您的专业或职业",
    countries: "目标国家",
    languages: "职业语言",
    experience: "工作年限",
    message: "留言或职业项目",
    cv: "简历（PDF 或 DOCX，最大 4 MB）",
    chooseFile: "选择文件",
    kilobytes: "KB",
    megabytes: "MB",
    noFile: "未选择文件",
    gdpr: "我同意根据隐私政策处理我的个人数据以审核申请，包括使用自动化分析辅助初步筛选。始终需要人工审核，不会仅依据人工智能作出决定。",
    marketing: "我同意偶尔接收职业机会相关信息。",
    submit: "提交申请",
    sending: "正在发送…",
    successTitle: "已收到申请",
    successText: "您的资料已登记。请保存您的跟踪编号：",
    backHome: "返回网站",
    consentError: "需要您的隐私同意。",
    fileError:
      "请附加不超过 4 MB 的 PDF 或 DOCX 简历（不接受旧版 Word .doc 格式）。",
    genericError: "申请无法发送。请检查信息后重试。",
    privacyNote: "请勿在此表单中提交患者数据、病历或临床信息。",
    confidentiality: "机密数据处理",
    international: "精选国际机会",
    humanReview: "人工审核每份资料",
    select: "从列表中选择",
    otherSpecialty: "其他专业或职业",
    noMatch: "未找到符合条件的专业。",
    selected: "已选择：{specialty}",
    clearSpecialtySearch: "清除专业搜索",
    cvField: "简历",
    consentField: "数据处理同意",
    gdprPolicyLink: "隐私政策",
    newTab: "（在新标签页中打开）",
    metaTitle: "国际医疗专业人员招聘 | Hippocampus Consulting",
    metaDescription:
      "提交您的简历，我们将为您考虑欧洲、加拿大和中东地区的医疗招聘机会。",
  },
} as const;

const publicTrustCopy = {
  fr: {
    title: "Votre candidature, traitée avec rigueur",
    confidentiality:
      "Votre CV est conservé dans un espace privé, accessible uniquement aux personnes habilitées à instruire votre candidature.",
    consent:
      "Votre consentement est recueilli avant le traitement. Les communications sur les opportunités restent facultatives.",
    humanReview:
      "L’IA aide à organiser les informations du CV ; l’évaluation du profil et toute décision relèvent exclusivement d’une revue humaine.",
    timeline:
      "Délai indicatif : une première revue est généralement engagée sous 5 jours ouvrés, selon la mission et le volume de dossiers.",
  },
  en: {
    title: "Your application, handled with care",
    confidentiality:
      "Your CV is kept in a private area and is accessible only to authorised personnel reviewing your application.",
    consent:
      "Your consent is collected before processing. Opportunity communications remain optional.",
    humanReview:
      "AI helps organise CV information; profile assessment and every decision remain exclusively subject to human review.",
    timeline:
      "Indicative timing: an initial review is generally started within 5 business days, depending on the assignment and application volume.",
  },
  de: {
    title: "Ihre Bewerbung wird sorgfältig behandelt",
    confidentiality:
      "Ihr Lebenslauf wird in einem privaten Bereich aufbewahrt und ist nur für zur Prüfung Ihrer Bewerbung berechtigte Personen zugänglich.",
    consent:
      "Ihre Einwilligung wird vor der Verarbeitung eingeholt. Informationen zu beruflichen Möglichkeiten bleiben optional.",
    humanReview:
      "KI hilft bei der Strukturierung der Lebenslaufinformationen; Profilbewertung und jede Entscheidung unterliegen ausschließlich einer menschlichen Prüfung.",
    timeline:
      "Unverbindlicher Zeitraum: Eine erste Prüfung beginnt in der Regel innerhalb von 5 Werktagen, abhängig vom Auftrag und der Anzahl der Bewerbungen.",
  },
  zh: {
    title: "您的申请将被审慎处理",
    confidentiality: "您的简历存放于私密区域，仅限获授权审核申请的人员访问。",
    consent: "处理前会征得您的同意；接收职业机会信息完全自愿。",
    humanReview:
      "人工智能仅协助整理简历信息；资料评估及任何决定均完全由人工审核作出。",
    timeline:
      "参考时限：我们通常会在 5 个工作日内启动初步审核，具体取决于任务和申请量。",
  },
} as const;

const diplomaCountryCopy = {
  fr: {
    label: "Pays d’obtention du diplôme",
    search: "Rechercher un pays dans le monde…",
    clear: "Effacer la recherche de pays",
    noMatch: "Aucun pays ne correspond à votre recherche.",
  },
  en: {
    label: "Country where the diploma was obtained",
    search: "Search any country…",
    clear: "Clear the country search",
    noMatch: "No country matches your search.",
  },
  de: {
    label: "Land des Diplomerwerbs",
    search: "Land weltweit suchen…",
    clear: "Ländersuche löschen",
    noMatch: "Kein Land entspricht Ihrer Suche.",
  },
  zh: {
    label: "获得文凭的国家",
    search: "搜索世界各地的国家…",
    clear: "清除国家搜索",
    noMatch: "未找到符合条件的国家。",
  },
} as const;
export const otherTargetCountryLabel = {
  fr: "Autre pays à préciser",
  en: "Specify the other country",
  de: "Anderes Land bitte angeben",
  zh: "请注明其他国家",
} as const;

type Language = keyof typeof copy;
type FormState = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  specialty: string;
  specialtyCustom: string;
  diplomaCountry: string;
  targetCountries: string[];
  otherTargetCountry: string;
  languages: string[];
  otherLanguage: string;
  yearsExperience: string;
  message: string;
  gdprConsent: boolean;
  marketingConsent: boolean;
  website: string;
};

export const initialForm: FormState = {
  firstName: "",
  lastName: "",
  email: "",
  phone: "",
  specialty: "",
  specialtyCustom: "",
  diplomaCountry: "",
  targetCountries: [],
  otherTargetCountry: "",
  languages: [],
  otherLanguage: "",
  yearsExperience: "",
  message: "",
  gdprConsent: false,
  marketingConsent: false,
  website: "",
};

/** Fields the standard form checks before sending, in the order they appear on it. */
const standardFields = [
  "firstName",
  "lastName",
  "email",
  "specialty",
  "specialtyCustom",
  "diplomaCountry",
  "targetCountries",
  "otherTargetCountry",
  "cv",
  "gdprConsent",
  "turnstile",
] as const;
type StandardField = (typeof standardFields)[number];
/** Control focused for each of them; the anti-bot check takes no focus. */
const standardFieldIds: Record<Exclude<StandardField, "turnstile">, string> = {
  firstName: "recruitment-firstName",
  lastName: "recruitment-lastName",
  email: "recruitment-email",
  specialty: "recruitment-specialty",
  specialtyCustom: "recruitment-specialty-custom",
  diplomaCountry: "recruitment-diploma-country-search",
  targetCountries: "recruitment-target-country-0",
  otherTargetCountry: "recruitment-other-target-country",
  cv: "recruitment-cv",
  gdprConsent: "recruitment-gdpr-consent",
};

/**
 * Fields the standard form refuses to send, in the order of the form, which the alert follows (A11Y-03).
 * `diplomaCountry` is the country resolved for sending, empty when none was chosen.
 */
export function standardInvalidFields(
  form: FormState,
  file: Pick<File, "name" | "size" | "type"> | null,
  turnstileToken: string | null,
  diplomaCountry: string
): Set<StandardField> {
  const isCustomSpecialty = form.specialty === "Autre spécialité ou profession";
  const invalid = new Set<StandardField>();
  if (!form.firstName.trim()) invalid.add("firstName");
  if (!form.lastName.trim()) invalid.add("lastName");
  // The server's rule: "amina@example.c" passed the page, then the server refused it.
  if (!isEmailAddress(cleanTextInput(form.email))) invalid.add("email");
  if (!(isCustomSpecialty ? form.specialtyCustom.trim() : form.specialty))
    invalid.add(isCustomSpecialty ? "specialtyCustom" : "specialty");
  if (!diplomaCountry) invalid.add("diplomaCountry");
  if (!form.targetCountries.length) invalid.add("targetCountries");
  if (
    form.targetCountries.includes(OTHER_TARGET_COUNTRY) &&
    !form.otherTargetCountry.trim()
  )
    invalid.add("otherTargetCountry");
  if (!file || !isAcceptedCvFile(file)) invalid.add("cv");
  if (!form.gdprConsent) invalid.add("gdprConsent");
  if (!turnstileToken) invalid.add("turnstile");
  return invalid;
}

/**
 * Size of the chosen CV in the page's language: « 120 Ko » or « 1,5 Mo » in French, « 120 KB » or
 * « 1.5 MB » in English, not « 0.00 MB »; two decimals at most. A CV over the limit is rounded up,
 * so that one refused for a few bytes too many reads « 4,01 Mo », not the limit itself; an empty
 * one, refused too, reads « 0 Ko ». The candidate's vault gives its documents' sizes the same way.
 */
function cvSizeLabel(bytes: number, language: Language) {
  return fileSizeLabel(
    bytes,
    language,
    copy[language],
    RECRUITMENT_CV_MAX_BYTES
  );
}

/**
 * What the alert says about the fields the standard form refused (A11Y-03): each one is named,
 * except an attached CV of the wrong format or size, which gets the format hint instead of
 * being listed as missing.
 */
export function standardFieldsToCorrect(
  invalidFields: Iterable<StandardField>,
  file: Pick<File, "name" | "size" | "type"> | null,
  language: Language
): FieldToCorrect[] {
  const t = copy[language];
  const names: Record<StandardField, string> = {
    firstName: t.firstName,
    lastName: t.lastName,
    email: t.email,
    specialty: t.specialty,
    specialtyCustom: t.specialtyCustom,
    diplomaCountry: diplomaCountryCopy[language].label,
    targetCountries: t.countries,
    otherTargetCountry: otherTargetCountryLabel[language],
    cv: t.cvField,
    gdprConsent: t.consentField,
    turnstile: getTurnstileWidgetCopy(language).label,
  };
  return Array.from(invalidFields, field => {
    if (field === "turnstile") return { label: names.turnstile };
    if (field === "cv" && file)
      return { detail: t.fileError, focusId: standardFieldIds.cv };
    return { label: names[field], focusId: standardFieldIds[field] };
  });
}

/** Target countries as sent: « Autre pays » carries the country typed (shared with the VVIP form). */
export function submittedTargetCountries(
  targetCountries: readonly string[],
  otherTargetCountry: string
): string[] {
  return targetCountries.map(country =>
    country === OTHER_TARGET_COUNTRY
      ? `Autre pays : ${otherTargetCountry.trim()}`
      : country
  );
}

/** Professional languages as sent: « Other » gives way to the languages typed, comma separated (shared with the VVIP form). */
export function submittedProfessionalLanguages(
  languages: readonly string[],
  otherLanguage: string
): string[] {
  return languages.flatMap(languageValue =>
    languageValue === "Other"
      ? otherLanguage
          .split(",")
          .map(item => item.trim())
          .filter(Boolean)
      : [languageValue]
  );
}

/** Multipart body of a standard application; `language` is the one the form is shown in. */
export function buildStandardApplicationFormData({
  form,
  cv,
  specialty,
  diplomaCountry,
  turnstileToken,
  language,
}: {
  form: FormState;
  cv: File;
  specialty: string;
  diplomaCountry: string;
  turnstileToken: string;
  language: Language;
}): FormData {
  const body = new FormData();
  body.append("cv", cv);
  body.append("firstName", form.firstName);
  body.append("lastName", form.lastName);
  body.append("email", form.email);
  body.append("phone", form.phone);
  body.append("specialty", specialty);
  body.append("diplomaCountry", diplomaCountry);
  body.append(
    "targetCountries",
    JSON.stringify(
      submittedTargetCountries(form.targetCountries, form.otherTargetCountry)
    )
  );
  body.append(
    "languages",
    JSON.stringify(
      submittedProfessionalLanguages(form.languages, form.otherLanguage)
    )
  );
  body.append("yearsExperience", form.yearsExperience);
  body.append("message", form.message);
  body.append("gdprConsent", form.gdprConsent ? "1" : "0");
  body.append("marketingConsent", form.marketingConsent ? "1" : "0");
  body.append("website", form.website);
  body.append("turnstileToken", turnstileToken);
  body.append("language", language);
  return body;
}

/**
 * iOS may expose a valid file chosen from Files without a reliable MIME type.
 * The server still performs signature and MIME validation before it stores the CV.
 * PDF or DOCX, 4 MB at most (policy shared with the API).
 */
export function isAcceptedCvFile(
  file: Pick<File, "name" | "size" | "type"> | null
): boolean {
  return isAcceptedRecruitmentCvFile(file);
}

/** Message shown when the API refuses an application: the VVIP page's mapping, translated by code. */
export function standardSubmissionErrorMessage(
  payload: { error?: unknown; code?: unknown } | null | undefined,
  language: Language,
  status?: number
): string {
  return recruitmentSubmissionErrorMessage(
    payload,
    language,
    copy[language],
    status
  );
}

/**
 * Sends the application and returns the server's tracking number, or the message to show. When the
 * request never reaches the server (offline, connection closed), the browser's own text (« Failed to
 * fetch ») is not shown: the candidate is asked to try again.
 */
export async function sendStandardApplication(
  body: FormData,
  language: Language,
  send: typeof fetch = fetch
): Promise<{ trackingId: string } | { error: string }> {
  let response: Response;
  try {
    response = await send("/api/recruitment/apply", { method: "POST", body });
  } catch {
    return { error: recruitmentServiceFailureMessage(language) };
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok)
    return {
      error: standardSubmissionErrorMessage(payload, language, response.status),
    };
  if (typeof payload.trackingId !== "string" || !payload.trackingId)
    return { error: copy[language].genericError };
  return { trackingId: payload.trackingId };
}

/** The diploma countries offered, named in `locale`; each is sent as its code (EN-11). */
export function getWorldwideCountries(locale: string) {
  const supportedRegions = WORLDWIDE_COUNTRY_CODES;
  const names = new Intl.DisplayNames([locale], { type: "region" });
  return supportedRegions
    .filter(code => code !== "ZZ")
    .map(code => ({ code, label: names.of(code) || code }))
    .sort((a, b) => a.label.localeCompare(b.label, locale));
}

/**
 * The consent text, unchanged, with its « politique de confidentialité » as a
 * link to the policy (RGPD-03), opened in a new tab so the form keeps what was typed.
 */
function GdprConsentText({
  text,
  policy,
  newTab,
}: {
  text: string;
  policy: string;
  newTab: string;
}) {
  const index = text.indexOf(policy);
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <a
        href="/legal?tab=privacy"
        target="_blank"
        rel="noopener"
        className="font-medium text-primary underline underline-offset-2"
      >
        {policy}
        <span className="sr-only"> {newTab}</span>
      </a>
      {text.slice(index + policy.length)}
    </>
  );
}

function normalizeCountrySearch(value: string, locale: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase(locale)
    .trim();
}

export function filterWorldwideCountries(
  countries: ReturnType<typeof getWorldwideCountries>,
  query: string,
  locale: string
) {
  const search = normalizeCountrySearch(query, locale);
  if (!search) return countries;

  const aliases = ["fr", "en", "de", "zh"];
  return countries.filter(country => {
    const values = [
      country.code,
      country.label,
      ...aliases.map(
        alias =>
          new Intl.DisplayNames([alias], { type: "region" }).of(country.code) ||
          country.code
      ),
    ];
    return values.some(value =>
      normalizeCountrySearch(value, locale).includes(search)
    );
  });
}

const diplomaCountryOptionId = (code: string) =>
  `recruitment-diploma-country-option-${code}`;

/** Option the arrow keys move to in the diploma country list, wrapping at both ends (-1: none). */
function nextListboxIndex(
  key: "ArrowDown" | "ArrowUp",
  current: number,
  count: number
) {
  if (count === 0) return -1;
  if (key === "ArrowDown")
    return current < 0 || current >= count - 1 ? 0 : current + 1;
  return current <= 0 || current >= count ? count - 1 : current - 1;
}

/*
 * Brouillon de la candidature (REC-22), propre à l’onglet comme celui de la réservation
 * (lib/pendingBooking.ts) : la saisie survit à un rechargement et disparaît à la fermeture
 * de l’onglet ou après un envoi réussi. Jamais le CV, ni les consentements (RGPD et
 * communications), ni le champ piège. Stockage bloqué (navigation privée) : pas de brouillon.
 */
const RECRUITMENT_DRAFT_KEY = "recruitment:draft:v1";
const DRAFT_TEXT_FIELDS = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "specialty",
  "specialtyCustom",
  "diplomaCountry",
  "otherTargetCountry",
  "otherLanguage",
  "yearsExperience",
  "message",
] as const;
type RecruitmentDraft = Pick<
  FormState,
  (typeof DRAFT_TEXT_FIELDS)[number] | "targetCountries" | "languages"
>;

function draftStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The draft of this tab, restricted to known fields and choices; empty when none or unreadable. */
function loadRecruitmentDraft(): Partial<RecruitmentDraft> {
  try {
    const stored: unknown = JSON.parse(
      draftStorage()?.getItem(RECRUITMENT_DRAFT_KEY) || "null"
    );
    if (!stored || typeof stored !== "object") return {};
    const value = stored as Record<string, unknown>;
    const draft: Partial<RecruitmentDraft> = {};
    for (const field of DRAFT_TEXT_FIELDS) {
      if (typeof value[field] === "string")
        draft[field] = (value[field] as string).slice(0, 5000);
    }
    if (
      draft.specialty &&
      !recruitmentSpecialtyCategories.some(group =>
        group.items.some(item => item.value === draft.specialty)
      )
    )
      delete draft.specialty;
    // A draft kept before EN-11 holds the country's name: it comes back as its code.
    if (draft.diplomaCountry)
      draft.diplomaCountry = countryCodeOf(draft.diplomaCountry) ?? "";
    const list = (items: unknown): unknown[] =>
      Array.isArray(items) ? items : [];
    draft.targetCountries = countryOptions
      .map(country => country.value)
      .filter(country => list(value.targetCountries).includes(country));
    draft.languages = professionalLanguageOptions
      .map(option => option.value)
      .filter(option => list(value.languages).includes(option));
    return draft;
  } catch {
    return {};
  }
}

function saveRecruitmentDraft(form: FormState) {
  const draft = {
    targetCountries: form.targetCountries,
    languages: form.languages,
  } as RecruitmentDraft;
  for (const field of DRAFT_TEXT_FIELDS) draft[field] = form[field];
  const empty =
    DRAFT_TEXT_FIELDS.every(field => !draft[field].trim()) &&
    !draft.targetCountries.length &&
    !draft.languages.length;
  try {
    if (empty) draftStorage()?.removeItem(RECRUITMENT_DRAFT_KEY);
    else draftStorage()?.setItem(RECRUITMENT_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage unavailable or full: the form still works without a draft.
  }
}

function clearRecruitmentDraft() {
  try {
    draftStorage()?.removeItem(RECRUITMENT_DRAFT_KEY);
  } catch {
    // ignore
  }
}

export default function RecruitmentPage() {
  const { language } = useLanguage();
  const lang = (language in copy ? language : "fr") as Language;
  const t = copy[lang];
  const trust = publicTrustCopy[lang];
  const diplomaCopy = diplomaCountryCopy[lang];
  const [form, setForm] = useState<FormState>(() => ({
    ...initialForm,
    ...loadRecruitmentDraft(),
  }));
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState<
    "idle" | "sending" | "success" | "error"
  >("idle");
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [invalidFields, setInvalidFields] = useState<Set<string>>(
    () => new Set()
  );
  const [errorMessage, setErrorMessage] = useState("");
  const [trackingId, setTrackingId] = useState("");
  const [specialtyQuery, setSpecialtyQuery] = useState("");
  const [diplomaCountryQuery, setDiplomaCountryQuery] = useState(() =>
    countryLabel(form.diplomaCountry, lang)
  );
  const [diplomaCountryOpen, setDiplomaCountryOpen] = useState(false);
  const [diplomaCountryActiveIndex, setDiplomaCountryActiveIndex] =
    useState(-1);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const diplomaCountryPickerRef = useRef<HTMLDivElement>(null);
  const diplomaCountryInputRef = useRef<HTMLInputElement>(null);

  const selectedCountryLabels = useMemo(
    () =>
      countryOptions
        .filter(country => form.targetCountries.includes(country.value))
        .map(country => country.labels[lang])
        .join(", "),
    [form.targetCountries, lang]
  );
  const worldwideCountries = useMemo(() => getWorldwideCountries(lang), [lang]);
  const filteredDiplomaCountries = useMemo(
    () =>
      filterWorldwideCountries(
        worldwideCountries,
        diplomaCountryQuery,
        lang
      ).slice(0, 30),
    [worldwideCountries, diplomaCountryQuery, lang]
  );
  // Liste rendue seulement quand elle a des options : aria-expanded ne désigne jamais une liste absente (A11Y-11).
  const diplomaCountryListShown =
    diplomaCountryOpen && filteredDiplomaCountries.length > 0;
  const diplomaCountryNoMatch =
    diplomaCountryOpen && filteredDiplomaCountries.length === 0;
  // Option active de la liste des pays (A11Y-11) : le focus reste dans le champ, qui l’annonce par aria-activedescendant.
  const activeDiplomaCountry = diplomaCountryOpen
    ? filteredDiplomaCountries[diplomaCountryActiveIndex]
    : undefined;
  const activeDiplomaCountryOptionId = activeDiplomaCountry
    ? diplomaCountryOptionId(activeDiplomaCountry.code)
    : undefined;

  const filteredSpecialtyCategories = useMemo(
    () => filterRecruitmentSpecialties(specialtyQuery, lang),
    [specialtyQuery, lang]
  );

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm(previous => ({ ...previous, [key]: value }));
    setInvalidFields(previous => {
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  };
  const isInvalid = (field: string) =>
    validationAttempted && invalidFields.has(field);

  useEffect(() => {
    const closePicker = (event: MouseEvent) => {
      if (!diplomaCountryPickerRef.current?.contains(event.target as Node))
        setDiplomaCountryOpen(false);
    };
    document.addEventListener("mousedown", closePicker);
    return () => document.removeEventListener("mousedown", closePicker);
  }, []);

  useEffect(() => {
    if (activeDiplomaCountryOptionId)
      document
        .getElementById(activeDiplomaCountryOptionId)
        ?.scrollIntoView({ block: "nearest" });
  }, [activeDiplomaCountryOptionId]);

  useEffect(() => {
    // Once sent, the draft is cleared and must not come back with the confirmation still shown.
    if (status !== "success") saveRecruitmentDraft(form);
  }, [form, status]);

  const closeDiplomaCountryList = () => {
    setDiplomaCountryOpen(false);
    setDiplomaCountryActiveIndex(-1);
  };

  /** The country chosen is kept as its code (EN-11); the field shows its name. */
  const chooseDiplomaCountry = (country: { code: string; label: string }) => {
    update("diplomaCountry", country.code);
    setDiplomaCountryQuery(country.label);
    closeDiplomaCountryList();
  };

  /**
   * A search in the diploma country list. Once the field is emptied, by its clear button or from the
   * keyboard, no country stays chosen (A11Y-11): an empty field no longer hides a country that its
   * note, the draft and the application kept, just as Escape no longer empties a field that shows the
   * country chosen.
   */
  const searchDiplomaCountry = (search: string) => {
    setDiplomaCountryQuery(search);
    setDiplomaCountryActiveIndex(-1);
    setDiplomaCountryOpen(true);
    if (!search) update("diplomaCountry", "");
  };

  /**
   * Up/Down move the active option (opening the list), Enter picks it, Escape closes the list (A11Y-11).
   * The list closed, Escape does nothing: Chromium would empty the search field while the country
   * chosen stays in the form, its note and the draft.
   */
  const handleDiplomaCountryKeyDown = (
    event: KeyboardEvent<HTMLInputElement>
  ) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setDiplomaCountryActiveIndex(
        nextListboxIndex(
          event.key,
          diplomaCountryOpen ? diplomaCountryActiveIndex : -1,
          filteredDiplomaCountries.length
        )
      );
      setDiplomaCountryOpen(true);
    } else if (event.key === "Enter" && activeDiplomaCountry) {
      event.preventDefault();
      chooseDiplomaCountry(activeDiplomaCountry);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (diplomaCountryOpen) closeDiplomaCountryList();
    }
  };

  const toggleCountry = (country: string) => {
    const targetCountries = form.targetCountries.includes(country)
      ? form.targetCountries.filter(item => item !== country)
      : [...form.targetCountries, country];
    setForm(previous => ({
      ...previous,
      targetCountries,
      otherTargetCountry: targetCountries.includes(OTHER_TARGET_COUNTRY)
        ? previous.otherTargetCountry
        : "",
    }));
    setInvalidFields(previous => {
      const next = new Set(previous);
      next.delete("targetCountries");
      next.delete("otherTargetCountry");
      return next;
    });
  };

  const toggleProfessionalLanguage = (languageValue: string) => {
    update(
      "languages",
      form.languages.includes(languageValue)
        ? form.languages.filter(item => item !== languageValue)
        : [...form.languages, languageValue]
    );
  };

  /**
   * A CV of the wrong format or size is reported as soon as it is chosen, not only when sending (A11Y-03).
   * The alert of a refused send, or of a refused CV, then names what is still to correct, without taking
   * focus from the file field; a server's refusal stays until a refused CV replaces it.
   */
  const chooseCv = (selected: File | null) => {
    setFile(selected);
    const refused = selected !== null && !isAcceptedCvFile(selected);
    const remaining = new Set(invalidFields);
    if (refused) remaining.add("cv");
    else remaining.delete("cv");
    if (turnstileToken) remaining.delete("turnstile");
    setInvalidFields(remaining);
    if (!refused && !invalidFields.size) return;
    setValidationAttempted(true);
    const toCorrect = standardFields.filter(field => remaining.has(field));
    if (toCorrect.length) {
      setStatus("error");
      setErrorMessage(
        fieldsToCorrectMessage(
          standardFieldsToCorrect(toCorrect, selected, lang),
          lang
        )
      );
    } else {
      setStatus("idle");
      setErrorMessage("");
    }
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage("");
    setValidationAttempted(true);
    const submittedDiplomaCountry = resolveCountryForSubmission(
      form.diplomaCountry,
      new FormData(event.currentTarget).get("diplomaCountry"),
      worldwideCountries
    );
    const isCustomSpecialty =
      form.specialty === "Autre spécialité ou profession";
    const finalSpecialty = isCustomSpecialty
      ? form.specialtyCustom.trim()
      : form.specialty;
    const nextInvalidFields = standardInvalidFields(
      form,
      file,
      turnstileToken,
      submittedDiplomaCountry
    );
    if (nextInvalidFields.size) {
      setInvalidFields(nextInvalidFields);
      setStatus("error");
      setErrorMessage(
        reportFieldsToCorrect(
          standardFieldsToCorrect(nextInvalidFields, file, lang),
          lang
        )
      );
      return;
    }
    setInvalidFields(new Set());
    if (!file) return;
    if (!turnstileToken) return;

    const body = buildStandardApplicationFormData({
      form,
      cv: file,
      specialty: finalSpecialty,
      diplomaCountry: submittedDiplomaCountry,
      turnstileToken,
      language: lang,
    });

    setStatus("sending");
    const result = await sendStandardApplication(body, lang);
    if ("trackingId" in result) {
      clearRecruitmentDraft();
      setTrackingId(result.trackingId);
      setTurnstileToken(null);
      setValidationAttempted(false);
      setStatus("success");
      return;
    }
    setTurnstileToken(null);
    setTurnstileAttempt(value => value + 1);
    setStatus("error");
    setErrorMessage(result.error);
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <SEOHead
        title={t.metaTitle}
        description={t.metaDescription}
        ogUrl="https://drahmedbenlallahom.com/recruitment/standard"
      />
      <Navigation />
      <main className="recruitment-page pt-28 md:pt-36">
        <section className="container grid gap-12 pb-16 lg:grid-cols-[0.9fr_1.1fr] lg:items-start">
          {/* Sans coins arrondis : ce bloc sans fond rognait la première lettre du sur-titre (PUB-17) ; overflow-hidden contient le globe, discret derrière le texte (PUB-18). */}
          <div className="relative isolate overflow-hidden lg:sticky lg:top-32">
            <img
              src="/assets/medical-hero.svg"
              alt=""
              aria-hidden="true"
              className="hero-globe pointer-events-none absolute -right-28 top-4 h-[30rem] w-[23rem] rounded-full object-cover opacity-20 mix-blend-screen [mask-image:radial-gradient(ellipse_at_center,black_36%,transparent_72%)]"
            />
            <p className="section-kicker">{t.eyebrow}</p>
            <h1 className="mt-5 max-w-2xl font-display text-4xl leading-tight text-foreground md:text-6xl">
              {t.title}
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-8 text-muted-foreground">
              {t.intro}
            </p>
            <div className="mt-10 grid gap-3">
              {[
                { icon: Globe2, text: t.international },
                { icon: ShieldCheck, text: t.confidentiality },
                { icon: UsersRound, text: t.humanReview },
              ].map(item => {
                const Icon = item.icon;
                return (
                  <div
                    key={item.text}
                    className="editorial-card flex items-center gap-3 p-4"
                  >
                    <Icon className="h-5 w-5 shrink-0 text-primary" />
                    <span className="text-sm text-foreground">{item.text}</span>
                  </div>
                );
              })}
            </div>
            <section
              className="mt-6 rounded-2xl border border-primary/20 bg-primary/5 p-5"
              aria-labelledby="recruitment-public-trust-title"
            >
              <h2
                id="recruitment-public-trust-title"
                className="font-display text-xl text-foreground"
              >
                {trust.title}
              </h2>
              <ul className="mt-4 space-y-3 text-sm leading-6 text-muted-foreground">
                <li className="flex gap-3">
                  <ShieldCheck
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>{trust.confidentiality}</span>
                </li>
                <li className="flex gap-3">
                  <UserCheck
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>{trust.consent}</span>
                </li>
                <li className="flex gap-3">
                  <UsersRound
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>{trust.humanReview}</span>
                </li>
                <li className="flex gap-3">
                  <Clock3
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>{trust.timeline}</span>
                </li>
              </ul>
            </section>
          </div>

          {/* Sous lg, le formulaire passe avant la présentation (REC-22). */}
          <div className="editorial-card order-first p-5 md:p-8 lg:order-none">
            {status === "success" ? (
              <div className="py-10 text-center" role="status">
                <CheckCircle2 className="mx-auto h-14 w-14 text-primary" />
                <h2 className="mt-5 font-display text-3xl text-foreground">
                  {t.successTitle}
                </h2>
                <p className="mx-auto mt-3 max-w-md text-muted-foreground">
                  {t.successText}
                </p>
                <p className="mt-4 rounded-lg bg-primary/10 px-4 py-3 font-mono text-lg font-semibold text-primary">
                  {trackingId}
                </p>
                <Link href="/" className="cta-primary mt-8 inline-flex">
                  {t.backHome}
                </Link>
              </div>
            ) : (
              <>
                <h2 className="font-display text-3xl text-foreground">
                  {t.formTitle}
                </h2>
                <p className="mt-3 text-sm leading-6 text-muted-foreground">
                  {t.formIntro}
                </p>
                {/* Avertissement avant les champs, sur téléphone comme sur grand écran. */}
                <p className="mt-3 text-sm leading-6 text-muted-foreground">
                  {t.privacyNote}
                </p>
                <form
                  onSubmit={handleSubmit}
                  className="mt-8 space-y-6"
                  noValidate
                >
                  <div className="grid gap-5 sm:grid-cols-2">
                    {[
                      { key: "firstName" as const, label: t.firstName },
                      { key: "lastName" as const, label: t.lastName },
                    ].map(field => (
                      <label
                        key={field.key}
                        className="recruitment-field-group"
                      >
                        <span>{field.label} *</span>
                        <input
                          id={`recruitment-${field.key}`}
                          required
                          value={form[field.key]}
                          aria-invalid={isInvalid(field.key)}
                          onChange={event =>
                            update(field.key, event.target.value)
                          }
                          className={`recruitment-field ${isInvalid(field.key) ? "form-field-invalid" : ""}`}
                          autoComplete={
                            field.key === "firstName"
                              ? "given-name"
                              : "family-name"
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <div className="grid gap-5 sm:grid-cols-2">
                    <label className="recruitment-field-group">
                      <span>{lang === "fr" ? "Email" : t.email} *</span>
                      <input
                        id="recruitment-email"
                        type="email"
                        required
                        value={form.email}
                        aria-invalid={isInvalid("email")}
                        onChange={event =>
                          update("email", cleanTextInput(event.target.value))
                        }
                        className={`recruitment-field ${isInvalid("email") ? "form-field-invalid" : ""}`}
                        autoComplete="email"
                      />
                    </label>
                    <label className="recruitment-field-group">
                      <span>{t.phone}</span>
                      <input
                        id="recruitment-phone"
                        type="tel"
                        value={form.phone}
                        onChange={event => update("phone", event.target.value)}
                        className="recruitment-field"
                        autoComplete="tel"
                      />
                    </label>
                  </div>
                  <div className="grid gap-5 sm:grid-cols-2">
                    <div className="recruitment-field-group">
                      <span id="recruitment-specialty-label">
                        {t.specialty} *
                      </span>
                      <div className="site-search-shell">
                        <Search
                          className="site-search-icon"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          value={specialtyQuery}
                          onChange={event =>
                            setSpecialtyQuery(event.target.value)
                          }
                          placeholder={t.specialtySearch}
                          aria-label={t.specialtySearch}
                          className={`recruitment-field site-search-input text-sm ${specialtyQuery ? "site-search-input-with-clear" : ""}`}
                        />
                        {specialtyQuery && (
                          <button
                            type="button"
                            onClick={() => setSpecialtyQuery("")}
                            className="site-search-clear"
                            aria-label={t.clearSpecialtySearch}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                      <select
                        id="recruitment-specialty"
                        required
                        value={form.specialty}
                        aria-labelledby="recruitment-specialty-label"
                        aria-invalid={isInvalid("specialty")}
                        onChange={event =>
                          update("specialty", event.target.value)
                        }
                        className={`recruitment-field ${isInvalid("specialty") ? "form-field-invalid" : ""}`}
                      >
                        <option value="">{t.select}</option>
                        {filteredSpecialtyCategories.length === 0 ? (
                          <option value="" disabled>
                            {t.noMatch}
                          </option>
                        ) : (
                          filteredSpecialtyCategories.map(group => (
                            <optgroup
                              key={group.category.fr}
                              label={group.category[lang] || group.category.fr}
                            >
                              {group.items.map(item => (
                                <option key={item.value} value={item.value}>
                                  {item.labels[lang]}
                                </option>
                              ))}
                            </optgroup>
                          ))
                        )}
                      </select>
                      {form.specialty &&
                        form.specialty !== "Autre spécialité ou profession" && (
                          <p className="mt-1.5 text-xs text-primary font-medium">
                            {t.selected.replace(
                              "{specialty}",
                              recruitmentSpecialtyLabel(form.specialty, lang)
                            )}
                          </p>
                        )}
                      {form.specialty === "Autre spécialité ou profession" && (
                        <label className="recruitment-field-group mt-3">
                          <span>{t.specialtyCustom} *</span>
                          <input
                            id="recruitment-specialty-custom"
                            required
                            value={form.specialtyCustom}
                            maxLength={RECRUITMENT_CUSTOM_SPECIALTY_MAX_LENGTH}
                            aria-invalid={isInvalid("specialtyCustom")}
                            onChange={event =>
                              update("specialtyCustom", event.target.value)
                            }
                            className={`recruitment-field ${isInvalid("specialtyCustom") ? "form-field-invalid" : ""}`}
                            placeholder={customSpecialtyPlaceholder[lang]}
                          />
                        </label>
                      )}
                    </div>

                    {/* content-start : le champ suit son libellé au lieu de s’étirer sur la hauteur de la spécialité (PUB-17). */}
                    <label className="recruitment-field-group content-start">
                      <span>{t.experience}</span>
                      <input
                        id="recruitment-experience"
                        type="number"
                        min="0"
                        max="70"
                        value={form.yearsExperience}
                        onChange={event =>
                          update("yearsExperience", event.target.value)
                        }
                        className="recruitment-field"
                      />
                    </label>
                  </div>

                  {/* Liste fermée dès que le focus quitte le champ et son bouton d’effacement (A11Y-11). */}
                  <div
                    ref={diplomaCountryPickerRef}
                    className="recruitment-field-group relative"
                    onBlur={event => {
                      if (
                        !event.currentTarget.contains(
                          event.relatedTarget as Node | null
                        )
                      )
                        closeDiplomaCountryList();
                    }}
                  >
                    <span id="recruitment-diploma-country-label">
                      {diplomaCopy.label} *
                    </span>
                    <div className="site-search-shell">
                      <Search className="site-search-icon" aria-hidden="true" />
                      <input
                        ref={diplomaCountryInputRef}
                        id="recruitment-diploma-country-search"
                        name="diplomaCountry"
                        type="search"
                        value={diplomaCountryQuery}
                        onFocus={() => setDiplomaCountryOpen(true)}
                        onInput={event => {
                          const visibleCountry = event.currentTarget.value;
                          const matchingCountry = worldwideCountries.find(
                            country => country.label === visibleCountry
                          );
                          if (matchingCountry)
                            update("diplomaCountry", matchingCountry.code);
                        }}
                        onChange={event =>
                          searchDiplomaCountry(event.target.value)
                        }
                        onKeyDown={handleDiplomaCountryKeyDown}
                        placeholder={diplomaCopy.search}
                        aria-labelledby="recruitment-diploma-country-label"
                        aria-describedby={
                          form.diplomaCountry
                            ? "recruitment-diploma-country-chosen"
                            : undefined
                        }
                        aria-invalid={isInvalid("diplomaCountry")}
                        className={`recruitment-field site-search-input ${diplomaCountryQuery ? "site-search-input-with-clear" : ""} ${isInvalid("diplomaCountry") ? "form-field-invalid" : ""}`}
                        role="combobox"
                        aria-expanded={diplomaCountryListShown}
                        aria-controls="recruitment-diploma-country-options"
                        aria-autocomplete="list"
                        aria-activedescendant={activeDiplomaCountryOptionId}
                      />
                      {diplomaCountryQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            searchDiplomaCountry("");
                            diplomaCountryInputRef.current?.focus();
                          }}
                          className="site-search-clear"
                          aria-label={diplomaCopy.clear}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                    {/* Le pays retenu, annoncé avec le champ tant qu’une recherche tapée par-dessus ne l’a pas remplacé (A11Y-11). */}
                    {form.diplomaCountry && (
                      <p
                        id="recruitment-diploma-country-chosen"
                        className="text-xs font-medium text-primary"
                      >
                        {diplomaCopy.label} :{" "}
                        {countryLabel(form.diplomaCountry, lang)}
                      </p>
                    )}
                    {diplomaCountryListShown && (
                      // Liste et options hors de l’ordre de tabulation : défilante, la liste serait sinon un arrêt
                      // de Tab où flèches et Entrée ne font rien ; mousedown annulé pour garder le focus dans le champ.
                      <ul
                        id="recruitment-diploma-country-options"
                        role="listbox"
                        tabIndex={-1}
                        aria-label={diplomaCopy.label}
                        className="recruitment-country-options"
                        onMouseDown={event => event.preventDefault()}
                      >
                        {filteredDiplomaCountries.map((country, index) => (
                          <li
                            key={country.code}
                            id={diplomaCountryOptionId(country.code)}
                            role="option"
                            aria-selected={index === diplomaCountryActiveIndex}
                            className="recruitment-country-option cursor-pointer"
                            onClick={() => chooseDiplomaCountry(country)}
                          >
                            <span>{country.label}</span>
                            <span className="text-xs text-muted-foreground">
                              {country.code}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {/* Présent dès le premier rendu (vide sinon) pour que « aucun pays » soit annoncé ; le champ ne se dit alors pas ouvert (A11Y-11). */}
                    <p
                      role="status"
                      className={
                        diplomaCountryNoMatch
                          ? "recruitment-country-options px-4 py-3 text-sm text-muted-foreground"
                          : "sr-only"
                      }
                    >
                      {diplomaCountryNoMatch ? diplomaCopy.noMatch : ""}
                    </p>
                  </div>

                  {/* Pays et langues sur deux colonnes dès 360 px pour raccourcir le formulaire (REC-22) ; une seule en dessous, où les mots longs se couperaient. */}
                  <fieldset
                    className={
                      isInvalid("targetCountries")
                        ? "form-consent-group-invalid"
                        : ""
                    }
                  >
                    <legend className="mb-3 text-sm font-medium text-foreground">
                      {t.countries} *
                    </legend>
                    <div className="grid gap-2 min-[360px]:grid-cols-2">
                      {countryOptions.map((country, index) => (
                        <label
                          key={country.value}
                          className="form-consent-item flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-foreground [overflow-wrap:anywhere] sm:gap-3 sm:px-3"
                        >
                          <input
                            id={`recruitment-target-country-${index}`}
                            type="checkbox"
                            checked={form.targetCountries.includes(
                              country.value
                            )}
                            onChange={() => toggleCountry(country.value)}
                            className="form-consent-checkbox"
                          />
                          {country.labels[lang]}
                        </label>
                      ))}
                    </div>
                    {form.targetCountries.includes(OTHER_TARGET_COUNTRY) && (
                      <label className="recruitment-field-group mt-4 animate-in fade-in duration-200">
                        <span>{otherTargetCountryLabel[lang]} *</span>
                        <input
                          id="recruitment-other-target-country"
                          required
                          value={form.otherTargetCountry}
                          aria-invalid={isInvalid("otherTargetCountry")}
                          onChange={event =>
                            update("otherTargetCountry", event.target.value)
                          }
                          className={`recruitment-field ${isInvalid("otherTargetCountry") ? "form-field-invalid" : ""}`}
                        />
                      </label>
                    )}
                    <p className="sr-only">{selectedCountryLabels}</p>
                  </fieldset>

                  <fieldset>
                    <legend className="mb-3 text-sm font-medium text-foreground">
                      {t.languages}
                    </legend>
                    <div className="grid gap-2 min-[360px]:grid-cols-2">
                      {professionalLanguageOptions.map(option => (
                        <label
                          key={option.value}
                          className="form-consent-item flex min-h-11 items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-foreground transition-colors [overflow-wrap:anywhere] hover:border-primary/45 sm:gap-3 sm:px-3"
                        >
                          <input
                            type="checkbox"
                            checked={form.languages.includes(option.value)}
                            onChange={() =>
                              toggleProfessionalLanguage(option.value)
                            }
                            className="form-consent-checkbox"
                          />
                          {option.labels[lang]}
                        </label>
                      ))}
                    </div>
                    {form.languages.includes("Other") && (
                      <label className="recruitment-field-group mt-4 animate-in fade-in duration-200">
                        <span>{otherLanguageLabel[lang]}</span>
                        <input
                          id="recruitment-other-language"
                          value={form.otherLanguage}
                          onChange={event =>
                            update("otherLanguage", event.target.value)
                          }
                          placeholder={otherLanguagePlaceholder[lang]}
                          className="recruitment-field"
                        />
                      </label>
                    )}
                  </fieldset>

                  <label className="recruitment-field-group">
                    <span>{t.message}</span>
                    <textarea
                      id="recruitment-message"
                      value={form.message}
                      onChange={event => update("message", event.target.value)}
                      className="recruitment-field min-h-28 resize-y"
                      maxLength={5000}
                    />
                  </label>

                  <div
                    className={`rounded-xl border border-dashed border-primary/40 bg-primary/5 p-4 focus-within:ring-2 focus-within:ring-primary ${isInvalid("cv") ? "form-file-invalid" : ""}`}
                  >
                    <label
                      htmlFor="recruitment-cv"
                      className="flex cursor-pointer items-center gap-3 text-sm font-medium text-foreground"
                    >
                      <FileUp className="h-5 w-5 shrink-0 text-primary" />
                      {file ? (
                        <FileNameLabel name={file.name} />
                      ) : (
                        <span>{t.chooseFile}</span>
                      )}
                      <input
                        ref={fileInputRef}
                        id="recruitment-cv"
                        type="file"
                        accept={RECRUITMENT_CV_ACCEPT_ATTRIBUTE}
                        aria-invalid={isInvalid("cv")}
                        aria-describedby="recruitment-cv-hint"
                        disabled={status === "sending"}
                        onChange={event =>
                          chooseCv(event.target.files?.[0] || null)
                        }
                        className="sr-only"
                        required
                      />
                    </label>
                    <p
                      id="recruitment-cv-hint"
                      className="mt-2 text-xs text-muted-foreground"
                    >
                      {file
                        ? `${cvSizeLabel(file.size, lang)} · ${t.cv}`
                        : t.cv}
                    </p>
                  </div>
                  <label
                    className={`form-consent-item flex items-start gap-3 text-sm text-muted-foreground ${isInvalid("gdprConsent") ? "form-consent-item-invalid" : ""}`}
                  >
                    <input
                      id="recruitment-gdpr-consent"
                      type="checkbox"
                      checked={form.gdprConsent}
                      aria-invalid={isInvalid("gdprConsent")}
                      onChange={event =>
                        update("gdprConsent", event.target.checked)
                      }
                      className="form-consent-checkbox mt-1"
                      required
                    />
                    <span>
                      <GdprConsentText
                        text={t.gdpr}
                        policy={t.gdprPolicyLink}
                        newTab={t.newTab}
                      />
                    </span>
                  </label>
                  <label className="form-consent-item flex items-start gap-3 text-sm text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={form.marketingConsent}
                      onChange={event =>
                        update("marketingConsent", event.target.checked)
                      }
                      className="form-consent-checkbox mt-1"
                    />
                    <span>{t.marketing}</span>
                  </label>
                  <div
                    className={
                      isInvalid("turnstile")
                        ? "rounded-xl border border-destructive/50 p-2"
                        : ""
                    }
                  >
                    <TurnstileWidget
                      key={turnstileAttempt}
                      onToken={setTurnstileToken}
                    />
                  </div>
                  <label
                    className="absolute -left-[10000px] h-px w-px overflow-hidden"
                    aria-hidden="true"
                  >
                    <span>Website</span>
                    <input
                      tabIndex={-1}
                      autoComplete="off"
                      value={form.website}
                      onChange={event => update("website", event.target.value)}
                    />
                  </label>
                  {status === "error" && (
                    <p
                      className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
                      role="alert"
                    >
                      {errorMessage}
                    </p>
                  )}
                  <button
                    type="submit"
                    disabled={status === "sending" || !turnstileToken}
                    className="cta-primary w-full justify-center"
                  >
                    {status === "sending" ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        {t.sending}
                      </>
                    ) : (
                      t.submit
                    )}
                  </button>
                </form>
              </>
            )}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
