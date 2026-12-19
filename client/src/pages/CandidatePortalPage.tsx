import { FormEvent, useEffect, useState } from "react";
import { useLocation } from "wouter";
import {
  Download,
  FileCheck2,
  FileClock,
  FileLock2,
  FileUp,
  LogOut,
  MonitorSmartphone,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { trpc } from "@/lib/trpc";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import PublicContentSkeleton from "@/components/PublicContentSkeleton";
import FileNameLabel from "@/components/FileNameLabel";
import { fileSizeLabel } from "@/lib/fileSizeLabel";
import { useLanguage } from "@/contexts/LanguageContext";
import CandidateLegalFooter from "@/components/CandidateLegalFooter";
import LanguageMenu from "@/components/LanguageMenu";
import {
  CANDIDATE_UPLOADABLE_DOCUMENT_CATEGORIES,
  candidateDocumentAllowsAiAnalysis,
  type CandidateDocumentCategory,
  type CandidateUploadableDocumentCategory,
} from "@shared/candidateDocumentCategories";
import {
  CANDIDATE_DOCUMENT_ACCEPT_ATTRIBUTE,
  CANDIDATE_DOCUMENT_MAX_BYTES,
  isAcceptedCandidateDocumentName,
} from "@shared/candidateDocumentLimits";
import { candidateDocumentRefusalMessage } from "@/lib/candidateDocumentUploadErrors";

// Upload choices exclude the retired criminal-record and vaccination categories (LEGAL-12);
// their labels are kept below so that older documents still display correctly.
const categoryKeys = CANDIDATE_UPLOADABLE_DOCUMENT_CATEGORIES;
type CategoryKey = CandidateDocumentCategory;

export const candidatePortalCopy = {
  fr: {
    locale: "fr-FR",
    portal: "Espace candidat sécurisé",
    logout: "Déconnexion",
    candidate: "Candidat",
    greeting: "Bonjour",
    vaultDescription:
      "Votre coffre vous permet de transmettre des documents administratifs au bon moment, sans envoi par email.",
    verified: "Accès privé vérifié",
    documentsInVault: "document{count} dans le coffre",
    dataProtection: "Protection des données",
    dataProtectionDescription:
      "Seuls vos documents professionnels (diplômes, licences, certificats, attestations) font l’objet d’une synthèse IA pour notre équipe ; les pièces d’identité et justificatifs de domicile sont vérifiés uniquement par une personne. Chaque document reste soumis à une revue humaine.",
    sensitiveNotice:
      "Ne déposez ni extrait de casier judiciaire ni document de santé (vaccination, certificat médical) : ces documents ne sont pas collectés ici.",
    activeSessions: "Sessions actives",
    sessionsDescription: "Révoquez un appareil que vous ne reconnaissez pas.",
    revokeAll: "Révoquer toutes",
    browser: "Navigateur",
    currentSession: "Session actuelle",
    lastActivity: "Dernière activité :",
    revoke: "Révoquer",
    noSessions: "Aucune session active détectée.",
    loadingSessions: "Chargement des sessions actives",
    uploadTitle: "Déposer un document",
    uploadDescription: "PDF, DOCX, JPG ou PNG · 4 Mo maximum",
    kilobytes: "Ko",
    megabytes: "Mo",
    fileTooLarge:
      "Ce fichier dépasse 4 Mo. Réduisez sa taille (scan en 150 à 200 dpi, PDF compressé ou photo moins lourde) puis réessayez.",
    fileTypeRefused:
      "Ce format n’est pas accepté. Envoyez un PDF, un DOCX, un JPG ou un PNG : un ancien document Word (.doc) peut être réenregistré en DOCX ou imprimé en PDF.",
    category: "Catégorie",
    chooseCategory: "Choisir le type de document…",
    categoryRequired: "Choisissez le type de document avant de l’envoyer.",
    aiReadCategories:
      "Lus par l’IA (synthèse pour notre équipe) : {categories}.",
    humanOnlyCategories: "Vérifiés uniquement par une personne : {categories}.",
    specifyDocument: "Précisez le document",
    file: "Fichier",
    upload: "Envoyer de façon sécurisée",
    documents: "Mes documents",
    loadingDocuments: "Chargement sécurisé de vos documents",
    download: "Télécharger",
    noDocuments: "Aucun document n’a encore été déposé.",
    selectDocument: "Sélectionnez un document avant de l’envoyer.",
    turnstile: "Validez la vérification anti-bot avant l’envoi.",
    otherRequired: "Précisez la nature de ce document.",
    uploading: "Envoi sécurisé en cours…",
    uploadSuccess: "Document reçu. Il sera vérifié par notre équipe.",
    uploadError:
      "Le document n’a pas pu être envoyé. Vérifiez le fichier et réessayez.",
    securityCheckRefused:
      "La vérification anti-bot doit être renouvelée. Validez-la de nouveau, puis renvoyez le document.",
    uploadRateLimited:
      "Trop d’envois en peu de temps : votre document n’a pas été envoyé. Réessayez dans une heure.",
    securityCheckUnavailable:
      "La vérification anti-bot est momentanément indisponible : votre document n’a pas été envoyé. Réessayez dans quelques minutes.",
    status: {
      pending: "Reçu · en attente de vérification par notre équipe",
      reviewed: "Vérifié par notre équipe",
      rejected:
        "Non retenu · notre équipe vous contactera si un autre document est nécessaire",
      archived: "Archivé",
    },
    categories: {
      identity_document: "Pièce d’identité",
      medical_license: "Autorisation / licence médicale",
      diploma: "Diplôme",
      certificate: "Certificat professionnel",
      professional_insurance: "Assurance professionnelle",
      vaccination_record: "Justificatif de vaccination",
      criminal_record: "Casier / extrait judiciaire",
      employment_evidence: "Attestation d’emploi",
      proof_of_address: "Justificatif de domicile",
      other: "Autre document",
    },
  },
  en: {
    locale: "en-GB",
    portal: "Secure candidate portal",
    logout: "Sign out",
    candidate: "Candidate",
    greeting: "Hello",
    vaultDescription:
      "Your vault lets you provide administrative documents when needed, without sending them by email.",
    verified: "Verified private access",
    documentsInVault: "document{count} in the vault",
    dataProtection: "Data protection",
    dataProtectionDescription:
      "Only your professional documents (diplomas, licences, certificates, attestations) receive an AI summary for our team; identity documents and proofs of address are checked by a person only. Every document remains subject to human review.",
    sensitiveNotice:
      "Do not upload criminal record extracts or health documents (vaccination, medical certificates): they are not collected here.",
    activeSessions: "Active sessions",
    sessionsDescription: "Revoke a device you do not recognise.",
    revokeAll: "Revoke all",
    browser: "Browser",
    currentSession: "Current session",
    lastActivity: "Last activity:",
    revoke: "Revoke",
    noSessions: "No active session detected.",
    loadingSessions: "Loading active sessions",
    uploadTitle: "Upload a document",
    uploadDescription: "PDF, DOCX, JPG or PNG · 4 MB maximum",
    kilobytes: "KB",
    megabytes: "MB",
    fileTooLarge:
      "This file is larger than 4 MB. Reduce its size (scan at 150–200 dpi, compressed PDF or lighter photo) and try again.",
    fileTypeRefused:
      "This format is not accepted. Send a PDF, DOCX, JPG or PNG file: an older Word document (.doc) can be saved again as DOCX or printed to PDF.",
    category: "Category",
    chooseCategory: "Choose the document type…",
    categoryRequired: "Choose the document type before uploading it.",
    aiReadCategories: "Read by AI (summary for our team): {categories}.",
    humanOnlyCategories: "Checked by a person only: {categories}.",
    specifyDocument: "Specify the document",
    file: "File",
    upload: "Upload securely",
    documents: "My documents",
    loadingDocuments: "Securely loading your documents",
    download: "Download",
    noDocuments: "No document has been uploaded yet.",
    selectDocument: "Select a document before uploading it.",
    turnstile: "Complete the anti-bot verification before uploading.",
    otherRequired: "Specify the type of document.",
    uploading: "Secure upload in progress…",
    uploadSuccess: "Document received. Our team will review it.",
    uploadError:
      "The document could not be uploaded. Check the file and try again.",
    securityCheckRefused:
      "The anti-bot verification must be renewed. Complete it again, then upload the document again.",
    uploadRateLimited:
      "Too many uploads in a short time: your document has not been uploaded. Please try again in an hour.",
    securityCheckUnavailable:
      "The anti-bot verification is temporarily unavailable: your document has not been uploaded. Please try again in a few minutes.",
    status: {
      pending: "Received · awaiting review by our team",
      reviewed: "Verified by our team",
      rejected:
        "Not accepted · our team will contact you if another document is needed",
      archived: "Archived",
    },
    categories: {
      identity_document: "Identity document",
      medical_license: "Medical authorisation / licence",
      diploma: "Diploma",
      certificate: "Professional certificate",
      professional_insurance: "Professional insurance",
      vaccination_record: "Vaccination record",
      criminal_record: "Criminal record / extract",
      employment_evidence: "Employment certificate",
      proof_of_address: "Proof of address",
      other: "Other document",
    },
  },
  de: {
    locale: "de-DE",
    portal: "Sicheres Kandidatenportal",
    logout: "Abmelden",
    candidate: "Kandidat",
    greeting: "Hallo",
    vaultDescription:
      "Ihr Tresor ermöglicht die sichere Übermittlung von Verwaltungsdokumenten ohne E-Mail-Versand.",
    verified: "Privater Zugang bestätigt",
    documentsInVault: "Dokument{count} im Tresor",
    dataProtection: "Datenschutz",
    dataProtectionDescription:
      "Nur Ihre beruflichen Dokumente (Diplome, Zulassungen, Zertifikate, Nachweise) erhalten eine KI-Zusammenfassung für unser Team; Ausweisdokumente und Wohnsitznachweise werden ausschließlich von einer Person geprüft. Jedes Dokument wird menschlich geprüft.",
    sensitiveNotice:
      "Laden Sie weder Führungszeugnisse noch Gesundheitsdokumente (Impfnachweise, ärztliche Atteste) hoch: Sie werden hier nicht erhoben.",
    activeSessions: "Aktive Sitzungen",
    sessionsDescription: "Widerrufen Sie ein Gerät, das Sie nicht erkennen.",
    revokeAll: "Alle widerrufen",
    browser: "Browser",
    currentSession: "Aktuelle Sitzung",
    lastActivity: "Letzte Aktivität:",
    revoke: "Widerrufen",
    noSessions: "Keine aktive Sitzung erkannt.",
    loadingSessions: "Aktive Sitzungen werden geladen",
    uploadTitle: "Dokument hochladen",
    uploadDescription: "PDF, DOCX, JPG oder PNG · maximal 4 MB",
    kilobytes: "KB",
    megabytes: "MB",
    fileTooLarge:
      "Diese Datei ist größer als 4 MB. Verkleinern Sie sie (Scan mit 150–200 dpi, komprimiertes PDF oder kleineres Foto) und versuchen Sie es erneut.",
    fileTypeRefused:
      "Dieses Format wird nicht akzeptiert. Senden Sie eine PDF-, DOCX-, JPG- oder PNG-Datei: Ein älteres Word-Dokument (.doc) können Sie erneut als DOCX speichern oder als PDF drucken.",
    category: "Kategorie",
    chooseCategory: "Dokumentart auswählen…",
    categoryRequired: "Wählen Sie vor dem Hochladen die Dokumentart aus.",
    aiReadCategories:
      "Von der KI gelesen (Zusammenfassung für unser Team): {categories}.",
    humanOnlyCategories: "Nur von einer Person geprüft: {categories}.",
    specifyDocument: "Dokument präzisieren",
    file: "Datei",
    upload: "Sicher hochladen",
    documents: "Meine Dokumente",
    loadingDocuments: "Ihre Dokumente werden sicher geladen",
    download: "Herunterladen",
    noDocuments: "Noch kein Dokument hochgeladen.",
    selectDocument: "Wählen Sie vor dem Hochladen ein Dokument aus.",
    turnstile: "Schließen Sie die Bot-Prüfung vor dem Hochladen ab.",
    otherRequired: "Geben Sie die Art dieses Dokuments an.",
    uploading: "Sicherer Upload läuft…",
    uploadSuccess: "Dokument erhalten. Unser Team wird es prüfen.",
    uploadError:
      "Das Dokument konnte nicht hochgeladen werden. Prüfen Sie die Datei und versuchen Sie es erneut.",
    securityCheckRefused:
      "Die Bot-Prüfung muss erneuert werden. Schließen Sie sie erneut ab und laden Sie das Dokument dann noch einmal hoch.",
    uploadRateLimited:
      "Zu viele Uploads in kurzer Zeit: Ihr Dokument wurde nicht hochgeladen. Bitte versuchen Sie es in einer Stunde erneut.",
    securityCheckUnavailable:
      "Die Bot-Prüfung ist vorübergehend nicht verfügbar: Ihr Dokument wurde nicht hochgeladen. Bitte versuchen Sie es in einigen Minuten erneut.",
    status: {
      pending: "Erhalten · Prüfung durch unser Team ausstehend",
      reviewed: "Von unserem Team geprüft",
      rejected:
        "Nicht angenommen · unser Team meldet sich, falls ein anderes Dokument nötig ist",
      archived: "Archiviert",
    },
    categories: {
      identity_document: "Ausweisdokument",
      medical_license: "Medizinische Zulassung / Lizenz",
      diploma: "Diplom",
      certificate: "Berufszertifikat",
      professional_insurance: "Berufshaftpflicht",
      vaccination_record: "Impfnachweis",
      criminal_record: "Führungszeugnis / Auszug",
      employment_evidence: "Beschäftigungsnachweis",
      proof_of_address: "Wohnsitznachweis",
      other: "Anderes Dokument",
    },
  },
  zh: {
    locale: "zh-CN",
    portal: "安全候选人门户",
    logout: "退出登录",
    candidate: "候选人",
    greeting: "您好",
    vaultDescription:
      "您的文档库可让您在需要时安全提交行政文件，无需通过电子邮件发送。",
    verified: "已验证的私密访问",
    documentsInVault: "文档{count}份，存于文档库",
    dataProtection: "数据保护",
    dataProtectionDescription:
      "只有您的职业文件（学历证书、执照、证书、证明）会生成供团队使用的 AI 摘要；身份证明文件和住址证明仅由人工核验。每份文件仍须经过人工审核。",
    sensitiveNotice:
      "请勿上传无犯罪记录证明或健康文件（疫苗接种、医疗证明）：本门户不收集此类文件。",
    activeSessions: "活跃会话",
    sessionsDescription: "如您不认识某个设备，请将其撤销。",
    revokeAll: "全部撤销",
    browser: "浏览器",
    currentSession: "当前会话",
    lastActivity: "最近活动：",
    revoke: "撤销",
    noSessions: "未检测到活跃会话。",
    loadingSessions: "正在加载活跃会话",
    uploadTitle: "上传文件",
    uploadDescription: "PDF、DOCX、JPG 或 PNG · 最大 4 MB",
    kilobytes: "KB",
    megabytes: "MB",
    fileTooLarge:
      "此文件超过 4 MB。请减小文件大小（以 150–200 dpi 扫描、压缩 PDF 或使用较小的照片）后重试。",
    fileTypeRefused:
      "不接受此格式。请发送 PDF、DOCX、JPG 或 PNG 文件：旧版 Word 文档（.doc）可重新另存为 DOCX 或打印为 PDF。",
    category: "类别",
    chooseCategory: "选择文件类型…",
    categoryRequired: "上传前请选择文件类型。",
    aiReadCategories: "由 AI 读取（为团队生成摘要）：{categories}。",
    humanOnlyCategories: "仅由人工核验：{categories}。",
    specifyDocument: "说明文件",
    file: "文件",
    upload: "安全上传",
    documents: "我的文件",
    loadingDocuments: "正在安全加载您的文件",
    download: "下载",
    noDocuments: "尚未上传文件。",
    selectDocument: "上传前请选择文件。",
    turnstile: "上传前请完成反机器人验证。",
    otherRequired: "请说明此文件的类型。",
    uploading: "正在安全上传…",
    uploadSuccess: "已收到文件，我们的团队将进行审核。",
    uploadError: "无法上传文件。请检查文件后重试。",
    securityCheckRefused:
      "反机器人验证需要重新完成。请重新验证后再次上传文件。",
    uploadRateLimited:
      "短时间内上传次数过多，您的文件尚未上传。请一小时后再试。",
    securityCheckUnavailable:
      "反机器人验证暂时不可用，您的文件尚未上传。请几分钟后重试。",
    status: {
      pending: "已收到 · 等待团队审核",
      reviewed: "已由团队核验",
      rejected: "未被接受 · 如需其他文件，我们的团队会与您联系",
      archived: "已归档",
    },
    categories: {
      identity_document: "身份证明文件",
      medical_license: "医疗执照 / 许可",
      diploma: "学历证书",
      certificate: "专业证书",
      professional_insurance: "职业保险",
      vaccination_record: "疫苗接种证明",
      criminal_record: "无犯罪记录 / 摘录",
      employment_evidence: "任职证明",
      proof_of_address: "住址证明",
      other: "其他文件",
    },
  },
} as const;

type PortalLanguage = keyof typeof candidatePortalCopy;
type PortalCopy = (typeof candidatePortalCopy)[PortalLanguage];

/** Candidate-facing review status: the internal note and the AI output are never shown (CAND-20). */
function statusLabel(status: string, copy: PortalCopy) {
  return status === "reviewed" || status === "rejected" || status === "archived"
    ? copy.status[status]
    : copy.status.pending;
}

/** Redirect to sign-in only once the session check has really finished (CAND-10). */
export function shouldRedirectToCandidateAccess(me: {
  isLoading: boolean;
  isFetching: boolean;
  data: unknown;
}) {
  return !me.isLoading && !me.isFetching && !me.data;
}

/** Why the vault refuses a chosen file before sending it, or null: a legacy .doc (REC-15) or a file over the size limit. */
function candidateFileProblem(
  file: Pick<File, "name" | "size">,
  copy: PortalCopy
): string | null {
  if (!isAcceptedCandidateDocumentName(file.name)) return copy.fileTypeRefused;
  if (file.size > CANDIDATE_DOCUMENT_MAX_BYTES) return copy.fileTooLarge;
  return null;
}

/** First reason that blocks an upload, or null. The type is never preselected: it decides whether the AI reads the file (REC-05). */
export function candidateUploadProblem(
  input: {
    file: Pick<File, "name" | "size"> | null;
    category: CandidateUploadableDocumentCategory | "";
    otherLabel: string;
    turnstileToken: string | null;
  },
  copy: PortalCopy
): string | null {
  if (!input.category) return copy.categoryRequired;
  if (!input.file) return copy.selectDocument;
  const fileProblem = candidateFileProblem(input.file, copy);
  if (fileProblem) return fileProblem;
  if (!input.turnstileToken) return copy.turnstile;
  if (input.category === "other" && !input.otherLabel.trim())
    return copy.otherRequired;
  return null;
}

const UPLOAD_MESSAGE_ID = "candidate-document-upload-message";

/** Id of the field an upload message is about, so the message describes that field and focus goes back to it (REC-05). */
export function candidateUploadProblemField(
  message: string,
  copy: PortalCopy
): string | null {
  if (!message) return null;
  if (message === copy.categoryRequired) return "candidate-document-category";
  if (message === copy.otherRequired) return "candidate-document-other";
  if (
    message === copy.selectDocument ||
    message === copy.fileTooLarge ||
    message === copy.fileTypeRefused
  )
    return "candidate-document-file";
  return null;
}

/** aria-describedby of an upload field: the message first while it is about this field, then the field's own hints. */
export function candidateUploadFieldDescription(
  field: string,
  message: string,
  copy: PortalCopy,
  ...hints: string[]
) {
  return (
    [
      ...(candidateUploadProblemField(message, copy) === field
        ? [UPLOAD_MESSAGE_ID]
        : []),
      ...hints,
    ].join(" ") || undefined
  );
}

/** Message left once the type changes: asking for a type is answered, and asking for the "other" details no longer applies once "other" is left. */
export function candidateUploadMessageAfterCategoryChange(
  message: string,
  category: CandidateUploadableDocumentCategory,
  copy: PortalCopy
) {
  return message === copy.categoryRequired ||
    (message === copy.otherRequired && category !== "other")
    ? ""
    : message;
}

/** Puts focus back on the field the problem is about, after the render that links the message to it. */
export function focusCandidateUploadProblem(problem: string, copy: PortalCopy) {
  const field = candidateUploadProblemField(problem, copy);
  if (field)
    window.requestAnimationFrame(() => document.getElementById(field)?.focus());
}

/** Uploadable categories read by the AI, and those checked by a person only, from the shared list. */
export function candidateDocumentAiNotice(copy: PortalCopy) {
  const labels = (keys: readonly CategoryKey[]) =>
    keys
      .map(key => copy.categories[key])
      .join(copy.locale === "zh-CN" ? "、" : ", ");
  return {
    aiRead: copy.aiReadCategories.replace(
      "{categories}",
      labels(categoryKeys.filter(candidateDocumentAllowsAiAnalysis))
    ),
    humanOnly: copy.humanOnlyCategories.replace(
      "{categories}",
      labels(
        categoryKeys.filter(key => !candidateDocumentAllowsAiAnalysis(key))
      )
    ),
  };
}

export default function CandidatePortalPage() {
  const [, navigate] = useLocation();
  const { language } = useLanguage();
  const copy =
    candidatePortalCopy[
      (language in candidatePortalCopy ? language : "fr") as PortalLanguage
    ];
  const utils = trpc.useUtils();
  const [file, setFile] = useState<File | null>(null);
  const [category, setCategory] = useState<
    CandidateUploadableDocumentCategory | ""
  >("");
  const [otherLabel, setOtherLabel] = useState("");
  const [uploadTurnstileToken, setUploadTurnstileToken] = useState<
    string | null
  >(null);
  const [uploadTurnstileKey, setUploadTurnstileKey] = useState(0);
  const [uploadMessage, setUploadMessage] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const me = trpc.candidatePortal.me.useQuery();
  const documents = trpc.candidatePortal.documents.useQuery(undefined, {
    enabled: Boolean(me.data),
  });
  const sessions = trpc.candidatePortal.sessions.useQuery(undefined, {
    enabled: Boolean(me.data),
  });
  const leavePortal = () => {
    utils.candidatePortal.me.setData(undefined, null);
    void utils.candidatePortal.invalidate();
    navigate("/candidate/access");
  };
  const logout = trpc.candidatePortal.logout.useMutation({
    onSuccess: leavePortal,
  });
  const revokeSession = trpc.candidatePortal.revokeSession.useMutation({
    onSuccess: () => utils.candidatePortal.sessions.invalidate(),
  });
  const revokeAllSessions = trpc.candidatePortal.revokeAllSessions.useMutation({
    onSuccess: leavePortal,
  });
  const isBusy = me.isLoading || documents.isLoading;
  useEffect(() => {
    if (
      shouldRedirectToCandidateAccess({
        isLoading: me.isLoading,
        isFetching: me.isFetching,
        data: me.data,
      })
    )
      navigate("/candidate/access");
  }, [me.data, me.isLoading, me.isFetching, navigate]);
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // REC-6: one upload at a time. A second one would send the same anti-bot token, which Cloudflare accepts only once.
    if (isUploading) return;
    const problem = candidateUploadProblem(
      { file, category, otherLabel, turnstileToken: uploadTurnstileToken },
      copy
    );
    if (problem) {
      setUploadMessage(problem);
      focusCandidateUploadProblem(problem, copy);
      return;
    }
    if (!file || !category || !uploadTurnstileToken) return;
    setIsUploading(true);
    setUploadMessage(copy.uploading);
    const body = new FormData();
    body.set("document", file);
    body.set("category", category);
    body.set("turnstileToken", uploadTurnstileToken);
    if (category === "other") body.set("categoryOtherLabel", otherLabel.trim());
    try {
      const response = await fetch("/api/candidate/documents", {
        method: "POST",
        body,
        credentials: "include",
      });
      if (!response.ok) {
        const failure = (await response.json().catch(() => null)) as {
          error?: string;
          code?: string;
        } | null;
        if (
          response.status === 413 ||
          failure?.code === "candidate_document_too_large"
        ) {
          setUploadMessage(copy.fileTooLarge);
          return;
        }
        // REC-6: a new challenge helps only when the token was refused; the
        // hour's limit and a check Cloudflare could not judge say when to retry.
        const securityMessage =
          failure?.code === "candidate_document_security_check_required"
            ? copy.securityCheckRefused
            : failure?.code === "candidate_document_rate_limited"
              ? copy.uploadRateLimited
              : failure?.code ===
                  "candidate_document_security_check_unavailable"
                ? copy.securityCheckUnavailable
                : null;
        if (securityMessage) {
          setUploadMessage(securityMessage);
          return;
        }
        setUploadMessage(
          candidateDocumentRefusalMessage(failure, language) ??
            (language === "fr" && failure?.error
              ? failure.error
              : copy.uploadError)
        );
        return;
      }
      setFile(null);
      setCategory("");
      setOtherLabel("");
      setUploadTurnstileToken(null);
      setUploadMessage(copy.uploadSuccess);
      const input = document.getElementById(
        "candidate-document-file"
      ) as HTMLInputElement | null;
      if (input) input.value = "";
      await utils.candidatePortal.documents.invalidate();
    } catch (error) {
      console.error("Candidate document upload error:", error);
      setUploadMessage(copy.uploadError);
    } finally {
      // Used or refused, the token is spent: a new challenge gives the next upload its own.
      setIsUploading(false);
      setUploadTurnstileToken(null);
      setUploadTurnstileKey(key => key + 1);
    }
  }
  const aiNotice = candidateDocumentAiNotice(copy);
  const invalidField = candidateUploadProblemField(uploadMessage, copy);
  const describedBy = (field: string, ...hints: string[]) =>
    candidateUploadFieldDescription(field, uploadMessage, copy, ...hints);
  const firstName = me.data?.firstName || copy.candidate;
  const documentCount = documents.data?.length ?? 0;
  const documentCountLabel = copy.documentsInVault.replace(
    "{count}",
    documentCount > 1 && copy.locale !== "zh-CN" ? "s" : ""
  );
  const vaultLoadError =
    {
      fr: "Le coffre ne peut pas être chargé pour le moment. Réessayez dans quelques instants.",
      en: "The vault cannot be loaded at the moment. Please try again shortly.",
      de: "Der Tresor kann derzeit nicht geladen werden. Bitte versuchen Sie es in Kürze erneut.",
      zh: "目前无法加载文档库，请稍后重试。",
    }[language] ??
    "The vault cannot be loaded at the moment. Please try again shortly.";
  // Fond toujours sombre, comme la page d'accès : les champs et leurs textes reprennent les jetons sombres en thème clair (A11Y-02, A11Y-22).
  if (documents.isError)
    return (
      <main className="theme-dark-island dark relative grid min-h-screen place-items-center bg-[#030a12] p-6 text-slate-100">
        <LanguageMenu
          tone="candidate"
          className="absolute right-4 top-4 sm:right-6 sm:top-6"
        />
        <section
          className="w-full max-w-lg rounded-3xl border border-destructive/35 bg-slate-950/80 p-8 text-center shadow-2xl"
          role="alert"
        >
          <FileLock2
            className="mx-auto h-10 w-10 text-destructive"
            aria-hidden="true"
          />
          <h1 className="mt-5 text-2xl font-semibold">{copy.documents}</h1>
          <p className="mt-3 text-slate-300">{vaultLoadError}</p>
          <Button className="mt-6" onClick={() => void documents.refetch()}>
            {language === "fr"
              ? "Réessayer"
              : language === "de"
                ? "Erneut versuchen"
                : language === "zh"
                  ? "重试"
                  : "Try again"}
          </Button>
        </section>
      </main>
    );
  return (
    <main className="theme-dark-island dark min-h-screen bg-[#030a12] text-slate-100">
      <header className="border-b border-cyan-950/70 bg-slate-950/75 px-4 py-4 backdrop-blur sm:px-8">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-cyan-400/10 text-cyan-300">
              <FileLock2 size={20} />
            </span>
            <div className="min-w-0">
              <p className="truncate text-xs font-bold uppercase tracking-[0.19em] text-cyan-300">
                Hippocampus Consulting
              </p>
              <p className="truncate font-semibold text-white">{copy.portal}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <LanguageMenu tone="candidate" />
            {/* Sur téléphone, l’icône seule laisse la place au menu de langue ; le libellé reste lu par les lecteurs d’écran. */}
            <Button
              variant="ghost"
              className="text-slate-300 hover:text-white"
              onClick={() => logout.mutate()}
              disabled={logout.isPending}
            >
              <LogOut />
              <span className="sr-only sm:not-sr-only">{copy.logout}</span>
            </Button>
          </div>
        </div>
      </header>
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-8 sm:py-12">
        {/* Un h1 « Bonjour … » puis un h2 par carte, dans les CardTitle (A11Y-15). */}
        <div className="grid gap-5 md:grid-cols-3">
          <Card className="border-cyan-950/70 bg-slate-950/60 text-white md:col-span-2">
            <CardHeader>
              <CardTitle className="text-3xl wrap-anywhere">
                <h1>
                  {copy.greeting} {firstName}
                </h1>
              </CardTitle>
              <CardDescription className="text-slate-400">
                {copy.vaultDescription}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-5 text-sm">
              <span className="flex items-center gap-2 text-cyan-200">
                <ShieldCheck size={18} />
                {copy.verified}
              </span>
              <span className="flex items-center gap-2 text-cyan-200">
                <FileCheck2 size={18} />
                {documentCount} {documentCountLabel}
              </span>
            </CardContent>
          </Card>
          <Card className="border-amber-900/50 bg-amber-950/20 text-amber-50">
            <CardHeader>
              <CardTitle className="text-base">
                <h2>{copy.dataProtection}</h2>
              </CardTitle>
              <CardDescription className="leading-6 text-amber-100/75">
                {copy.dataProtectionDescription}
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
        <Card className="mt-5 border-slate-800 bg-slate-950/60 text-white">
          <CardHeader className="flex-row items-start justify-between gap-4">
            <div>
              <CardTitle className="text-lg">
                <h2 className="flex items-center gap-2">
                  <MonitorSmartphone size={19} aria-hidden="true" />
                  {copy.activeSessions}
                </h2>
              </CardTitle>
              <CardDescription className="mt-1 text-slate-400">
                {copy.sessionsDescription}
              </CardDescription>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => revokeAllSessions.mutate()}
              disabled={revokeAllSessions.isPending}
            >
              {copy.revokeAll}
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {sessions.isLoading && (
              <PublicContentSkeleton cards={1} label={copy.loadingSessions} />
            )}
            {!sessions.isLoading &&
              sessions.data?.map(session => (
                <div
                  key={session.id}
                  className="flex flex-col gap-3 rounded-lg border border-slate-800 p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 wrap-anywhere">
                    <p className="text-sm font-medium text-slate-100">
                      {session.deviceLabel || copy.browser}
                      {session.current ? ` · ${copy.currentSession}` : ""}
                    </p>
                    <p className="text-xs text-slate-400">
                      {copy.lastActivity}{" "}
                      {new Date(session.lastSeenAt).toLocaleString(copy.locale)}
                    </p>
                  </div>
                  {!session.current && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => revokeSession.mutate({ id: session.id })}
                      disabled={revokeSession.isPending}
                    >
                      {copy.revoke}
                    </Button>
                  )}
                </div>
              ))}
            {!sessions.isLoading && !sessions.data?.length && (
              <p className="text-sm text-slate-400">{copy.noSessions}</p>
            )}
          </CardContent>
        </Card>
        <div className="mt-8 grid gap-8 lg:grid-cols-[0.85fr_1.15fr]">
          <Card className="h-fit border-cyan-950/70 bg-slate-950/60 text-white">
            <CardHeader>
              <CardTitle>
                <h2>{copy.uploadTitle}</h2>
              </CardTitle>
              <CardDescription
                id="candidate-document-limit"
                className="text-slate-400"
              >
                {copy.uploadDescription}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={upload} className="space-y-5">
                <div className="space-y-2">
                  <Label htmlFor="candidate-document-category">
                    {copy.category}
                  </Label>
                  <Select
                    value={category}
                    onValueChange={value => {
                      const next = value as CandidateUploadableDocumentCategory;
                      setCategory(next);
                      setUploadMessage(
                        candidateUploadMessageAfterCategoryChange(
                          uploadMessage,
                          next,
                          copy
                        )
                      );
                    }}
                  >
                    <SelectTrigger
                      id="candidate-document-category"
                      aria-required="true"
                      aria-describedby={describedBy(
                        "candidate-document-category",
                        "candidate-document-ai-note"
                      )}
                      aria-invalid={
                        invalidField === "candidate-document-category"
                      }
                    >
                      <SelectValue placeholder={copy.chooseCategory} />
                    </SelectTrigger>
                    <SelectContent>
                      {categoryKeys.map(value => (
                        <SelectItem key={value} value={value}>
                          {copy.categories[value]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p
                    id="candidate-document-ai-note"
                    className="text-xs leading-5 text-slate-400"
                  >
                    {aiNotice.aiRead} {aiNotice.humanOnly}
                  </p>
                  <p className="text-xs leading-5 text-amber-200/90">
                    {copy.sensitiveNotice}
                  </p>
                </div>
                {category === "other" && (
                  <div className="space-y-2">
                    <Label htmlFor="candidate-document-other">
                      {copy.specifyDocument}
                    </Label>
                    <Input
                      id="candidate-document-other"
                      value={otherLabel}
                      onChange={event => {
                        setOtherLabel(event.target.value);
                        if (uploadMessage === copy.otherRequired)
                          setUploadMessage("");
                      }}
                      maxLength={160}
                      aria-describedby={describedBy("candidate-document-other")}
                      aria-invalid={invalidField === "candidate-document-other"}
                    />
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="candidate-document-file">{copy.file}</Label>
                  <Input
                    id="candidate-document-file"
                    type="file"
                    accept={CANDIDATE_DOCUMENT_ACCEPT_ATTRIBUTE}
                    aria-describedby={describedBy(
                      "candidate-document-file",
                      "candidate-document-limit"
                    )}
                    aria-invalid={invalidField === "candidate-document-file"}
                    onChange={event => {
                      const selected = event.target.files?.[0] ?? null;
                      const fileProblem =
                        selected && candidateFileProblem(selected, copy);
                      if (fileProblem) {
                        setFile(null);
                        event.target.value = "";
                        setUploadMessage(fileProblem);
                        return;
                      }
                      setFile(selected);
                      setUploadMessage("");
                    }}
                  />
                </div>
                <TurnstileWidget
                  key={uploadTurnstileKey}
                  onToken={setUploadTurnstileToken}
                />
                {/* Present from the first render (empty until needed) so that screen readers announce each new message (REC-05). */}
                <p
                  id={UPLOAD_MESSAGE_ID}
                  role="status"
                  className={
                    uploadMessage
                      ? "rounded-lg border border-cyan-900/60 bg-cyan-950/30 p-3 text-sm text-cyan-100"
                      : "sr-only"
                  }
                >
                  {uploadMessage}
                </p>
                <Button
                  type="submit"
                  className="w-full bg-cyan-500 text-slate-950 hover:bg-cyan-400"
                  disabled={!me.data || !uploadTurnstileToken || isUploading}
                >
                  <FileUp />
                  {copy.upload}
                </Button>
              </form>
            </CardContent>
          </Card>
          <section className="min-w-0">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-xl font-semibold text-white">
                {copy.documents}
              </h2>
            </div>
            <div className="space-y-4">
              {isBusy ? (
                <PublicContentSkeleton
                  cards={2}
                  columns={2}
                  label={copy.loadingDocuments}
                />
              ) : (
                documents.data?.map(document => (
                  <Card
                    key={document.id}
                    className="border-slate-800 bg-slate-950/60 text-white"
                  >
                    <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 sm:flex-1">
                        <p className="font-medium text-white wrap-anywhere">
                          {copy.categories[document.category as CategoryKey] ||
                            document.category}
                          {document.categoryOtherLabel
                            ? ` · ${document.categoryOtherLabel}`
                            : ""}
                        </p>
                        <p className="mt-1 text-sm text-slate-400">
                          <FileNameLabel
                            name={document.originalName}
                            suffix={` · ${fileSizeLabel(document.sizeBytes, copy.locale, copy)}`}
                          />
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2 text-xs">
                          <span className="rounded-full border border-cyan-800/60 bg-cyan-950/30 px-2.5 py-1 text-cyan-200">
                            {statusLabel(document.status, copy)}
                          </span>
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        onClick={() =>
                          window.open(
                            `/api/candidate/documents/${document.id}/download`,
                            "_blank",
                            "noopener,noreferrer"
                          )
                        }
                      >
                        <Download />
                        {copy.download}
                      </Button>
                    </CardContent>
                  </Card>
                ))
              )}
              {!isBusy && !documents.data?.length && (
                <Card className="border-dashed border-slate-800 bg-transparent">
                  <CardContent className="p-8 text-center text-slate-400">
                    <FileClock className="mx-auto mb-3 text-slate-600" />
                    {copy.noDocuments}
                  </CardContent>
                </Card>
              )}
            </div>
          </section>
        </div>
        <CandidateLegalFooter />
      </div>
    </main>
  );
}
