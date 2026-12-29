import { X } from "lucide-react";
import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/contexts/LanguageContext";
import { loadWithoutReload } from "@/lib/chunkLoadRecovery";
import { whenFirstPageShown } from "@/lib/firstPageShown";
import { isPrivateAreaPath } from "@/lib/privateAreaRoutes";
import {
  readStoredPreference,
  removeStoredPreference,
  writeStoredPreference,
} from "@/lib/browserStorage";
import {
  COOKIE_CONSENT_STORAGE_KEY,
  createCookieConsent,
  readValidCookieConsent,
  type CookieConsentValue,
} from "./cookieConsentState";
import { COOKIE_CONSENT_CHANGE_EVENT } from "./analyticsConsentLogic";

export const COOKIE_BANNER_OPEN_ATTRIBUTE = "data-cookie-banner-open";
export const COOKIE_BANNER_HEIGHT_PROPERTY = "--cookie-banner-height";

type CookieBannerRoot = Pick<HTMLElement, "setAttribute" | "removeAttribute">;

export function syncCookieBannerOpenAttribute(
  root: CookieBannerRoot,
  isOpen: boolean
) {
  if (isOpen) {
    root.setAttribute(COOKIE_BANNER_OPEN_ATTRIBUTE, "true");
    return;
  }
  root.removeAttribute(COOKIE_BANNER_OPEN_ATTRIBUTE);
}

type CookieBannerHeightRoot = {
  style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty">;
};

/**
 * Tient à jour sur la racine la hauteur réelle du bandeau ouvert, que la page laisse libre en bas
 * (index.css) ; renvoie la fonction qui arrête le suivi et retire la valeur.
 */
export function trackCookieBannerHeight(
  root: CookieBannerHeightRoot,
  banner: HTMLElement,
  Observer: typeof ResizeObserver | undefined = globalThis.ResizeObserver
) {
  const syncHeight = () =>
    root.style.setProperty(
      COOKIE_BANNER_HEIGHT_PROPERTY,
      `${banner.offsetHeight}px`
    );
  syncHeight();
  const observer = Observer ? new Observer(syncHeight) : null;
  observer?.observe(banner);
  return () => {
    observer?.disconnect();
    root.style.removeProperty(COOKIE_BANNER_HEIGHT_PROPERTY);
  };
}

/** Ancre de la section cookies de la politique de confidentialité (LegalPage, 4 langues). */
export const COOKIE_POLICY_HREF = "/legal?tab=privacy#cookies";

/** Évènement qui ouvre la fenêtre des préférences, envoyé par « Gérer les cookies » (ManageCookiesButton, PUB-12). */
export const OPEN_COOKIE_PREFERENCES_EVENT = "open-cookie-preferences";

/** Ouvre la fenêtre des préférences cookies depuis n'importe quelle page publique ; le focus revient à `trigger` à la fermeture. */
export function openCookiePreferences(trigger: HTMLElement | null) {
  window.dispatchEvent(
    new CustomEvent<HTMLElement | null>(OPEN_COOKIE_PREFERENCES_EVENT, {
      detail: trigger,
    })
  );
}

// Seule la mesure d'audience est soumise à consentement : la langue, le thème et la lisibilité
// sont un stockage fonctionnel exempté, décrit comme tel au lieu d'une case sans effet (PUB-COOKIE-04).
export const cookieCopy = {
  fr: {
    title: "Gestion des cookies",
    description:
      "Avec votre accord, nous mesurons l’audience du site afin de l’améliorer. Vous pouvez accepter, refuser ou personnaliser ce choix, puis le modifier à tout moment.",
    learnMore: "En savoir plus",
    essential: "Essentiels uniquement",
    customize: "Personnaliser",
    acceptAll: "Accepter tous les cookies",
    settings: "Préférences cookies",
    manage: "Gérer les cookies",
    settingsDescription:
      "Vous pouvez modifier votre choix à tout moment avec « Gérer les cookies », en bas de page.",
    essentialDescription:
      "Toujours actifs : sécurité, anti-robot des formulaires et mémorisation de votre choix.",
    performance: "Mesure d’audience",
    performanceDescription:
      "Statistiques de fréquentation anonymisées pour améliorer le site. Désactivée par défaut.",
    functional: "Préférences d’affichage",
    functionalDescription:
      "La langue, le thème et la lisibilité que vous choisissez sont enregistrés sur votre appareil pour fournir le service demandé. Ce stockage fonctionnel est exempté de consentement et ne sert à aucun suivi.",
    save: "Enregistrer mes préférences",
    preferencesUnavailable:
      "Le détail des préférences n’a pas pu être chargé. Vous pouvez faire votre choix ici, ou recharger la page pour réessayer.",
    close: "Fermer",
  },
  en: {
    title: "Cookie settings",
    description:
      "With your consent, we measure site traffic to improve the site. You can accept, refuse or customise this choice and change it at any time.",
    learnMore: "Learn more",
    essential: "Essential only",
    customize: "Customise",
    acceptAll: "Accept all cookies",
    settings: "Cookie preferences",
    manage: "Manage cookies",
    settingsDescription:
      "You can change your choice at any time with “Manage cookies” at the bottom of the page.",
    essentialDescription:
      "Always on: security, form bot protection and remembering your choice.",
    performance: "Audience measurement",
    performanceDescription:
      "Anonymised traffic statistics used to improve the site. Off by default.",
    functional: "Display preferences",
    functionalDescription:
      "The language, theme and readability you choose are stored on your device to provide the service you asked for. This functional storage is exempt from consent and is never used for tracking.",
    save: "Save my preferences",
    preferencesUnavailable:
      "The detailed preferences could not be loaded. You can make your choice here, or reload the page to try again.",
    close: "Close",
  },
  de: {
    title: "Cookie-Einstellungen",
    description:
      "Mit Ihrer Zustimmung messen wir die Nutzung der Website, um sie zu verbessern. Sie können zustimmen, ablehnen oder die Auswahl anpassen und jederzeit ändern.",
    learnMore: "Mehr erfahren",
    essential: "Nur essenzielle",
    customize: "Anpassen",
    acceptAll: "Alle Cookies akzeptieren",
    settings: "Cookie-Präferenzen",
    manage: "Cookies verwalten",
    settingsDescription:
      "Sie können Ihre Auswahl jederzeit über „Cookies verwalten“ unten auf der Seite ändern.",
    essentialDescription:
      "Immer aktiv: Sicherheit, Bot-Schutz der Formulare und Speicherung Ihrer Auswahl.",
    performance: "Reichweitenmessung",
    performanceDescription:
      "Anonymisierte Besuchsstatistiken zur Verbesserung der Website. Standardmäßig deaktiviert.",
    functional: "Anzeigeeinstellungen",
    functionalDescription:
      "Die von Ihnen gewählte Sprache, das Design und die Lesbarkeit werden auf Ihrem Gerät gespeichert, um den gewünschten Dienst zu erbringen. Diese funktionale Speicherung ist einwilligungsfrei und dient keinem Tracking.",
    save: "Einstellungen speichern",
    preferencesUnavailable:
      "Die detaillierten Einstellungen konnten nicht geladen werden. Sie können Ihre Auswahl hier treffen oder die Seite neu laden, um es erneut zu versuchen.",
    close: "Schließen",
  },
  zh: {
    title: "Cookie 设置",
    description:
      "经您同意，我们会统计网站访问量以改进网站。您可以接受、拒绝或自定义此选择，并可随时更改。",
    learnMore: "了解更多",
    essential: "仅必要 Cookie",
    customize: "自定义",
    acceptAll: "接受所有 Cookie",
    settings: "Cookie 偏好设置",
    manage: "管理 Cookie",
    settingsDescription: "您可随时通过页面底部的“管理 Cookie”更改选择。",
    essentialDescription: "始终启用：安全、表单防机器人保护以及记住您的选择。",
    performance: "访问量统计",
    performanceDescription: "用于改进网站的匿名访问统计，默认关闭。",
    functional: "显示偏好",
    functionalDescription:
      "您选择的语言、主题和可读性设置保存在您的设备上，用于提供您所请求的服务。此类功能性存储无需同意，且不用于任何跟踪。",
    save: "保存我的偏好",
    preferencesUnavailable:
      "无法加载详细的偏好设置。您可以在此做出选择，或重新加载页面后重试。",
    close: "关闭",
  },
} as const;

/** Textes du bandeau et des préférences dans une langue du site. */
export type CookieCopy = (typeof cookieCopy)[keyof typeof cookieCopy];

let preferencesDialogModule: Promise<
  typeof import("./CookiePreferencesDialog")
> | null = null;

/**
 * Fenêtre des préférences, chargée à la demande pour garder la pile Radix Dialog hors du fichier
 * d'entrée public (PERFORMANCE_BUDGET.md, 29 décembre 2026). Un seul téléchargement, partagé par le
 * préchargement et React.lazy ; un échec (réseau coupé, fichier d'un déploiement précédent) est
 * oublié, pour que la demande suivante réessaie. Il ne recharge jamais la page, qu'il vienne d'un
 * préchargement ou de l'ouverture, au clavier comme à la souris (loadWithoutReload,
 * lib/chunkLoadRecovery.ts, qui recharge toujours la page pour tout autre fichier introuvable) :
 * à l'ouverture, CookiePreferencesUnavailable remplace la fenêtre.
 */
export function loadCookiePreferencesDialog() {
  preferencesDialogModule ??= loadWithoutReload(
    () => import("./CookiePreferencesDialog")
  ).catch((error: unknown) => {
    preferencesDialogModule = null;
    throw error;
  });
  return preferencesDialogModule;
}

/**
 * Précharge la fenêtre quand le bandeau est affiché (une fois la page à l'écran, voir
 * prefetchUnderBanner), ou au survol et au focus de « Gérer les cookies », pour que le premier clic
 * ne l'attende pas. Un échec ici reste silencieux : la fenêtre redemande le fichier à son ouverture,
 * le bandeau reste utilisable, et la page n'est pas rechargée pour un simple survol.
 */
export function prefetchCookiePreferences() {
  if (preferencesDialogModule) return;
  loadCookiePreferencesDialog().catch(() => undefined);
}

/** Délai sans requestIdleCallback (Safari), et attente au plus avec lui, une fois la page affichée. */
const IDLE_FALLBACK_MS = 300;
const IDLE_TIMEOUT_MS = 2_000;

/**
 * Préchargement sous le bandeau : une fois la première page à l'écran (son fichier arrivé,
 * lib/firstPageShown.ts) et le navigateur au repos (requestIdleCallback, ou un court délai sans
 * lui), pour ne pas disputer le réseau à la page ouverte. Renvoie de quoi l'annuler.
 */
function prefetchUnderBanner() {
  let cancelIdle = () => {};
  const cancelWait = whenFirstPageShown(() => {
    if ("requestIdleCallback" in window) {
      const handle = window.requestIdleCallback(prefetchCookiePreferences, {
        timeout: IDLE_TIMEOUT_MS,
      });
      cancelIdle = () => window.cancelIdleCallback(handle);
    } else {
      const handle = setTimeout(prefetchCookiePreferences, IDLE_FALLBACK_MS);
      cancelIdle = () => clearTimeout(handle);
    }
  });
  return () => {
    cancelWait();
    cancelIdle();
  };
}

/** Ouverte par React.lazy, qui partage le téléchargement d'un préchargement en cours ou abouti, ou le relance après un échec. */
const CookiePreferencesDialog = lazy(loadCookiePreferencesDialog);

/** Fenêtre introuvable (chargement en échec) : CookieConsent affiche à sa place CookiePreferencesUnavailable, sans recharger la page. */
class CookiePreferencesBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * À la place de la fenêtre des préférences quand elle n'a pas pu être chargée : le choix reste
 * possible (essentiels ou tout accepter, comme sur le bandeau). Fenêtre modale sans Radix, dont
 * c'est justement le chargement qui a échoué : le focus y est placé à l'ouverture, Tab et Maj+Tab
 * bouclent entre son premier et son dernier bouton, Échap la ferme où que soit le focus, comme
 * « Fermer », et le focus revient au bouton qui l'a ouverte.
 */
function CookiePreferencesUnavailable({
  copy,
  onClose,
  onEssential,
  onAcceptAll,
  returnFocusTo,
}: {
  copy: CookieCopy;
  onClose: () => void;
  onEssential: () => void;
  onAcceptAll: () => void;
  returnFocusTo: RefObject<HTMLElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Le bouton qui a ouvert le panneau, retenu à l'ouverture, retrouve le focus à la fermeture.
    const trigger = returnFocusTo.current;
    panelRef.current?.focus();
    return () => {
      if (trigger?.isConnected) trigger.focus();
    };
  }, [returnFocusTo]);
  useEffect(() => {
    // Sur le document, tant que le panneau est affiché : Échap le ferme même quand le focus en est
    // sorti (clic à côté), et Tab y ramène le focus, comme le piège de focus de la fenêtre Radix.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      const panel = panelRef.current;
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey)
        return;
      const buttons = panel?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)"
      );
      if (!panel || !buttons?.length) return;
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const active = document.activeElement;
      const onButton = active !== panel && panel.contains(active);
      if (!onButton || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);
  return (
    <div
      ref={panelRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="cookie-preferences-unavailable-title"
      aria-describedby="cookie-preferences-unavailable-description"
      tabIndex={-1}
      className="fixed left-1/2 top-1/2 z-50 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-background p-6 shadow-2xl focus-visible:outline-none sm:max-w-lg"
    >
      <h2
        id="cookie-preferences-unavailable-title"
        className="text-lg font-semibold text-foreground"
      >
        {copy.settings}
      </h2>
      <p
        id="cookie-preferences-unavailable-description"
        className="mt-2 text-sm leading-6 text-muted-foreground"
      >
        {copy.preferencesUnavailable}
      </p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onClose}>
          {copy.close}
        </Button>
        <Button variant="outline" onClick={onEssential}>
          {copy.essential}
        </Button>
        <Button onClick={onAcceptAll}>{copy.acceptAll}</Button>
      </div>
    </div>
  );
}

/**
 * « Gérer les cookies », en bas de chaque page publique : dans le pied de page, et sous le contenu des
 * pages qui n'en ont pas (404, désinscription du recrutement, maintenance et erreur), à la place de la
 * pastille flottante qui couvrait le bas des pages sur téléphone (PUB-12). Aucun dans les espaces privés
 * (une 404 sous /admin ou /candidate), où ni le bandeau ni la mesure d'audience ne sont montés (ADM-16) :
 * le bouton n'y ouvrirait rien.
 */
export function ManageCookiesButton({ className }: { className?: string }) {
  const { language } = useLanguage();
  const [location] = useLocation();
  const copy = cookieCopy[language as keyof typeof cookieCopy] || cookieCopy.fr;
  if (isPrivateAreaPath(location)) return null;
  return (
    <button
      type="button"
      onClick={event => openCookiePreferences(event.currentTarget)}
      onPointerEnter={prefetchCookiePreferences}
      onFocus={prefetchCookiePreferences}
      className={className}
    >
      {copy.manage}
    </button>
  );
}

export default function CookieConsent() {
  const { language } = useLanguage();
  const copy = cookieCopy[language as keyof typeof cookieCopy] || cookieCopy.fr;
  const [showBanner, setShowBanner] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  // La fenêtre des préférences n'est montée (donc téléchargée, si le préchargement ne l'a pas fait)
  // qu'à sa première ouverture ; elle reste montée ensuite pour se refermer comme une fenêtre Radix.
  const [preferencesRequested, setPreferencesRequested] = useState(false);
  const [cookieConsent, setCookieConsent] = useState<CookieConsentValue | null>(
    null
  );
  const [draftPerformance, setDraftPerformance] = useState(false);
  const preferencesTriggerRef = useRef<HTMLElement | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Choix absent, illisible, non daté ou expiré (6 mois si refus, 13 mois si accord) : on redemande.
    // Stockage refusé par le navigateur : aucun choix lu, le bandeau s'affiche, et le choix fait vaut pour la visite.
    const consent = readValidCookieConsent(
      readStoredPreference(COOKIE_CONSENT_STORAGE_KEY)
    );
    if (!consent) {
      removeStoredPreference(COOKIE_CONSENT_STORAGE_KEY);
      setShowBanner(true);
      return;
    }
    setCookieConsent(consent);
    setDraftPerformance(consent.performance);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    syncCookieBannerOpenAttribute(root, showBanner);
    return () => root.removeAttribute(COOKIE_BANNER_OPEN_ATTRIBUTE);
  }, [showBanner]);

  useEffect(() => {
    if (!showBanner || !bannerRef.current) return;
    return trackCookieBannerHeight(document.documentElement, bannerRef.current);
  }, [showBanner]);

  // Bandeau affiché : « Personnaliser » peut ouvrir la fenêtre à tout moment. Préchargée une fois la
  // page à l'écran, sans retarder celle-ci ; un clic plus tôt la charge aussitôt.
  useEffect(() => {
    if (showBanner) return prefetchUnderBanner();
  }, [showBanner]);

  const saveConsent = (performance: boolean) => {
    const withdrawn = cookieConsent?.performance === true && !performance;
    const consent = createCookieConsent(performance);
    setCookieConsent(consent);
    setDraftPerformance(performance);
    writeStoredPreference(COOKIE_CONSENT_STORAGE_KEY, JSON.stringify(consent));
    window.dispatchEvent(new Event(COOKIE_CONSENT_CHANGE_EVENT));
    setShowBanner(false);
    setShowPreferences(false);
    // Un script de mesure déjà exécuté continuerait de suivre la navigation : rechargement au retrait.
    if (withdrawn) window.location.reload();
  };

  const handleAcceptAll = () => saveConsent(true);

  const handleAcceptEssential = () => saveConsent(false);

  const openPreferences = (trigger: HTMLElement | null) => {
    preferencesTriggerRef.current = trigger;
    setDraftPerformance(cookieConsent?.performance ?? false);
    setPreferencesRequested(true);
    setShowPreferences(true);
  };

  const handleCustomize = (event?: MouseEvent<HTMLElement>) =>
    openPreferences(
      event?.currentTarget ?? (document.activeElement as HTMLElement | null)
    );

  // « Gérer les cookies » (ManageCookiesButton) remplace la pastille flottante des pages publiques (PUB-12).
  useEffect(() => {
    const handleOpen = (event: Event) =>
      openPreferences(
        (event as CustomEvent<HTMLElement | null>).detail ?? null
      );
    window.addEventListener(OPEN_COOKIE_PREFERENCES_EVENT, handleOpen);
    return () =>
      window.removeEventListener(OPEN_COOKIE_PREFERENCES_EVENT, handleOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openPreferences, recréée à chaque rendu, ne lit que cookieConsent : l’écoute suit ce choix
  }, [cookieConsent]);

  const closePreferences = () => {
    setShowPreferences(false);
  };

  return (
    <>
      {showBanner && (
        <div
          ref={bannerRef}
          className="cookie-consent-banner fixed bottom-0 left-0 right-0 z-50 border-t border-primary/30 bg-background/98 shadow-2xl backdrop-blur-sm animate-in slide-in-from-bottom duration-300"
          role="dialog"
          aria-label={copy.title}
          aria-live="polite"
        >
          <div className="container max-w-4xl px-4 py-6">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1">
                <h2 className="mb-2 text-base font-semibold text-foreground">
                  {copy.title}
                </h2>
                <p className="mb-4 text-sm text-muted-foreground">
                  {copy.description}
                  <a
                    href={COOKIE_POLICY_HREF}
                    className="ml-1 font-medium text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    {copy.learnMore}
                  </a>
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleAcceptEssential}
                  >
                    {copy.essential}
                  </Button>
                  <Button size="sm" variant="outline" onClick={handleCustomize}>
                    {copy.customize}
                  </Button>
                  <Button size="sm" onClick={handleAcceptAll}>
                    {copy.acceptAll}
                  </Button>
                </div>
              </div>
              <button
                onClick={() => setShowBanner(false)}
                className="rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                aria-label={copy.close}
              >
                <X size={20} />
              </button>
            </div>
          </div>
        </div>
      )}

      {preferencesRequested && (
        <CookiePreferencesBoundary
          fallback={
            showPreferences ? (
              <CookiePreferencesUnavailable
                copy={copy}
                onClose={closePreferences}
                onEssential={handleAcceptEssential}
                onAcceptAll={handleAcceptAll}
                returnFocusTo={preferencesTriggerRef}
              />
            ) : null
          }
        >
          {/* Rien n'est affiché pendant le chargement, préchargé sous le bandeau une fois la page affichée, ou au survol et au focus de « Gérer les cookies » : le focus reste sur le bouton qui a ouvert la fenêtre. */}
          <Suspense fallback={null}>
            <CookiePreferencesDialog
              open={showPreferences}
              copy={copy}
              draftPerformance={draftPerformance}
              onDraftPerformanceChange={setDraftPerformance}
              onOpenChange={open => {
                if (!open) closePreferences();
              }}
              onClose={closePreferences}
              onSave={() => saveConsent(draftPerformance)}
              onCloseAutoFocus={event => {
                // Rend le focus au bouton qui a ouvert la fenêtre (bandeau ou « Gérer les cookies »).
                const trigger = preferencesTriggerRef.current;
                if (trigger?.isConnected) {
                  event.preventDefault();
                  trigger.focus();
                }
              }}
            />
          </Suspense>
        </CookiePreferencesBoundary>
      )}
    </>
  );
}
