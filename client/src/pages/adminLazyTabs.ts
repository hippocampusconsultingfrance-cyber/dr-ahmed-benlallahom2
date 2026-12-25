import { lazy } from "react";

// The recruitment tabs are the heaviest of the dashboard. They are loaded when
// first opened, so the dashboard file keeps within its budget (80 KiB gzip,
// PERFORMANCE_BUDGET.md) while the booking and medical tabs stay in it and open
// at once. Each one is then measured as its own on-demand file (30 KiB).
export const RecruitmentTab = lazy(() => import("@/components/RecruitmentTab"));
export const CandidateDocumentsAdminTab = lazy(
  () => import("@/components/CandidateDocumentsAdminTab")
);
export const VivierTab = lazy(() => import("@/components/VivierTab"));
export const MailingTab = lazy(() => import("@/components/MailingTab"));
export const EmployerBriefsTab = lazy(
  () => import("@/components/EmployerBriefsTab")
);
// La prospection : l'onglet (ses sections sont elles-mêmes chargées à la
// demande) et le panneau « À traiter — prospection » de la vue d'ensemble.
export const ProspectionTab = lazy(() => import("@/components/ProspectionTab"));
export const ProspectionAttentionPanel = lazy(
  () => import("@/components/ProspectionAttentionPanel")
);
