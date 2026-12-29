import { z } from "zod";
import { getEnvironmentConfigurationStatus } from "./env";
import { notifyOwner } from "./notification";
import { adminProcedure, publicProcedure, router } from "./trpc";

export const systemRouter = router({
  health: publicProcedure
    .input(
      z.object({
        timestamp: z.number().min(0, "L’horodatage ne peut pas être négatif."),
      })
    )
    .query(() => ({
      ok: true,
    })),

  /**
   * Noms des variables critiques manquantes et codes des incohérences relevées selon
   * VERCEL_ENV (EXPL-20), jamais leurs valeurs, affichés en bandeau dans le tableau de
   * bord admin (OPS-01). Même source que GET /api/health.
   */
  configurationStatus: adminProcedure.query(() =>
    getEnvironmentConfigurationStatus()
  ),

  notifyOwner: adminProcedure
    .input(
      z.object({
        title: z.string().min(1, "Le titre est obligatoire."),
        content: z.string().min(1, "Le contenu est obligatoire."),
      })
    )
    .mutation(async ({ input }) => {
      const delivered = await notifyOwner(input);
      return {
        success: delivered,
      } as const;
    }),
});
