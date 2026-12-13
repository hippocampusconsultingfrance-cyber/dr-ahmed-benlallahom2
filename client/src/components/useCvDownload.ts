import { useRef } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";

/**
 * « CV » button of the admin: opens the candidate's CV through a short-lived signed link (download logged).
 * The tab is opened by the click itself, then sent to the link once the server gives it (SEC-3): opened
 * only after that round trip, outside the click, Safari's pop-up blocker could stop it without a word.
 */
export function useCvDownload() {
  const pendingTab = useRef<Window | null>(null);
  const mutation = trpc.admin.recruitment.getDownloadUrl.useMutation({
    onSuccess: ({ url, fileName }) => {
      const tab = pendingTab.current;
      pendingTab.current = null;
      if (tab) {
        // Closed meanwhile by the admin: nothing is opened behind their back.
        if (!tab.closed) tab.location.replace(url);
        return;
      }
      // No tab could be opened during the click: the link of before, which some browsers still follow.
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.download = fileName;
      link.click();
    },
    onError: mutationError => {
      pendingTab.current?.close();
      pendingTab.current = null;
      toast.error(mutationError.message);
    },
  });
  return {
    ...mutation,
    mutate: (input: { id: number }) => {
      const tab = window.open("", "_blank");
      // As with noopener, the CV's page gets no hold on the dashboard.
      if (tab) tab.opener = null;
      pendingTab.current = tab;
      mutation.mutate(input);
    },
  };
}
