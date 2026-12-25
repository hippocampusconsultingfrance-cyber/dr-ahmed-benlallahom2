import { useId, useState, type ChangeEvent, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { cleanTextInput } from "@shared/textInputCleaning";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";

/** A mission's fields as the Missions list reads them (client_briefs). */
export type MissionFormBrief = {
  id: number;
  organizationName: string;
  contactName: string;
  email: string;
  phone: string | null;
  targetEnvironment: string;
  specialtyNeeded: string;
  country: string;
  requiredCertifications: string | null;
  requiredLanguages: string | null;
  minimumYearsExperience: number | null;
  availabilityNeeded: string | null;
  jobDescription: string | null;
  timeline: string | null;
  notes: string | null;
};

/** The form's words, in the admin's language (EmployerBriefsTab's briefCopy). */
export type MissionFormCopy = {
  createTitle: string;
  editTitle: string;
  createHelp: string;
  editHelp: string;
  organization: string;
  contactName: string;
  email: string;
  phone: string;
  environment: string;
  specialty: string;
  country: string;
  timeline: string;
  certifications: string;
  languages: string;
  languagesHelp: string;
  minimumExperience: string;
  availability: string;
  description: string;
  notes: string;
  consentWarning: string;
  emailChangeWarning: string;
  requiredLegend: string;
  cancel: string;
  save: string;
  created: string;
  updated: string;
  unchanged: string;
};

type MissionRefusal = {
  message: string;
  data?: { reason?: string; code?: string } | null;
};
type FormState = Record<Exclude<keyof MissionFormBrief, "id">, string>;
type MissionValues = Omit<MissionFormBrief, "id" | "minimumYearsExperience"> & {
  minimumYearsExperience: number | null;
};

const formOf = (brief: MissionFormBrief | null): FormState => ({
  organizationName: brief?.organizationName ?? "",
  contactName: brief?.contactName ?? "",
  email: brief?.email ?? "",
  phone: brief?.phone ?? "",
  targetEnvironment: brief?.targetEnvironment ?? "",
  specialtyNeeded: brief?.specialtyNeeded ?? "",
  country: brief?.country ?? "",
  requiredCertifications: brief?.requiredCertifications ?? "",
  requiredLanguages: brief?.requiredLanguages ?? "",
  minimumYearsExperience:
    brief?.minimumYearsExperience === null ||
    brief?.minimumYearsExperience === undefined
      ? ""
      : String(brief.minimumYearsExperience),
  availabilityNeeded: brief?.availabilityNeeded ?? "",
  jobDescription: brief?.jobDescription ?? "",
  timeline: brief?.timeline ?? "",
  notes: brief?.notes ?? "",
});

/** The form's fields as create and update take them: the experience as a number, or null. */
const valuesOf = ({ minimumYearsExperience, ...text }: FormState) => ({
  ...text,
  minimumYearsExperience:
    minimumYearsExperience.trim() === ""
      ? null
      : Number(minimumYearsExperience),
});

const inputClass =
  "h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground";
const textareaClass =
  "min-h-24 w-full rounded-md border border-border bg-background p-3 text-sm text-foreground";

/**
 * « Nouvelle mission » (brief null) or « Modifier » (the selected mission,
 * prefilled) in the Missions tab (D1, D2): every field of a mission, the four
 * criteria of the matching no public form asks for included, saved by the
 * admin's create or update, which the server traces; an edit sends only the
 * fields changed. A mission entered here sends no email to its contact. The
 * lengths are those of the server.
 */
export default function MissionFormDialog({
  brief,
  consentedCount,
  copy,
  refusalMessage,
  onClose,
  onCreated,
  onMissionGone,
}: {
  brief: MissionFormBrief | null;
  /** Candidates of this mission who agreed to be presented for it (RGPD-03). */
  consentedCount: number;
  copy: MissionFormCopy;
  refusalMessage: (refusal: MissionRefusal) => string;
  onClose: () => void;
  onCreated: (id: number) => void;
  onMissionGone: (id: number) => void;
}) {
  const id = useId();
  const utils = trpc.useUtils();
  // The mission as it was when the form opened: what an edit is compared with.
  const [initial] = useState(() => formOf(brief));
  const [form, setForm] = useState(initial);
  const create = trpc.admin.clientBriefs.create.useMutation({
    onSuccess: result => {
      toast.success(copy.created);
      void utils.admin.clientBriefs.list.invalidate();
      if (result.id !== null) onCreated(result.id);
      onClose();
    },
    onError: error => toast.error(refusalMessage(error)),
  });
  // The mission and its candidates read again before the form closes (it
  // stays pending meanwhile): « Modifier », reopened at once, never starts
  // from the mission as it was, which the server would refuse as changed.
  const readMissionAgain = () =>
    Promise.all([
      utils.admin.clientBriefs.list.invalidate(),
      utils.admin.clientBriefs.candidates.invalidate(),
    ]);
  const update = trpc.admin.clientBriefs.update.useMutation({
    onSuccess: async result => {
      toast.success(result.changed ? copy.updated : copy.unchanged);
      // Its candidates are ranked again against the criteria saved.
      await readMissionAgain();
      onClose();
    },
    onError: async (error, variables) => {
      toast.error(refusalMessage(error));
      if (error.data?.reason === "mission_not_found") {
        onMissionGone(variables.id);
        onClose();
      }
      // Changed since the form opened (D5: its contact anonymised, or another
      // admin's edit): nothing was saved; read again, the form reopens with
      // the mission as it is now.
      if (error.data?.reason === "mission_changed") {
        await readMissionAgain();
        onClose();
      }
    },
  });
  const pending = create.isPending || update.isPending;
  // RGPD-03: the candidates agreed to be presented for the mission as it was
  // described; the admin is told before changing where or for what.
  const scopeChanged =
    form.country.trim() !== initial.country.trim() ||
    form.specialtyNeeded.trim() !== initial.specialtyNeeded.trim();
  const showConsentWarning =
    brief !== null && consentedCount > 0 && scopeChanged;
  // D5: the GDPR search finds a mission by its contact's current address
  // only (case ignored); the former contact's other details, left as they
  // are, would no longer be found under either address.
  const showEmailChangeWarning =
    brief !== null &&
    form.email.trim().toLowerCase() !== initial.email.trim().toLowerCase();

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const fields: MissionValues = valuesOf(form);
    if (!brief) {
      create.mutate(fields);
      return;
    }
    // An edit sends only the fields the admin changed, with the mission as
    // the form read it: the server refuses a field changed since (D5), and
    // never writes back the others, a contact erased meanwhile included.
    const changed = Object.fromEntries(
      (Object.keys(form) as Array<keyof FormState>)
        .filter(name => form[name] !== initial[name])
        .map(name => [name, fields[name]])
    ) as Partial<MissionValues>;
    update.mutate({ id: brief.id, ...changed, expected: valuesOf(initial) });
  };
  const field = (
    name: keyof FormState,
    label: string,
    options: {
      maxLength?: number;
      required?: boolean;
      type?: "email" | "tel" | "number";
      multiline?: boolean;
      help?: string;
      wide?: boolean;
    } = {}
  ) => {
    const fieldId = `${id}-${name}`;
    const props = {
      id: fieldId,
      name,
      value: form[name],
      required: options.required,
      maxLength: options.maxLength,
      "aria-describedby": options.help ? `${fieldId}-help` : undefined,
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setForm(current => ({ ...current, [name]: event.target.value })),
    };
    return (
      <div className={options.wide ? "sm:col-span-2" : undefined}>
        <label
          htmlFor={fieldId}
          className="mb-1 block text-sm text-muted-foreground"
        >
          {label}
          {/* Visible only: the field's required attribute tells a screen reader. */}
          {options.required && <span aria-hidden="true">{" *"}</span>}
        </label>
        {options.multiline ? (
          <textarea {...props} className={textareaClass} />
        ) : options.type === "number" ? (
          <input
            {...props}
            maxLength={undefined}
            type="number"
            inputMode="numeric"
            min={0}
            max={70}
            step={1}
            className={inputClass}
          />
        ) : (
          <input
            {...props}
            type={options.type ?? "text"}
            className={inputClass}
          />
        )}
        {options.help && (
          <p
            id={`${fieldId}-help`}
            className="mt-1 text-xs text-muted-foreground"
          >
            {options.help}
          </p>
        )}
      </div>
    );
  };

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{brief ? copy.editTitle : copy.createTitle}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {brief ? copy.editHelp : copy.createHelp}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4 wrap-anywhere">
          <p className="text-xs text-muted-foreground">{copy.requiredLegend}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            {field("organizationName", copy.organization, {
              maxLength: 180,
              required: true,
            })}
            {field("contactName", copy.contactName, {
              maxLength: 120,
              required: true,
            })}
            {/* Left empty only for a contact already anonymised (D5) and left as it is: a name, a phone or a note given back to it needs an address, as the server asks. */}
            {field("email", copy.email, {
              maxLength: 320,
              required:
                !brief ||
                initial.email !== "" ||
                (["contactName", "phone", "notes"] as const).some(
                  key =>
                    cleanTextInput(form[key]) !== cleanTextInput(initial[key])
                ),
              type: "email",
            })}
            {field("phone", copy.phone, { maxLength: 50, type: "tel" })}
            {field("targetEnvironment", copy.environment, {
              maxLength: 120,
              required: true,
            })}
            {field("specialtyNeeded", copy.specialty, {
              maxLength: 160,
              required: true,
            })}
            {field("country", copy.country, { maxLength: 100, required: true })}
            {field("timeline", copy.timeline, { maxLength: 100 })}
            {field("requiredLanguages", copy.languages, {
              maxLength: 1000,
              help: copy.languagesHelp,
            })}
            {field("minimumYearsExperience", copy.minimumExperience, {
              type: "number",
            })}
            {field("availabilityNeeded", copy.availability, {
              maxLength: 100,
              wide: true,
            })}
            {field("requiredCertifications", copy.certifications, {
              maxLength: 1000,
              multiline: true,
              wide: true,
            })}
            {field("jobDescription", copy.description, {
              maxLength: 10_000,
              multiline: true,
              wide: true,
            })}
            {field("notes", copy.notes, {
              maxLength: 3000,
              multiline: true,
              wide: true,
            })}
          </div>
          {showConsentWarning && (
            <p
              role="status"
              className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              {copy.consentWarning}
            </p>
          )}
          {showEmailChangeWarning && (
            <p
              role="status"
              className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              {copy.emailChangeWarning}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              {copy.cancel}
            </Button>
            <Button type="submit" disabled={pending}>
              {pending && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              )}
              {copy.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
