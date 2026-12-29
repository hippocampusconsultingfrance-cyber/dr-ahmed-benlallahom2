# Budget de performance public

Le contrôle `pnpm check:performance` construit la version de production puis mesure, compressés avec gzip, tous les fichiers JavaScript et la feuille de style. Il protège l’impact des nouvelles images, animations et dépendances sur le chargement initial, tout en tenant compte du chargement différé du dashboard administratif. Il échoue aussi si un fichier JavaScript contient un attribut `data-loc` (chemin et ligne du code source, ajoutés autrefois par l’éditeur visuel Manus : CODE-06).

| Groupe                          |        Budget gzip | Motif                                                                                                                                                                                                                      |
| ------------------------------- | -----------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entrée publique                 |            160 KiB | Conserver un chargement initial raisonnable pour les parcours publics.                                                                                                                                                     |
| Dashboard administratif différé |             80 KiB | Préserver le découpage du code non nécessaire aux visiteurs publics (60 KiB jusqu’en octobre 2026, voir ci-dessous).                                                                                                       |
| Route différée                  | 30 KiB par fichier | Éviter qu’une page isolée concentre une dépendance ou un média scripté disproportionné. Chaque page chargée à la demande est mesurée, quel que soit son nom (tout fichier que Vite charge par `import()`, hors dashboard). |
| Dépendance partagée             | 30 KiB par fichier | Tout autre fichier hors entrée (textes, icônes, catégories de documents…), téléchargé avec chacune des pages qui l’importent.                                                                                              |
| Feuille de style (CSS total)    |             30 KiB | Chargée avant l’affichage de toute page.                                                                                                                                                                                   |

Les illustrations restent dans le stockage statique externe et les visuels de Services/Réservation utilisent des variantes WebP responsives. Les animations doivent rester limitées à l’opacité et à la transformation, désactivables avec réduction de mouvement ou économie de données. Un dépassement de budget doit être expliqué, mesuré et corrigé avant publication.

## Mesure de référence — 20 août 2026

| Groupe                                           | Mesure gzip |  Budget | Résultat  |
| ------------------------------------------------ | ----------: | ------: | --------- |
| Entrée publique                                  |   131,1 KiB | 160 KiB | Conforme. |
| Dashboard administratif différé                  |    41,8 KiB |  60 KiB | Conforme. |
| Plus grande route publique mesurée (`LegalPage`) |    17,9 KiB |  30 KiB | Conforme. |

Ces valeurs sont issues de `pnpm check:performance` après construction de production. Elles constituent une référence de régression, non une mesure de performance réseau sur appareil réel.

## Mesure du 26 octobre 2026 — contrôle ajouté à la CI

Depuis cette date, la CI (`.github/workflows/ci.yml`, job _quality_) lance la même mesure après `pnpm build` (`node scripts/check-performance-budgets.mjs`) : un dépassement fait échouer la vérification.

| Groupe                                           | Mesure gzip |  Budget | Résultat                                          |
| ------------------------------------------------ | ----------: | ------: | ------------------------------------------------- |
| Entrée publique                                  |   145,1 KiB | 160 KiB | Conforme.                                         |
| Dashboard administratif différé                  |    76,5 KiB |  80 KiB | Conforme après relèvement (dépassait les 60 KiB). |
| Plus grande route publique mesurée (`LegalPage`) |    19,3 KiB |  30 KiB | Conforme.                                         |

Le dashboard administratif avait dépassé les 60 KiB sans que rien ne le signale, le contrôle ne tournant pas en CI : il réunit désormais les écrans ajoutés depuis (missions, envois et factures, file des questions médicales, recherche et effacement RGPD). Ce fichier n’est chargé qu’après la connexion de l’administrateur et ne pèse sur aucun visiteur public. Le budget a d’abord été relevé à 90 KiB à titre provisoire, pour que la CI garde un seuil qui arrête une nouvelle dérive ; ce relèvement explique et mesure le dépassement, il ne le corrige pas. Depuis le retrait des attributs `data-loc` que le plugin de l’éditeur visuel Manus (`jsxLocPlugin`) ajoutait au build (CODE-06), le fichier mesure environ 72,7 KiB, et le seuil est redescendu à 80 KiB. Revenir sous 60 KiB demanderait de charger à la demande les onglets les plus lourds (chacun mesuré seul : `EmployerBriefsTab` environ 12,7 KiB, `RecruitmentTab` 12,4 KiB, `MailingTab` 9,2 KiB gzip) : décision à prendre par le propriétaire.

## Mesure du 27 octobre 2026 — toutes les routes, les dépendances partagées et la CSS

Jusqu’ici, seules neuf routes nommées étaient mesurées : une autre page (VVIP offshore, espace candidat, recherche, questions médicales…), une dépendance partagée ou la feuille de style pouvaient grossir sans que la CI échoue. Le contrôle mesure désormais les 25 routes différées, les 55 dépendances partagées et la CSS ; aucune ne dépasse son budget, sans exception.

| Groupe                                                          | Mesure gzip |  Budget | Résultat  |
| --------------------------------------------------------------- | ----------: | ------: | --------- |
| Entrée publique                                                 |   145,1 KiB | 160 KiB | Conforme. |
| Dashboard administratif différé                                 |    77,0 KiB |  80 KiB | Conforme. |
| Plus grandes routes différées (`LegalPage`, `RecruitmentPage`)  |    19,2 KiB |  30 KiB | Conforme. |
| Plus grande dépendance partagée (`candidateDocumentCategories`) |    17,4 KiB |  30 KiB | Conforme. |
| Feuille de style                                                |    26,6 KiB |  30 KiB | Conforme. |

## Mesure du 6 novembre 2026 — onglets du recrutement chargés à la demande

Les écrans ajoutés au tableau de bord par le lot 6 (agenda des consultations, confirmations, états d’erreur avec « Réessayer ») portaient le fichier du dashboard à 81,2 KiB, au-delà de son budget de 80 KiB. Plutôt que de relever le seuil, les cinq onglets du recrutement (Candidatures, Documents candidats, Vivier, Mailing, Missions) sont désormais chargés à leur première ouverture (`client/src/pages/adminLazyTabs.ts`) ; les onglets des consultations, des messages, des questions santé et du RGPD restent dans le fichier du dashboard et s’ouvrent immédiatement. Chaque onglet chargé à la demande est mesuré comme une route différée (30 KiB).

| Groupe                                                                                        |                 Mesure gzip |  Budget | Résultat   |
| --------------------------------------------------------------------------------------------- | --------------------------: | ------: | ---------- |
| Entrée publique                                                                               |                   145,5 KiB | 160 KiB | Conforme.  |
| Dashboard administratif différé                                                               |                    32,8 KiB |  80 KiB | Conforme.  |
| Plus lourd onglet chargé à la demande (`RecruitmentTab`)                                      |                    13,8 KiB |  30 KiB | Conforme.  |
| Autres onglets (`EmployerBriefsTab`, `MailingTab`, `CandidateDocumentsAdminTab`, `VivierTab`) | 12,6 / 11,0 / 6,5 / 6,1 KiB |  30 KiB | Conformes. |
| Plus grande route publique (`RecruitmentPage`)                                                |                    19,2 KiB |  30 KiB | Conforme.  |

## Mesure du 29 décembre 2026 — fenêtre des préférences cookies chargée à la demande

La mise à jour de React et React DOM (19.2.1 → 19.3.1) et les correctifs Radix (`react-dialog` 1.3.7, `react-slot` 1.5.5 et les autres primitives) portaient l’entrée publique de 155,2 KiB (sur `main`) à 167,0 KiB gzip, au-delà de son budget de 160 KiB. Comme le 6 novembre, le seuil n’est pas relevé : la fenêtre des préférences cookies, seul code de l’entrée qui importait `ui/dialog` et y faisait entrer toute la pile Radix Dialog (piège du focus, fermeture par Échap ou clic extérieur, portail, blocage du défilement), est désormais chargée à la demande (`client/src/components/CookiePreferencesDialog.tsx`, ouverte par `React.lazy` depuis `CookieConsent`). Le bandeau reste dans l’entrée et s’affiche aussitôt. La fenêtre est préchargée sous le bandeau une fois la première page affichée, son fichier arrivé (`client/src/lib/firstPageShown.ts`, puis `requestIdleCallback`), pour ne pas disputer le réseau à la page ouverte, et au survol et au focus de « Gérer les cookies », pour que le premier clic ne l’attende pas. L’évènement `load` ne convenait pas : il passe avant même que le fichier de la page soit demandé. Le fichier de la fenêtre introuvable ne recharge pas la page, au préchargement comme à l’ouverture, alors que tout autre fichier introuvable pendant ce temps (la page ouverte, par exemple) la recharge comme avant (`loadWithoutReload`, `client/src/lib/chunkLoadRecovery.ts`, qui reconnaît l’erreur du chargement de la fenêtre lui-même, sous Safari aussi). À la première visite (bandeau affiché), ce préchargement télécharge ensuite 20,7 KiB (0,9 + 15,3 + 4,5), soit 169,4 KiB en tout avec l’entrée, un peu plus que les 167,0 KiB de l’ancienne entrée : seul le chemin critique, avant l’affichage de la page, est allégé. Si son fichier ne peut pas être chargé à l’ouverture, à la souris comme au clavier, pendant un préchargement ou après son échec, un panneau la remplace, sans recharger la page, qui explique l’échec et laisse choisir « Essentiels uniquement » ou « Accepter tous les cookies », modal lui aussi sans la pile Radix (focus gardé entre ses boutons, Échap où que soit le focus, focus rendu au bouton qui l’a ouvert) ; les boutons du bandeau gardent leur effet. `server/routeSeoPrerender.build.test.ts` vérifie sur le build que la pile Radix Dialog n’est téléchargée ni avec l’entrée, ni avec ses imports statiques, et ne l’est qu’avec la fenêtre (à trois marqueurs, tous présents dans les fichiers de la fenêtre : l’attribut `data-slot` de l’enveloppe shadcn, le nom `DialogContentModal` du contenu modal de Radix et la classe `right-scroll-bar-position` de `react-remove-scroll-bar`), puis, dans Chromium, que la fenêtre n’est demandée qu’après le fichier de la page (même retardé d’une seconde), qu’un préchargement en échec ne recharge pas la page, que l’ouverture qui suit cet échec (au clavier depuis « Gérer les cookies », à la souris depuis « Personnaliser » sur le bandeau) affiche le panneau sans la recharger non plus, et que la page introuvable pendant un préchargement la recharge une fois.

| Groupe                                                                                  |    Mesure gzip |  Budget | Résultat                                                                        |
| --------------------------------------------------------------------------------------- | -------------: | ------: | ------------------------------------------------------------------------------- |
| Entrée publique                                                                         |      148,7 KiB | 160 KiB | Conforme (167,0 KiB avant ce chargement).                                       |
| Dashboard administratif différé                                                         |       53,2 KiB |  80 KiB | Conforme.                                                                       |
| Fenêtre des préférences cookies (`CookiePreferencesDialog`)                             |        0,9 KiB |  30 KiB | Conforme.                                                                       |
| Pile Radix Dialog et primitives partagées (`dialog`, `index`), chargées avec la fenêtre | 15,3 / 4,5 KiB |  30 KiB | Conformes ; partagées avec les écrans d’administration qui ouvrent une fenêtre. |
| Plus grande route publique (`RecruitmentPage`)                                          |       19,4 KiB |  30 KiB | Conforme.                                                                       |
| Feuille de style                                                                        |       28,2 KiB |  30 KiB | Conforme.                                                                       |
