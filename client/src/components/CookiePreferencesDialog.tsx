import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { COOKIE_POLICY_HREF, type CookieCopy } from "./CookieConsent";

/**
 * Fenêtre des préférences cookies, chargée à la demande par CookieConsent (React.lazy) : la pile
 * Radix Dialog reste hors du fichier d'entrée public (PERFORMANCE_BUDGET.md, 29 décembre 2026).
 * Le choix, le brouillon de la case « Mesure d’audience » et le retour du focus restent dans
 * CookieConsent, qui monte le bandeau et répond à « Gérer les cookies ».
 */
export default function CookiePreferencesDialog({
  open,
  copy,
  draftPerformance,
  onDraftPerformanceChange,
  onOpenChange,
  onClose,
  onSave,
  onCloseAutoFocus,
}: {
  open: boolean;
  copy: CookieCopy;
  draftPerformance: boolean;
  onDraftPerformanceChange: (performance: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onClose: () => void;
  onSave: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    // Fenêtre modale Radix : focus initial dans la fenêtre, tabulation piégée, Échap pour fermer (PUB-A11Y-04).
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl p-6 sm:max-w-lg"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <DialogTitle className="text-lg font-semibold text-foreground">
              {copy.settings}
            </DialogTitle>
            <DialogDescription className="mt-2 text-sm leading-6 text-muted-foreground">
              {copy.settingsDescription}
            </DialogDescription>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label={copy.close}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="mt-2 space-y-4">
          <label className="flex items-start gap-3 rounded-xl border border-border p-4">
            <input
              type="checkbox"
              checked
              disabled
              className="mt-1 h-4 w-4 accent-primary"
            />
            <span>
              <span className="font-medium text-foreground">
                {copy.essential}
              </span>
              <span className="mt-1 block text-sm text-muted-foreground">
                {copy.essentialDescription}
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-4">
            <input
              type="checkbox"
              checked={draftPerformance}
              onChange={event => onDraftPerformanceChange(event.target.checked)}
              className="mt-1 h-4 w-4 accent-primary"
            />
            <span>
              <span className="font-medium text-foreground">
                {copy.performance}
              </span>
              <span className="mt-1 block text-sm text-muted-foreground">
                {copy.performanceDescription}
              </span>
            </span>
          </label>
          <div
            className="rounded-xl border border-dashed border-border p-4"
            data-testid="cookie-functional-storage"
          >
            <p className="font-medium text-foreground">{copy.functional}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {copy.functionalDescription}
            </p>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <a
            href={COOKIE_POLICY_HREF}
            className="text-sm font-medium text-primary underline underline-offset-2 hover:no-underline"
          >
            {copy.learnMore}
          </a>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              {copy.close}
            </Button>
            <Button onClick={onSave}>{copy.save}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
