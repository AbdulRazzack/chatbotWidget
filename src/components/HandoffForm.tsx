import { useState, type FormEvent } from "react";
import type { VisitorType } from "../types";

export interface HandoffValues {
  name: string;
  /** Email registered on the portal (where the check request was received). */
  email: string;
  /** Employer/client the check is for (or company, for pricing). */
  employer: string;
  individualCandidate: boolean;
  issue: string;
  visitorType?: VisitorType;
}

interface Props {
  askVisitorType: boolean;
  /** Public/client sites: pricing enquiries need a full name. Candidate site: optional. */
  requireName: boolean;
  submitting: boolean;
  error: string | null;
  onSubmit: (values: HandoffValues) => void;
  onCancel: () => void;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function HandoffForm({ askVisitorType, requireName, submitting, error, onSubmit, onCancel }: Props) {
  const [values, setValues] = useState<HandoffValues>({
    name: "",
    email: "",
    employer: "",
    individualCandidate: false,
    issue: "",
  });
  const [touched, setTouched] = useState(false);

  const set = <K extends keyof HandoffValues>(k: K, v: HandoffValues[K]) =>
    setValues((prev) => ({ ...prev, [k]: v }));

  // Referees and prospective clients aren't "individual candidates".
  const canBeIndividual = !askVisitorType || values.visitorType === "candidate";
  const individual = canBeIndividual && values.individualCandidate;
  const employerLabel = values.visitorType === "client" ? "Company name" : "Employer";

  const invalid = {
    name: requireName && !values.name.trim(),
    email: !EMAIL_RE.test(values.email.trim()),
    employer: !individual && !values.employer.trim(),
    issue: values.issue.trim().length < 10,
    visitorType: askVisitorType && !values.visitorType,
  };
  const hasErrors = Object.values(invalid).some(Boolean);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!hasErrors) onSubmit({ ...values, individualCandidate: individual, employer: individual ? "" : values.employer });
  };

  return (
    <form className="vc-handoff" onSubmit={submit} noValidate aria-labelledby="vc-handoff-title">
      <h3 id="vc-handoff-title">Contact our support team</h3>
      <p className="vc-hint">
        We'll log your request and a member of the team will follow up by email. Please don't include passwords,
        passport images or criminal-record details.
      </p>

      {askVisitorType && (
        <fieldset>
          <legend>I am a…</legend>
          <div className="vc-radios">
            {(["candidate", "client", "referee"] as VisitorType[]).map((t) => (
              <label key={t}>
                <input
                  type="radio"
                  name="vc-visitor-type"
                  value={t}
                  checked={values.visitorType === t}
                  onChange={() => set("visitorType", t)}
                />
                {t[0].toUpperCase() + t.slice(1)}
              </label>
            ))}
          </div>
          {touched && invalid.visitorType && <span className="vc-field-error">Please choose one</span>}
        </fieldset>
      )}

      <label>
        {requireName ? "Full name" : "Name (optional)"}
        <input value={values.name} onChange={(e) => set("name", e.target.value)} autoComplete="name" />
        {touched && invalid.name && <span className="vc-field-error">Please enter your full name</span>}
      </label>

      <label>
        Email registered on your portal
        <span className="vc-field-hint">The address where you received our check request email.</span>
        <input
          type="email"
          value={values.email}
          onChange={(e) => set("email", e.target.value)}
          autoComplete="email"
        />
        {touched && invalid.email && <span className="vc-field-error">Please enter a valid email</span>}
      </label>

      <label>
        {employerLabel}
        <span className="vc-field-hint">
          {values.visitorType === "client"
            ? "The company you represent."
            : "The employer or organisation you're completing the check for."}
        </span>
        <input
          value={individual ? "" : values.employer}
          onChange={(e) => set("employer", e.target.value)}
          autoComplete="organization"
          disabled={individual}
        />
        {touched && invalid.employer && (
          <span className="vc-field-error">
            {canBeIndividual
              ? "Please enter the employer, or tick the box below"
              : `Please enter the ${employerLabel.toLowerCase()}`}
          </span>
        )}
      </label>

      {canBeIndividual && (
        <label className="vc-check">
          <input
            type="checkbox"
            checked={values.individualCandidate}
            onChange={(e) => set("individualCandidate", e.target.checked)}
          />
          I'm completing the check as an individual (not for an employer)
        </label>
      )}

      <label>
        How can we help?
        <textarea rows={4} maxLength={2000} value={values.issue} onChange={(e) => set("issue", e.target.value)} />
        {touched && invalid.issue && (
          <span className="vc-field-error">Please describe the issue (at least 10 characters)</span>
        )}
      </label>

      {error && (
        <p className="vc-error" role="alert">
          {error}
        </p>
      )}

      <div className="vc-actions">
        <button type="button" className="vc-btn vc-btn--ghost" onClick={onCancel} disabled={submitting}>
          Back to chat
        </button>
        <button type="submit" className="vc-btn" disabled={submitting}>
          {submitting ? "Sending…" : "Send to support"}
        </button>
      </div>
    </form>
  );
}
